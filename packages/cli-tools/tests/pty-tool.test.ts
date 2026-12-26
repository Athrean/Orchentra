import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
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
