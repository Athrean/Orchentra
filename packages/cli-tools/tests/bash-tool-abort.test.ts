import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProcessSupervisor, type ToolContext } from '@orchentra/cli-core'
import { bashTool } from '../src/tools/bash-tool'

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
/** Reports the pid of a child that outlives its shell unless the whole group is killed. */
const HANG = 'sleep 30 & echo $! > pid; echo started; wait'

const dirs: string[] = []
const realSpawn = Bun.spawn
afterEach(() => {
  Bun.spawn = realSpawn
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function context(signal?: AbortSignal): ToolContext {
  const cwd = mkdtempSync(join(tmpdir(), 'bash-abort-'))
  dirs.push(cwd)
  return { sessionId: 's', cwd, permissionMode: 'danger-full-access', signal }
}

/** Waits for the newline, so a half-written pid is never read. */
async function readPid(cwd: string): Promise<number> {
  const file = join(cwd, 'pid')
  while (!existsSync(file) || !readFileSync(file, 'utf8').endsWith('\n')) await Bun.sleep(10)
  return Number(readFileSync(file, 'utf8'))
}

async function expectGone(pid: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await Bun.sleep(20)
  }
  throw new Error(`process ${pid} is still running`)
}

/** Counts abort listeners, which AbortSignal does not expose. */
function countListeners(signal: AbortSignal): () => number {
  let count = 0
  const { addEventListener, removeEventListener } = signal
  signal.addEventListener = (...args: Parameters<typeof addEventListener>) => {
    count++
    addEventListener.apply(signal, args)
  }
  signal.removeEventListener = (...args: Parameters<typeof removeEventListener>) => {
    count--
    removeEventListener.apply(signal, args)
  }
  return () => count
}

const processListeners = (): number[] => SIGNALS.map((signal) => process.listenerCount(signal))

describe('bash abort', () => {
  test('an already-aborted signal never starts the command, foreground or background', async () => {
    for (const background of [false, true]) {
      const ctx = context(AbortSignal.abort())
      ctx.sharedState = { processSupervisor: new ProcessSupervisor() }
      const result = await bashTool.execute({ command: 'touch started', run_in_background: background }, ctx)
      expect(result).toMatchObject({ isError: true, data: { code: 'cancelled' } })
      await Bun.sleep(100)
      expect(existsSync(join(ctx.cwd, 'started'))).toBe(false)
    }
  })

  test('aborting kills the running command with its children and keeps the output so far', async () => {
    const abort = new AbortController()
    const ctx = context(abort.signal)
    const running = bashTool.execute({ command: HANG }, ctx)
    const child = await readPid(ctx.cwd)
    abort.abort()
    const result = await running
    expect(result.isError).toBe(true)
    expect(result.content).toContain('started')
    expect(result.content).toContain('cancelled')
    expect(result.data).toMatchObject({ code: 'cancelled' })
    await expectGone(child)
  })

  test('an abort during spawn, before the tool holds the process, still kills the group', async () => {
    const abort = new AbortController()
    const ctx = context(abort.signal)
    Bun.spawn = ((...args: Parameters<typeof realSpawn>) => {
      const proc = realSpawn(...args)
      while (!existsSync(join(ctx.cwd, 'pid'))) Bun.sleepSync(5)
      abort.abort()
      return proc
    }) as typeof realSpawn
    const result = await bashTool.execute({ command: HANG }, ctx)
    expect(result.data).toMatchObject({ code: 'cancelled' })
    await expectGone(await readPid(ctx.cwd))
  })

  test('no signal or abort listener survives success, failure, timeout, abort or a failed spawn', async () => {
    const before = processListeners()
    const run = async (input: { command: string; timeout?: number }, abortAfterMs?: number): Promise<void> => {
      const abort = new AbortController()
      const listeners = countListeners(abort.signal)
      const running = bashTool.execute(input, context(abort.signal))
      expect(listeners(), input.command).toBe(1)
      if (abortAfterMs !== undefined) setTimeout(() => abort.abort(), abortAfterMs)
      await running
      expect(listeners(), input.command).toBe(0)
      expect(processListeners(), input.command).toEqual(before)
    }
    await run({ command: 'true' })
    await run({ command: 'exit 3' })
    await run({ command: 'sleep 5', timeout: 1 })
    await run({ command: 'sleep 5' }, 50)

    Bun.spawn = (() => {
      throw new Error('cannot spawn')
    }) as unknown as typeof realSpawn
    const abort = new AbortController()
    const listeners = countListeners(abort.signal)
    const failed = await bashTool.execute({ command: 'true' }, context(abort.signal))
    expect(failed.content).toContain('cannot spawn')
    expect(listeners()).toBe(0)
    expect(processListeners()).toEqual(before)
  })
})

// The signal arrives before Bun.spawn has returned, while the command already runs.
test.each([...SIGNALS])('%s while the command is still being spawned ends the CLI and the command', async (signal) => {
  const ctx = context()
  const script = `
    const { existsSync, readFileSync } = require('node:fs')
    const { bashTool } = await import(${JSON.stringify(join(import.meta.dir, '../src/tools/bash-tool.ts'))})
    const { spawn } = Bun
    Bun.spawn = (...args) => {
      const proc = spawn(...args)
      while (!existsSync('pid') || !readFileSync('pid', 'utf8').endsWith('\\n')) Bun.sleepSync(5)
      process.kill(process.pid, ${JSON.stringify(signal)})
      return proc
    }
    void bashTool.execute({ command: ${JSON.stringify(HANG)} }, ${JSON.stringify(ctx)})
  `
  const cli = realSpawn([process.execPath, '-e', script], { cwd: ctx.cwd, stdout: 'ignore', stderr: 'ignore' })
  const child = await readPid(ctx.cwd)
  await cli.exited
  expect(cli.signalCode).toBe(signal)
  await expectGone(child)
})

describe('bash abort, supervised background commands', () => {
  async function abortedBackground(during: 'spawn' | 'readiness'): Promise<void> {
    const abort = new AbortController()
    const ctx = context(abort.signal)
    const supervisor = new ProcessSupervisor()
    ctx.sharedState = { processSupervisor: supervisor }
    const start = supervisor.start.bind(supervisor)
    supervisor.start = (spec) => {
      const proc = start(spec)
      if (during === 'spawn') {
        while (!existsSync(join(ctx.cwd, 'pid'))) Bun.sleepSync(5)
        abort.abort()
      }
      return proc
    }
    const listeners = countListeners(abort.signal)
    // Ignores SIGTERM, so only a forced kill of the group ends the child.
    const running = bashTool.execute({ command: `trap '' TERM; ${HANG}`, run_in_background: true }, ctx)
    const child = await readPid(ctx.cwd)
    try {
      abort.abort()
      expect(await running).toMatchObject({ isError: true, data: { code: 'cancelled' } })
      await expectGone(child)
      expect(listeners()).toBe(0)
    } finally {
      await supervisor.shutdown()
    }
  }

  test('an abort during spawn kills the group and reports cancelled', () => abortedBackground('spawn'), 20_000)

  test('an abort while waiting for readiness does the same', () => abortedBackground('readiness'), 20_000)
})
