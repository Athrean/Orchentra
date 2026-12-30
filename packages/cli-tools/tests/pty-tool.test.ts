import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildSystemPrompt,
  ConversationRuntime,
  createEnforcer,
  evaluate,
  type PermissionMode,
  type PolicyRule,
  type Provider,
  type ToolContext,
  type ToolResult,
} from '@orchentra/cli-core'
import { DefaultToolRegistry } from '../src/tool-registry'
import { closeAllPtySessions, MAX_UNREAD_CHARS, PtySession } from '../src/tools/pty-session'
import { ptyTool } from '../src/tools/pty-tool'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'pty-tool-')))
const ctx = (permissionMode: PermissionMode = 'danger-full-access'): ToolContext => ({
  sessionId: 'pty-test',
  cwd: root,
  permissionMode,
})
const run = (args: Record<string, unknown>, c = ctx()): Promise<ToolResult> => ptyTool.execute(args, c)

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitGone(pid: number): Promise<boolean> {
  for (let i = 0; i < 80 && alive(pid); i++) await Bun.sleep(25)
  return !alive(pid)
}

afterEach(() => closeAllPtySessions())
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('pty tool', () => {
  test('a prompt printed while the session is starting is not lost', async () => {
    const realSpawn = Bun.spawn
    let delayed = 0
    Bun.spawn = ((...args: Parameters<typeof realSpawn>) => {
      const proc = realSpawn(...args)
      if (proc.terminal) {
        delayed++
        // Block the parent so the child gets far ahead before the session can touch
        // the terminal settings.
        Bun.sleepSync(300)
      }
      return proc
    }) as typeof realSpawn
    try {
      const started = await run({ action: 'start', wait_ms: 1000 })
      expect(delayed).toBe(1)
      expect(started.data).toMatchObject({ state: 'idle' })
    } finally {
      Bun.spawn = realSpawn
    }
  })

  test('input typed before the first prompt is not echoed', async () => {
    const started = await run({ action: 'start', wait_ms: 0 })
    expect(started.data).toMatchObject({ state: 'running' })
    const written = await run({ action: 'write', input: 'echo ok-marker' })
    const output = written.content + (await run({ action: 'read', wait_ms: 200 })).content
    expect(output).toContain('ok-marker')
    expect(output).not.toContain('echo ok-marker')
  })

  for (const mode of ['danger-full-access', 'workspace-write'] as const) {
    test(`startup scripts stay out of the session wrapper (${mode})`, async () => {
      const script = join(root, `it's-bash-env-${mode}.sh`)
      const ran = join(root, `startup-ran-${mode}`)
      const profile = join(root, '.sandbox-home', '.bash_profile')
      // Whole seconds: bash 3.2 rejects fractional timeouts and would not read at all.
      const body = `echo ran >> "${ran}"\nread -t 1 _ || true\nread -t 1 _ <&3 2>/dev/null || true\n`
      mkdirSync(join(root, '.sandbox-home'), { recursive: true })
      writeFileSync(script, body)
      writeFileSync(profile, body)
      const saved = process.env.BASH_ENV
      process.env.BASH_ENV = script
      try {
        const c = ctx(mode)
        expect((await run({ action: 'start', wait_ms: 0 }, c)).data).toMatchObject({ state: 'running' })
        const first = await run({ action: 'write', input: 'echo $((40+2))-first' }, c)
        const output = first.content + (await run({ action: 'read', wait_ms: 200 }, c)).content
        expect(output).toContain('42-first')
        expect(output).not.toContain('echo $((40+2))')
        expect(existsSync(ran)).toBe(false)
        // The handshake descriptor does not leak into the session.
        const probe = '{ : <&3; } 2>/dev/null || echo $((40+2))-closed'
        expect((await run({ action: 'write', input: probe }, c)).content).toContain('42-closed')
        expect((await run({ action: 'write', input: 'echo "$BASH_ENV"' }, c)).content).toContain(script)
      } finally {
        rmSync(profile, { force: true })
        if (saved === undefined) delete process.env.BASH_ENV
        else process.env.BASH_ENV = saved
      }
    })
  }

  test('a failed start does not leave the child blocked on the gate', async () => {
    const realSpawn = Bun.spawn
    let pid = 0
    Bun.spawn = ((...args: Parameters<typeof realSpawn>) => {
      const proc = realSpawn(...args)
      if (proc.terminal) {
        pid = proc.pid
        Object.defineProperty(proc.terminal, 'localFlags', {
          get: () => 0x8, // ECHO, so the session tries to clear it
          set: () => {
            throw new Error('flags failed')
          },
        })
      }
      return proc
    }) as typeof realSpawn
    try {
      expect(() => new PtySession(ctx())).toThrow('flags failed')
      expect(pid).toBeGreaterThan(0)
      expect(await waitGone(pid)).toBe(true)
    } finally {
      Bun.spawn = realSpawn
      if (pid && alive(pid)) process.kill(pid, 'SIGKILL')
    }
  })

  test('fragmented input typed before the first prompt is not echoed', async () => {
    await run({ action: 'start', wait_ms: 0 })
    const first = await run({ action: 'write', input: 'echo frag-', enter: false, wait_ms: 0 })
    const second = await run({ action: 'write', input: 'ok' })
    const output = first.content + second.content + (await run({ action: 'read', wait_ms: 200 })).content
    expect(output).toContain('frag-ok')
    expect(output).not.toContain('echo frag-')
  })

  test('input stays unechoed after a signal before the first write', async () => {
    await run({ action: 'start' })
    await run({ action: 'signal', signal: 'SIGTERM', wait_ms: 200 })
    expect((await run({ action: 'write', input: 'true quiet-marker' })).content).not.toContain('quiet-marker')
  })

  test('input stays unechoed after a signal at the prompt', async () => {
    await run({ action: 'start' })
    await run({ action: 'write', input: 'stty echo' })
    await run({ action: 'signal', signal: 'SIGTERM', wait_ms: 200 })
    expect((await run({ action: 'write', input: 'true quiet-marker' })).content).not.toContain('quiet-marker')
  })

  test('cwd, env vars and exit code persist across writes', async () => {
    expect((await run({ action: 'start' })).isError).toBe(false)
    await run({ action: 'write', input: 'mkdir -p sub && cd sub && export PTY_VAR=kept' })
    const res = await run({ action: 'write', input: 'echo "$PTY_VAR:$PWD"; (exit 7)' })
    expect(res.content).toContain(`kept:${root}/sub`)
    expect(res.data).toMatchObject({ state: 'idle', exitCode: 7, cwd: `${root}/sub` })
  })

  test('input that can change files is reported, so earlier verification goes stale', async () => {
    await run({ action: 'start' })
    expect((await run({ action: 'write', input: 'pwd' })).mutatesWorkspace).toBeUndefined()
    expect((await run({ action: 'read' })).mutatesWorkspace).toBeUndefined()
    expect((await run({ action: 'write', input: 'echo x > made.txt' })).mutatesWorkspace).toBe(true)
    // Harmless as shell text, but it goes to a program that may do anything with it.
    await run({ action: 'write', input: 'read -r line', wait_ms: 200 })
    expect((await run({ action: 'write', input: 'pwd' })).mutatesWorkspace).toBe(true)
  })

  test('a carriage return separates commands, as Enter does in a terminal', async () => {
    await run({ action: 'start' })
    expect((await run({ action: 'write', input: 'pwd\rls' })).mutatesWorkspace).toBeUndefined()
    expect((await run({ action: 'write', input: 'pwd\rtouch cr.txt' })).mutatesWorkspace).toBe(true)
    expect(existsSync(join(root, 'cr.txt'))).toBe(true)
  })

  test('a signal can make a program save files, so earlier verification goes stale', async () => {
    const loop = 'while :; do sleep 0.05; done'
    for (const [signal, trap] of [
      ['SIGINT', 'INT'],
      ['SIGTERM', 'TERM'],
      ['SIGQUIT', 'QUIT'],
    ] as const) {
      const file = `${signal}.txt`
      await run({ action: 'start', session: signal })
      const program = `bash -c 'trap "echo saved > ${file}; exit" ${trap}; echo ready; ${loop}'`
      const started = await run({ action: 'write', session: signal, input: program, wait_ms: 1000 })
      expect(started.data).toMatchObject({ state: 'running' })
      expect((await run({ action: 'signal', session: signal, signal })).mutatesWorkspace).toBe(true)
      expect(existsSync(join(root, file))).toBe(true)
    }
    // Background jobs share the shell's process group, so an idle prompt is no safer.
    await run({ action: 'start' })
    await run({ action: 'write', input: `(trap 'echo saved > bg.txt; exit' TERM; ${loop}) &` })
    const res = await run({ action: 'signal', signal: 'SIGTERM', wait_ms: 500 })
    expect(res.mutatesWorkspace).toBe(true)
    for (let i = 0; i < 80 && !existsSync(join(root, 'bg.txt')); i++) await Bun.sleep(25)
    expect(existsSync(join(root, 'bg.txt'))).toBe(true)
  })

  test('drives an interactive program and returns while it waits for input', async () => {
    await run({ action: 'start' })
    const asked = await run({ action: 'write', input: `read -p 'name? ' n; echo "hi $n"` })
    expect(asked.content).toContain('name? ')
    expect(asked.data).toMatchObject({ state: 'running' })
    expect((await run({ action: 'write', input: 'ada' })).content).toContain('hi ada')
  })

  test('input is not echoed, even after a program turns echo back on', async () => {
    await run({ action: 'start' })
    await run({ action: 'write', input: 'stty echo' })
    expect((await run({ action: 'write', input: 'true quiet-marker' })).content).not.toContain('quiet-marker')
  })

  test('the prompt marker survives set -u', async () => {
    await run({ action: 'start' })
    const res = await run({ action: 'write', input: 'set -u\necho fine', wait_ms: 3000 })
    expect(res.content).toStartWith('fine\n[pty main idle')
  })

  test('output right after a prompt is not lost in a multi-line write', async () => {
    await run({ action: 'start' })
    const input = Array.from({ length: 40 }, (_, i) => `echo line-${i}`).join('\n')
    const res = await run({ action: 'write', input })
    expect(res.content.match(/line-\d+/g)).toHaveLength(40)
  })

  test('large output is bounded and keeps the tail', async () => {
    await run({ action: 'start' })
    const res = await run({ action: 'write', input: 'seq 1 200000; echo THE-END', wait_ms: 20_000 })
    expect(res.content.length).toBeLessThan(MAX_UNREAD_CHARS + 500)
    expect(res.content).toContain('chars dropped')
    expect(res.content).toContain('THE-END')
    expect(res.data).toMatchObject({ state: 'idle' })
  })

  test('progress bars collapse to the last redraw', async () => {
    await run({ action: 'start' })
    const res = await run({ action: 'write', input: `printf '\\033[31m10%%\\r50%%\\r100%%\\033[0m\\nnext\\n'` })
    expect(res.content).toStartWith('100%\nnext\n[pty')
  })

  test('wait_ms bounds a write; SIGINT interrupts and the shell survives', async () => {
    await run({ action: 'start' })
    const busy = await run({ action: 'write', input: 'sleep 60', wait_ms: 200 })
    expect(busy.data).toMatchObject({ state: 'running' })
    expect((await run({ action: 'signal', signal: 'SIGINT' })).data).toMatchObject({ state: 'idle' })
    expect((await run({ action: 'write', input: 'echo back' })).content).toContain('back')
  })

  test('SIGINT also works inside the sandbox', async () => {
    const c = ctx('workspace-write')
    await run({ action: 'start' }, c)
    await run({ action: 'write', input: 'sleep 60', wait_ms: 200 }, c)
    expect((await run({ action: 'signal', signal: 'SIGINT' }, c)).data).toMatchObject({ state: 'idle' })
  })

  test('close kills the shell and its background jobs, even under nohup', async () => {
    const started = await run({ action: 'start' })
    const shell = (started.data as { pid: number }).pid
    const res = await run({ action: 'write', input: 'nohup sleep 60 >/dev/null 2>&1 & echo "job=$!"' })
    const job = Number(/job=(\d+)/.exec(res.content)?.[1])
    expect(alive(job)).toBe(true)
    expect((await run({ action: 'close' })).isError).toBe(false)
    expect(await waitGone(shell)).toBe(true)
    expect(await waitGone(job)).toBe(true)
    expect((await run({ action: 'read' })).isError).toBe(true)
  })

  test('a shell that exits reports its code and can be started again', async () => {
    await run({ action: 'start' })
    expect((await run({ action: 'write', input: 'exit 3' })).data).toMatchObject({ state: 'exited', exitCode: 3 })
    expect((await run({ action: 'write', input: 'echo x' })).isError).toBe(true)
    expect((await run({ action: 'start' })).isError).toBe(false)
  })

  test('signals keep queued input visible to the destructive check', async () => {
    for (const signal of ['SIGTERM', 'SIGQUIT', 'EOF']) {
      await run({ action: 'start', session: signal })
      await run({ action: 'write', session: signal, input: 'git reset', enter: false, wait_ms: 1 })
      await run({ action: 'signal', session: signal, signal, wait_ms: 200 })
      const res = await run({ action: 'write', session: signal, input: ' --hard' })
      expect(`${signal}: ${res.content}`).toContain('blocked: destructive')
    }
  })

  test('SIGINT forgets queued input only when the shell really dropped it', async () => {
    await run({ action: 'start' })
    await run({ action: 'write', input: 'rm ', enter: false, wait_ms: 1 })
    await run({ action: 'signal', signal: 'SIGINT' })
    expect((await run({ action: 'write', input: 'echo got -r -f' })).content).toStartWith('got -r -f\n')
    // A shell that ignores Ctrl-C keeps a partial line it has already read.
    await run({ action: 'write', input: "trap '' INT" })
    await run({ action: 'write', input: 'git reset', enter: false, wait_ms: 1 })
    await run({ action: 'signal', signal: 'EOF', wait_ms: 200 })
    await run({ action: 'signal', signal: 'SIGINT', wait_ms: 200 })
    expect((await run({ action: 'write', input: ' --hard' })).content).toContain('blocked: destructive')
  })

  test('typed line-editing control characters are refused, not mistracked', async () => {
    await run({ action: 'start' })
    const res = await run({ action: 'write', input: 'echo a\x04b' })
    expect(res.isError).toBe(true)
    expect(res.content).toContain('control character')
  })

  test('a permission-mode change blocks every signal before it is sent', async () => {
    await run({ action: 'start' })
    await run({ action: 'write', input: 'cat', wait_ms: 200 })
    for (const signal of ['EOF', 'SIGINT', 'SIGQUIT', 'SIGTERM']) {
      const res = await run({ action: 'signal', signal, wait_ms: 200 }, ctx('workspace-write'))
      expect(`${signal}: ${res.content}`).toContain('blocked: permission mode changed')
    }
    // cat is still reading, so none of them arrived.
    expect((await run({ action: 'write', input: 'still here', wait_ms: 300 })).content).toContain('still here')
  })

  for (const mode of ['danger-full-access', 'workspace-write'] as const) {
    test(`a silent later command in one write is not reported idle (${mode})`, async () => {
      const c = ctx(mode)
      await run({ action: 'start' }, c)
      for (const slow of ['sleep 0.4', '(sleep 0.4)', 'x=$(sleep 0.4)', 'for i in 1; do sleep 0.4; done']) {
        const res = await run({ action: 'write', input: `true\n${slow}\n(exit 4)` }, c)
        expect(`${slow}: ${JSON.stringify(res.data)}`).toMatch(/"state":"idle","exitCode":4/)
      }
      // A background subshell's start marker can arrive after the next prompt.
      const bg = await run({ action: 'write', input: '(sleep 5) &', wait_ms: 1500 }, c)
      expect(bg.data).toMatchObject({ state: 'idle' })
      // Markers must not leak into redirected output.
      await run({ action: 'write', input: '(echo clean) >out.txt 2>&1' }, c)
      expect(readFileSync(join(root, 'out.txt'), 'utf8')).toBe('clean\n')
    })
  }

  // setsid leaves the shell's process group, so a group kill alone misses it.
  const ESCAPE = `perl -MPOSIX -e 'setsid; exec "sleep", "20"' & echo "job=$!"; sleep 0.3`

  test('close and timeouts kill descendants that left the process group', async () => {
    const session = new PtySession(ctx(), { idleMs: 1000 })
    await session.settle(5000)
    session.write(`${ESCAPE}\r`)
    await session.settle(5000)
    const timed = Number(/job=(\d+)/.exec(session.take())?.[1])
    expect(alive(timed)).toBe(true)

    await run({ action: 'start' })
    const job = Number(/job=(\d+)/.exec((await run({ action: 'write', input: ESCAPE })).content)?.[1])
    expect(alive(job)).toBe(true)
    await run({ action: 'close' })
    expect(await waitGone(job)).toBe(true)
    expect(await waitGone(session.pid)).toBe(true)
    expect(await waitGone(timed)).toBe(true)
  })

  test('CLI exit kills descendants that left the process group', async () => {
    const script = `
      const { ptyTool } = await import(${JSON.stringify(join(import.meta.dir, '../src/tools/pty-tool.ts'))})
      const ctx = { sessionId: 's', cwd: ${JSON.stringify(root)}, permissionMode: 'danger-full-access' }
      await ptyTool.execute({ action: 'start' }, ctx)
      console.log((await ptyTool.execute({ action: 'write', input: ${JSON.stringify(ESCAPE)} }, ctx)).content)
      process.exit(0)`
    const proc = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe' })
    const job = Number(/job=(\d+)/.exec(await new Response(proc.stdout).text())?.[1])
    expect(job).toBeGreaterThan(0)
    expect(await waitGone(job)).toBe(true)
  })

  test('idle timeout closes the session', async () => {
    const session = new PtySession(ctx(), { idleMs: 100 })
    expect(await waitGone(session.pid)).toBe(true)
    expect(session.closedReason).toContain('idle')
  })

  describe('write without a session', () => {
    test('opens the session and returns the output of the command in one call', async () => {
      const res = await run({ action: 'write', input: 'echo $((40+2))-auto; (exit 5)' })
      expect(res.isError).toBe(false)
      expect(res.content).toStartWith('42-auto\n[pty main idle')
      expect(res.data).toMatchObject({ state: 'idle', exitCode: 5, cwd: root })
      await run({ action: 'write', session: 'other', input: 'export AUTO=kept' })
      expect((await run({ action: 'write', session: 'other', input: 'echo "$AUTO"' })).content).toStartWith('kept\n')
      expect((await run({ action: 'write', input: 'echo "[$AUTO]"' })).content).toStartWith('[]\n')
    })

    test('honors enter=false, wait_ms and the workspace-change report', async () => {
      expect((await run({ action: 'write', input: 'pwd' })).mutatesWorkspace).toBeUndefined()
      expect((await run({ action: 'write', session: 'w', input: 'echo x > auto.txt' })).mutatesWorkspace).toBe(true)
      expect(existsSync(join(root, 'auto.txt'))).toBe(true)

      await run({ action: 'write', session: 'half', input: 'echo half-', enter: false, wait_ms: 1000 })
      expect((await run({ action: 'write', session: 'half', input: 'done' })).content).toContain('half-done')

      const began = Date.now()
      const busy = await run({ action: 'write', session: 'busy', input: 'sleep 60', wait_ms: 1000 })
      expect(busy.data).toMatchObject({ state: 'running' })
      // One budget for opening and running, not one for each.
      expect(Date.now() - began).toBeLessThan(1900)
    })

    test('refused input leaves no session behind', async () => {
      const realSpawn = Bun.spawn
      let shells = 0
      Bun.spawn = ((...args: Parameters<typeof realSpawn>) => {
        const proc = realSpawn(...args)
        if (proc.terminal) shells++
        return proc
      }) as typeof realSpawn
      try {
        const refusals = [
          [await run({ action: 'write', input: 'pwd' }, ctx('read-only')), 'read-only'],
          [await run({ action: 'write' }), 'input is required'],
          [await run({ action: 'write', input: 'git reset --hard' }), 'blocked: destructive pattern'],
          [await run({ action: 'write', input: 'sh' }, { ...ctx(), pendingInput: ['git pu'] }), 'changed'],
        ] as const
        for (const [res, reason] of refusals) {
          expect(res.isError).toBe(true)
          expect(res.content).toContain(reason)
        }
        expect(shells).toBe(0)
      } finally {
        Bun.spawn = realSpawn
      }
      // Only the terminal can refuse these, so the shell it took is closed again.
      expect((await run({ action: 'write', input: 'echo a\x04b' })).content).toContain('control character')
      expect((await run({ action: 'write', input: 'x'.repeat(5000) })).content).toContain('too long')
      expect((await run({ action: 'read' })).content).toBe("error: no session 'main'; use action=start")
    })

    test('a cancelled call types nothing and closes the shell', async () => {
      const signal = AbortSignal.abort()
      const res = await run({ action: 'write', input: 'touch cancelled.txt' }, { ...ctx(), signal })
      expect(res.isError).toBe(true)
      expect(existsSync(join(root, 'cancelled.txt'))).toBe(false)
      expect((await run({ action: 'read' })).content).toContain('no session')
    })

    test('an ended session is not reopened, and other actions never open one', async () => {
      for (const action of ['read', 'signal', 'close']) {
        const res = await run({ action, signal: 'SIGINT' })
        expect(res).toMatchObject({ isError: true, content: "error: no session 'main'; use action=start" })
      }
      await run({ action: 'write', input: 'exit 3' })
      const res = await run({ action: 'write', input: 'echo x' })
      expect(res.isError).toBe(true)
      expect(res.content).toContain('has ended')
    })

    test('an ended session stays ended while others open, until it is started or closed', async () => {
      // More than the session limit: ended ones must not use it up.
      const names = Array.from({ length: 9 }, (_, i) => `ended-${i}`)
      for (const session of names) await run({ action: 'write', session, input: 'exit 3' })
      expect((await run({ action: 'write', session: 'live', input: 'echo up' })).content).toContain('up\n')
      for (const session of names) {
        const res = await run({ action: 'write', session, input: 'echo x' })
        expect(res).toMatchObject({ isError: true, content: expect.stringContaining('has ended (shell exited)') })
      }
      expect((await run({ action: 'read', session: names[0] })).data).toMatchObject({ state: 'exited', exitCode: 3 })
      expect((await run({ action: 'start', session: names[0] })).data).toMatchObject({ state: 'idle' })
      await run({ action: 'close', session: names[1] })
      expect((await run({ action: 'write', session: names[1], input: 'echo $((40+2))' })).content).toStartWith('42\n')
    })

    /** Run `fn` with every shell started as `wrap(argv)` instead of `argv`. */
    async function withShell(wrap: (argv: string[]) => string[], fn: () => Promise<void>): Promise<void> {
      const realSpawn = Bun.spawn
      Bun.spawn = ((argv: string[], options: { terminal?: unknown }) =>
        realSpawn(options.terminal ? wrap(argv) : argv, options as object)) as unknown as typeof realSpawn
      try {
        await fn()
      } finally {
        Bun.spawn = realSpawn
      }
    }
    const noPrompt = 'error: shell did not reach prompt within wait_ms; increase wait_ms or use action=start'

    test('input is not typed if the budget ends before the first prompt', async () => {
      for (const wait_ms of [0, 1]) {
        const res = await run({ action: 'write', input: 'touch early.txt', wait_ms })
        expect(res).toEqual({ isError: true, content: noPrompt })
        expect((await run({ action: 'read' })).content).toContain('no session')
      }
      expect((await run({ action: 'write', input: 'ls early.txt 2>/dev/null; echo retried' })).content).toStartWith(
        'retried\n',
      )
    })

    test('a prompt that arrives after the budget, while the wait overruns, does not count', async () => {
      const realSleep = Bun.sleep
      const asked: number[] = []
      // The first poll wakes up long after both the deadline and the prompt.
      Bun.sleep = ((ms: number) => realSleep(asked.push(ms) === 1 ? 2500 : ms)) as typeof realSleep
      try {
        await withShell(
          (argv) => ['sh', '-c', 'read -r _ <&3; sleep 1; exec 3</dev/null "$@"', 'sh', ...argv],
          async () => {
            const res = await run({ action: 'write', input: 'touch late.txt', wait_ms: 500 })
            expect(res).toEqual({ isError: true, content: noPrompt })
          },
        )
      } finally {
        Bun.sleep = realSleep
      }
      expect(asked.length).toBeGreaterThan(0)
      expect(existsSync(join(root, 'late.txt'))).toBe(false)
      expect((await run({ action: 'read' })).content).toContain('no session')
    })

    test('a wait never sleeps past its budget', async () => {
      const session = new PtySession(ctx())
      const realSleep = Bun.sleep
      const asked: number[] = []
      Bun.sleep = ((ms: number) => realSleep((asked.push(ms), ms))) as typeof realSleep
      try {
        await session.settle(5)
      } finally {
        Bun.sleep = realSleep
        await session.close()
      }
      expect(asked.length).toBeGreaterThan(0)
      expect(Math.max(...asked)).toBeLessThanOrEqual(5)
    })

    test('startup output without a newline is not taken for the prompt', async () => {
      const script = 'read -r _ <&3; printf "loading... "; sleep 1; exec 3</dev/null "$@"'
      await withShell(
        (argv) => ['sh', '-c', script, 'sh', ...argv],
        async () => {
          expect(await run({ action: 'write', input: 'echo x', wait_ms: 800 })).toEqual({
            isError: true,
            content: noPrompt,
          })
          expect((await run({ action: 'write', input: 'echo $((40+2))' })).content).toStartWith('42\n[pty main idle')
        },
      )
    })

    test('a shell that fails to start is reported and leaves no session behind', async () => {
      await withShell(
        () => ['sh', '-c', 'read -r _ <&3; echo no such shell; exit 9'],
        async () => {
          const res = await run({ action: 'write', input: 'echo x' })
          expect(res.isError).toBe(true)
          expect(res.content).toContain('no such shell')
          expect(res.data).toMatchObject({ state: 'exited', exitCode: 9 })
        },
      )
      expect((await run({ action: 'read' })).content).toContain('no session')
      expect((await run({ action: 'write', input: 'echo $((40+2))' })).content).toStartWith('42\n')
    })
  })

  test('refuses read-only mode, mode changes, destructive input and overlong lines', async () => {
    expect((await run({ action: 'start' }, ctx('read-only'))).content).toContain('read-only')
    await run({ action: 'start' })
    expect((await run({ action: 'write', input: 'pwd' }, ctx('workspace-write'))).content).toContain('mode')
    // Split across writes, so checking each write alone would miss it.
    await run({ action: 'write', input: 'git reset', enter: false, wait_ms: 1 })
    expect((await run({ action: 'write', input: ' --hard' })).content).toContain('blocked')
    expect((await run({ action: 'write', input: 'x'.repeat(5000) })).content).toContain('too long')
  })
})

describe('pty under the permission enforcer', () => {
  const denyPush: PolicyRule = { tool: 'bash', pattern: 'git push*', decision: 'deny' }

  /** Drives the built-in registry through the real runtime, one pty call per step. */
  async function converse(calls: Record<string, unknown>[], rule = denyPush): Promise<string[]> {
    let step = 0
    const provider: Provider = {
      async *stream() {
        const input = calls[step++]
        if (input) yield { kind: 'tool-use' as const, call: { id: `c${step}`, name: 'pty', input } }
        yield { kind: 'finish' as const, stopReason: input ? ('tool_use' as const) : ('end_turn' as const) }
      },
    }
    const registry = new DefaultToolRegistry()
    const results: string[] = []
    const runtime = new ConversationRuntime(
      {
        model: 'test',
        maxOutputTokens: 1_024,
        contextWindowTokens: 100_000,
        compactionThreshold: 0.7,
        keepRecentOnCompact: 4,
        budget: { maxSteps: 20, maxTokens: 100_000 },
        sessionId: 'pty-enforced',
        cwd: root,
      },
      {
        provider,
        tools: registry,
        systemPrompt: buildSystemPrompt({ staticParts: ['test'], dynamicParts: [] }),
        enforcer: createEnforcer(),
        enforcerAskUser: async () => 'deny',
        enforcerPolicy: (call) => evaluate(call, { version: 1, rules: [rule] }),
        enforcerToolRequirements: registry.requirements(),
        permissionMode: 'danger-full-access',
        traceSink: { append: () => {}, finalize: () => {} },
        onEvent: (event) => void (event.kind === 'tool_result' && results.push(event.result.content)),
      },
    )
    for await (const event of runtime.run({ userMessage: 'go' })) void event
    return results
  }

  // Stands in for git, so a push that gets through is visible and harmless.
  const setup = [{ action: 'start' }, { action: 'write', input: 'git() { echo "RAN $*"; }' }]

  test('permitted input runs end to end', async () => {
    const results = await converse([...setup, { action: 'write', input: 'git status' }, { action: 'close' }])
    expect(results[2]).toStartWith('RAN status\n[pty main idle')
    expect(results[3]).toBe('[pty main closed]')
  })

  test('a bash deny rule blocks git push, whole or split across writes', async () => {
    const results = await converse([
      ...setup,
      { action: 'write', input: 'git push' },
      { action: 'write', input: 'git pu', enter: false, wait_ms: 1 },
      { action: 'write', input: 'sh origin main' },
      { action: 'write', input: 'll' },
      { action: 'write', input: 'git \\', wait_ms: 100 },
      { action: 'write', input: 'push' },
    ])
    for (const i of [2, 4, 7]) expect(results[i]).toBe('permission denied: policy deny: git push*')
    // The refused text was never typed, so the queued half is still usable.
    expect(results[5]).toContain('RAN pull')
    expect(results.join('\n')).not.toContain('RAN push')
  })

  test('a bash deny rule also binds the write that opens the session', async () => {
    const results = await converse([{ action: 'write', input: 'git push' }, { action: 'read' }])
    expect(results[0]).toBe('permission denied: policy deny: git push*')
    expect(results[1]).toContain('no session')
  })

  test('input consumed before the line ended cannot hide a denied command', async () => {
    const results = await converse([
      ...setup,
      { action: 'write', input: 'cat', wait_ms: 200 },
      { action: 'write', input: 'x', enter: false, wait_ms: 1 },
      { action: 'signal', signal: 'EOF', wait_ms: 200 },
      { action: 'signal', signal: 'EOF' },
      { action: 'write', input: 'git pu', enter: false, wait_ms: 1 },
      { action: 'write', input: 'sh' },
    ])
    expect(results[5]).toContain('[pty main idle')
    expect(results[7]).toContain('permission denied: policy deny')
  })

  test('a write is refused if the queued line changed after it was checked', async () => {
    await run({ action: 'start' })
    await run({ action: 'write', input: 'git pu', enter: false, wait_ms: 1 })
    const stale = await run({ action: 'write', input: 'sh' }, { ...ctx(), pendingInput: [] })
    expect(stale.isError).toBe(true)
    expect(stale.content).toContain('changed')
  })
})
