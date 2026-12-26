import { describe, test, expect } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runHook } from '../../src/hooks/run-hook'
import type { HookExecutionContext, HookMatch } from '../../src/hooks/types'

const FIXTURE_DIR = join(__dirname, '..', 'fixtures', 'hooks')

function fixture(name: string): string {
  return join(FIXTURE_DIR, name)
}

const CTX: HookExecutionContext = {
  event: 'pre_tool_use',
  tool: 'Bash',
  args: { command: 'ls' },
}

/** Polls because the kernel reaps a killed orphan slightly after the signal. */
async function expectGone(pid: number): Promise<void> {
  expect(pid).toBeGreaterThan(0)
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

describe('runHook', () => {
  test('spawns the command and returns exit 0 + stdout', async () => {
    const hook: HookMatch = { event: 'pre_tool_use', tools: ['Bash'], command: fixture('annotate.sh') }
    const result = await runHook(hook, CTX)
    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim()).toBe('post-hook ran')
    expect(result.stderr).toBe('')
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
  })

  test('returns exit 1 + stderr when command fails', async () => {
    const hook: HookMatch = { event: 'pre_tool_use', tools: ['Bash'], command: fixture('fail.sh') }
    const result = await runHook(hook, CTX)
    expect(result.exitCode).toBe(1)
    expect(result.stderr.trim()).toBe('blocked by fixture')
  })

  test('pipes JSON-encoded context to the hook on stdin', async () => {
    const hook: HookMatch = { event: 'pre_tool_use', tools: ['Bash'], command: fixture('echo-stdin.sh') }
    const result = await runHook(hook, CTX)
    expect(result.exitCode).toBe(0)
    const parsed = JSON.parse(result.stdout)
    expect(parsed.event).toBe('pre_tool_use')
    expect(parsed.tool).toBe('Bash')
    expect(parsed.args).toEqual({ command: 'ls' })
  })

  test('captures non-zero exit from a missing command without throwing', async () => {
    const hook: HookMatch = { event: 'pre_tool_use', tools: ['Bash'], command: '/nonexistent/binary-does-not-exist' }
    const result = await runHook(hook, CTX)
    expect(result.exitCode).not.toBe(0)
  })

  test('passes result + error fields through to stdin for post_tool_use', async () => {
    const hook: HookMatch = { event: 'post_tool_use', tools: ['Bash'], command: fixture('echo-stdin.sh') }
    const postCtx: HookExecutionContext = {
      event: 'post_tool_use',
      tool: 'Bash',
      args: { command: 'ls' },
      result: 'a.txt\nb.txt',
    }
    const result = await runHook(hook, postCtx)
    const parsed = JSON.parse(result.stdout)
    expect(parsed.event).toBe('post_tool_use')
    expect(parsed.result).toBe('a.txt\nb.txt')
  })

  // The backgrounded grandchild holds the stdout pipe open, so killing only the
  // shell would leave it running and the result pending.
  const HANG = 'sleep 30 & echo $!; wait'

  test('a hung hook is killed with its children after the timeout', async () => {
    const hook: HookMatch = { event: 'pre_tool_use', tools: ['Bash'], command: HANG }
    const result = await runHook(hook, CTX, { timeoutMs: 300 })
    expect(result.exitCode).toBe(-1)
    expect(result.stderr).toContain('timed out after 300ms')
    expect(result.durationMs).toBeLessThan(5_000)
    await expectGone(Number(result.stdout))
  })

  test('aborting the signal kills a running hook with its children', async () => {
    const hook: HookMatch = { event: 'pre_tool_use', tools: ['Bash'], command: HANG }
    const abort = new AbortController()
    setTimeout(() => abort.abort(), 300)
    const result = await runHook(hook, CTX, { signal: abort.signal })
    expect(result.exitCode).toBe(-1)
    expect(result.stderr).toContain('aborted')
    await expectGone(Number(result.stdout))
  })

  test('an already-aborted signal never starts the hook', async () => {
    const hook: HookMatch = { event: 'pre_tool_use', tools: ['Bash'], command: 'echo ran' }
    const result = await runHook(hook, CTX, { signal: AbortSignal.abort() })
    expect(result.exitCode).toBe(-1)
    expect(result.stdout).toBe('')
  })

  test('Ctrl-C on the CLI process still ends it and takes the running hook along', async () => {
    const script = `
      const { runHook } = await import(${JSON.stringify(join(__dirname, '../../src/hooks/run-hook.ts'))})
      runHook({ event: 'pre_tool_use', tools: ['*'], command: 'sleep 30 & echo $! > "$PIDFILE"; wait' }, {}, {})
    `
    const dir = mkdtempSync(join(tmpdir(), 'run-hook-sigint-'))
    const pidFile = join(dir, 'pid')
    const proc = Bun.spawn([process.execPath, '-e', script], { env: { ...process.env, PIDFILE: pidFile } })
    while (!existsSync(pidFile) || readFileSync(pidFile, 'utf8').trim() === '') await Bun.sleep(20)
    const hookPid = Number(readFileSync(pidFile, 'utf8'))
    proc.kill('SIGINT')
    await proc.exited
    rmSync(dir, { recursive: true, force: true })
    expect(proc.signalCode).toBe('SIGINT')
    await expectGone(hookPid)
  })
})
