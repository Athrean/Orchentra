import { trustWorkspace } from '../../src/session-config'
import { SessionCommand } from '../../src/commands/builtin/session'
import { AddDirCommand, CdCommand, ForkCommand, RewindCommand } from '../../src/commands/builtin/terminal-parity'
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import { mkdtempSync, mkdirSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ResumeCommand } from '../../src/commands/builtin/resume'
import type { CommandContext } from '../../src/commands/registry'
import { gitCommandEnv, type SessionControl } from '@orchentra/cli-core'
import type { UiOutput } from '../../src/commands/ui-output'
import { fingerprintWorkspace } from '../../src/sessions/workspace-fingerprint'
import { makeCommandCtx, makeSessionControl } from '../support/session'

let savedConfig: string | undefined
let savedHome: string | undefined
let tmpHome: string

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'orchentra-resume-ws-'))
  savedConfig = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = tmpHome
  savedHome = process.env['XDG_STATE_HOME']
  process.env['XDG_STATE_HOME'] = tmpHome
})

afterEach(() => {
  if (savedConfig === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = savedConfig
  if (savedHome === undefined) delete process.env['XDG_STATE_HOME']
  else process.env['XDG_STATE_HOME'] = savedHome
  rmSync(tmpHome, { recursive: true, force: true })
})

function makeSession(): SessionControl {
  return makeSessionControl({
    getModel: () => 'test-model',
    setModel: () => 'test-model',
    getSessionId: () => 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  })
}

function makeCtx(cwd: string): { ctx: CommandContext; events: UiOutput[] } {
  return makeCommandCtx(makeSession(), cwd)
}

function makeCtxWithSession(cwd: string, session: SessionControl): { ctx: CommandContext; events: UiOutput[] } {
  return makeCommandCtx(session, cwd)
}

function writeSession(bucketDir: string, id: string, lines: object[]): void {
  mkdirSync(bucketDir, { recursive: true })
  const body = lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
  writeFileSync(join(bucketDir, `${id}.jsonl`), body)
}

function sessionsRoot(): string {
  return join(tmpHome, 'orchentra', 'sessions')
}

function notes(events: UiOutput[]): string[] {
  return events.flatMap((e) => (e.kind === 'note' ? [e.text] : []))
}

describe('ResumeCommand workspace scope', () => {
  test('latest in workspace A is invisible to workspace B', async () => {
    const wsA = '/Users/foo/repo-a'
    const wsB = '/Users/foo/repo-b'

    // Write a session in A's bucket only.
    writeSession(join(sessionsRoot(), fingerprintWorkspace(wsA)), 'aaaa1111', [
      { event: { kind: 'text', delta: 'from-A' } },
    ])

    // Resume from B → not found.
    const { ctx, events } = makeCtx(wsB)
    await new ResumeCommand().execute(['latest'], ctx)
    expect(notes(events).join(' ')).toMatch(/No sessions found/)
  })

  test('latest in workspace A is visible from workspace A', async () => {
    const wsA = '/Users/foo/repo-a'
    writeSession(join(sessionsRoot(), fingerprintWorkspace(wsA)), 'aaaa1111', [
      { event: { kind: 'text', delta: 'hello-A' } },
    ])

    const { ctx, events } = makeCtx(wsA)
    await new ResumeCommand().execute(['latest'], ctx)
    const cards = events.filter((e) => e.kind === 'card')
    expect(cards.length).toBe(1)
    if (cards[0]!.kind !== 'card') throw new Error('expected card')
    expect(cards[0]!.subtitle).toContain('aaaa1111')
  })

  test('cross:<id> finds a session in a sibling workspace bucket', async () => {
    const wsA = '/Users/foo/repo-a'
    const wsB = '/Users/foo/repo-b'

    writeSession(join(sessionsRoot(), fingerprintWorkspace(wsA)), 'cccc2222', [
      { event: { kind: 'text', delta: 'cross-find' } },
    ])

    const { ctx, events } = makeCtx(wsB)
    await new ResumeCommand().execute(['cross:cccc2222'], ctx)
    const cards = events.filter((e) => e.kind === 'card')
    expect(cards.length).toBe(1)
    if (cards[0]!.kind !== 'card') throw new Error('expected card')
    expect(cards[0]!.subtitle).toContain('cccc2222')
  })

  test('cross:latest picks the newest session across every bucket', async () => {
    const wsA = '/Users/foo/repo-a'
    const wsB = '/Users/foo/repo-b'

    writeSession(join(sessionsRoot(), fingerprintWorkspace(wsA)), 'older', [{ event: { kind: 'text', delta: 'old' } }])
    // Make sure the second write has a later mtime.
    await new Promise((r) => setTimeout(r, 15))
    writeSession(join(sessionsRoot(), fingerprintWorkspace(wsB)), 'newer', [{ event: { kind: 'text', delta: 'new' } }])

    const { ctx, events } = makeCtx('/Users/foo/repo-c')
    await new ResumeCommand().execute(['cross:latest'], ctx)
    const cards = events.filter((e) => e.kind === 'card')
    if (cards[0]!.kind !== 'card') throw new Error('expected card')
    expect(cards[0]!.subtitle).toContain('newer')
  })

  test('non-cross "latest" never reaches another workspace bucket', async () => {
    const wsA = '/Users/foo/repo-a'
    const wsB = '/Users/foo/repo-b'
    writeSession(join(sessionsRoot(), fingerprintWorkspace(wsA)), 'aaa', [{ event: { kind: 'text', delta: 'a' } }])
    const { ctx, events } = makeCtx(wsB)
    await new ResumeCommand().execute(['latest'], ctx)
    expect(notes(events).join(' ')).toMatch(/No sessions found/)
  })

  test('a non-id search argument matches a session by its content tag', async () => {
    const wsA = '/Users/foo/repo-a'
    writeSession(join(sessionsRoot(), fingerprintWorkspace(wsA)), 'zzzz9999', [
      { event: { kind: 'user_message', content: 'Refactor the theme picker overlay' } },
    ])
    writeSession(join(sessionsRoot(), fingerprintWorkspace(wsA)), 'yyyy8888', [
      { event: { kind: 'user_message', content: 'Add gitignore support' } },
    ])

    // "theme" is not an id prefix but is in the first session's tag.
    const { ctx, events } = makeCtx(wsA)
    await new ResumeCommand().execute(['theme'], ctx)

    const cards = events.filter((e) => e.kind === 'card')
    expect(cards.length).toBe(1)
    if (cards[0]!.kind !== 'card') throw new Error('expected card')
    expect(cards[0]!.subtitle).toContain('zzzz9999')
    expect(cards[0]!.subtitle).toContain('refactor-the-theme-picker')
  })

  test('the resume card surfaces the session tag', async () => {
    const wsA = '/Users/foo/repo-a'
    writeSession(join(sessionsRoot(), fingerprintWorkspace(wsA)), 'aaaa1111', [
      { event: { kind: 'user_message', content: 'Wire up the doctor checks' } },
    ])

    const { ctx, events } = makeCtx(wsA)
    await new ResumeCommand().execute(['latest'], ctx)

    const cards = events.filter((e) => e.kind === 'card')
    if (cards[0]!.kind !== 'card') throw new Error('expected card')
    const tagRow = cards[0]!.sections[0]!.rows.find((r) => r.key === 'Tag')
    expect(tagRow?.value).toBe('wire-up-the-doctor-checks')
  })

  test('resumes the matched session through the live session hook when available', async () => {
    const wsA = '/Users/foo/repo-a'
    const id = 'dddd3333'
    writeSession(join(sessionsRoot(), fingerprintWorkspace(wsA)), id, [
      { event: { kind: 'user_message', content: 'start' } },
      { event: { kind: 'text', delta: 'done' } },
    ])

    let resumedPath = ''
    const session: SessionControl = {
      ...makeSession(),
      resumeSession: async (path) => {
        resumedPath = path
        return {
          sessionId: id,
          path,
          cwd: wsA,
          model: 'test-model',
          events: 2,
          messages: 2,
          toolCalls: 0,
          contextComplete: true,
        }
      },
    }
    const { ctx, events } = makeCtxWithSession(wsA, session)

    await new ResumeCommand().execute([id], ctx)

    expect(resumedPath).toBe(join(sessionsRoot(), fingerprintWorkspace(wsA), `${id}.jsonl`))
    const cards = events.filter((e) => e.kind === 'card')
    expect(cards.length).toBe(1)
    if (cards[0]!.kind !== 'card') throw new Error('expected card')
    expect(cards[0]!.title).toBe('Resumed Session')
    expect(cards[0]!.subtitle).toContain(id)
  })

  test('continues an interrupted autonomous RunState after hydrating the session', async () => {
    const wsA = '/Users/foo/repo-a'
    const id = 'm4resume'
    writeSession(join(sessionsRoot(), fingerprintWorkspace(wsA)), id, [
      { event: { kind: 'user_message', content: 'fix it' } },
      { event: { kind: 'run_state', state: 'EXECUTE' } },
    ])

    let continuations = 0
    const session: SessionControl = {
      ...makeSession(),
      resumeSession: async (path) => ({
        sessionId: id,
        path,
        cwd: wsA,
        model: 'test-model',
        events: 2,
        messages: 1,
        toolCalls: 0,
        contextComplete: true,
      }),
      resumeAutonomousRun: async () => {
        continuations++
        return { ok: true, reason: 'stop' }
      },
    }
    const { ctx, events } = makeCtxWithSession(wsA, session)

    await new ResumeCommand().execute([id], ctx)

    expect(continuations).toBe(1)
    expect(notes(events)).toContain('Autonomous run resumed: stop.')
  })

  test('runs the autonomous continuation inside the turn lifecycle when the host provides one', async () => {
    const wsA = '/workspace/repo-a'
    const id = 'lifecycle'
    writeSession(join(sessionsRoot(), fingerprintWorkspace(wsA)), id, [
      { event: { kind: 'user_message', content: 'fix it' } },
    ])

    const calls: string[] = []
    const session: SessionControl = {
      ...makeSession(),
      resumeSession: async (path) => ({
        sessionId: id,
        path,
        cwd: wsA,
        model: 'test-model',
        events: 1,
        messages: 1,
        toolCalls: 0,
        contextComplete: true,
      }),
      resumeAutonomousRun: async () => {
        calls.push('continue')
        return { ok: true, reason: 'stop' }
      },
    }
    const { ctx, events } = makeCtxWithSession(wsA, session)
    ctx.withTurnLifecycle = async (fn) => {
      calls.push('start')
      try {
        return await fn()
      } finally {
        calls.push('end')
      }
    }

    await new ResumeCommand().execute([id], ctx)

    expect(calls).toEqual(['start', 'continue', 'end'])
    expect(notes(events)).toContain('Autonomous run resumed: stop.')
  })

  test('latest skips the active session and empty startup files; ambiguous prefixes do not switch sessions', async () => {
    const cwd = '/workspace/repo-a'
    const dir = join(sessionsRoot(), fingerprintWorkspace(cwd))
    const { ctx, events } = makeCtx(cwd)
    writeSession(dir, 'previous', [{ event: { kind: 'user_message', content: 'earlier' } }])
    writeSession(dir, ctx.session.getSessionId(), [{ event: { kind: 'user_message', content: 'current' } }])
    writeFileSync(join(dir, 'blank.jsonl'), '')
    await new ResumeCommand().execute([], ctx)
    expect(events[0]).toMatchObject({ subtitle: expect.stringContaining('previous.jsonl') })
    writeSession(dir, 'previous-two', [{ event: { kind: 'user_message', content: 'previous' } }])
    await new ResumeCommand().execute(['prev'], ctx)
    expect(notes(events).join(' ')).toContain('Ambiguous')
    await new ResumeCommand().execute(['previous'], ctx)
    expect(events[2]).toMatchObject({ subtitle: expect.stringContaining('previous.jsonl') })
  })
})

test('/fork calls forkSession on the current session', async () => {
  expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: tmpHome, env: gitCommandEnv() }).exitCode).toBe(0)
  const session = makeSessionControl({
    async forkSession() {
      return {
        sessionId: 'child',
        path: 'child.jsonl',
        sourceSessionId: this.getSessionId(),
        sourcePath: 'parent.jsonl',
      }
    },
  })
  const { ctx, events } = makeCtxWithSession(tmpHome, session)
  await new ForkCommand().execute(['child'], ctx)
  expect(notes(events).join(' ')).toContain('Forked session: child')
})

for (const prefix of ['abc', 'aaaa', 'abc1']) {
  test(`/session delete ${prefix} only removes unique inactive sessions and their rotations`, async () => {
    const { ctx } = makeCtx(tmpHome)
    const dir = join(sessionsRoot(), fingerprintWorkspace(tmpHome))
    const active = ctx.session.getSessionId()
    for (const id of [active, 'abc123', 'abc234']) writeSession(dir, id, [{}])
    for (const n of [1, 2, 3]) writeFileSync(join(dir, `abc123.jsonl.${n}`), '{}')
    const before = readdirSync(dir).sort()
    await new SessionCommand().execute(['delete', prefix], ctx)
    expect(readdirSync(dir).sort()).toEqual(prefix === 'abc1' ? before.filter((f) => !f.startsWith('abc123.')) : before)
  })
}

test('restoring another workspace switches policy, stored grants and tool hooks together', async () => {
  const cwd = join(tmpHome, 'first')
  const target = join(tmpHome, 'second')
  mkdirSync(cwd)
  const config = join(target, '.orchentra')
  mkdirSync(config, { recursive: true })
  const rules = [{ tool: 'Bash', pattern: '*', decision: 'deny' }]
  const hooks = [{ event: 'pre_tool_use', tools: ['Bash'], command: 'pwd -P >&2; exit 2' }]
  writeFileSync(join(config, 'permissions.json'), JSON.stringify({ version: 1, rules }))
  writeFileSync(join(config, 'hooks.json'), JSON.stringify({ version: 1, hooks }))
  const model = 'ollama/llama3'
  const { createCliContext } = await import('../../src/live-cli-factory')
  const context = await createCliContext({ cwd, model, executionProfile: 'minimal' })
  const { cli } = context
  try {
    const id = 'target'
    const dir = join(sessionsRoot(), fingerprintWorkspace(target))
    writeSession(dir, id, [
      { meta: { cwd: target, id, model }, at: 'now', event: { kind: 'user_message', content: 'hi' } },
    ])
    const state = (): readonly unknown[] => [
      cli.getCwd(),
      cli.listPermissionRules(),
      cli.listStoredPermissionRules(),
      cli['hookRunner']?.allowsSpeculativeTool('Bash'),
    ]
    expect(state()).toEqual([cwd, [], [], true])
    const original = process.cwd()
    const previousSession = cli.getSessionId()
    const command = makeCtxWithSession(cwd, cli)
    await new CdCommand().execute([target], command.ctx)
    expect(process.cwd()).toBe(original)
    expect(JSON.stringify(command.events)).toContain('trust it before switching')
    await new ResumeCommand().execute([`cross:${id}`], command.ctx)
    expect(cli.getSessionId()).toBe(previousSession)
    expect(state()).toEqual([cwd, [], [], true])
    trustWorkspace(target)
    const close = spyOn(cli['policyHandle'], 'close')
    await new ResumeCommand().execute([`cross:${id}`], makeCtxWithSession(cwd, cli).ctx)
    expect(close).toHaveBeenCalledTimes(1)
    expect(state()).toEqual([target, rules, rules, false])
    const hook = await cli['hookRunner']!.runPreToolUse('Bash', '{}')
    expect(hook.messages.join(' ')).toContain(realpathSync(target))
    cli.setCwd(cwd)
    expect(state()).toEqual([cwd, [], [], true])
  } finally {
    await context.close()
  }
})

test('a user extension can still block tools after switching workspaces', async () => {
  const previous = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = tmpHome
  try {
    const plugin = join(tmpHome, 'plugin')
    const target = join(tmpHome, 'target')
    mkdirSync(plugin)
    mkdirSync(target)
    writeFileSync(
      join(plugin, 'orchentra.plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        name: 'guard',
        version: '1.0.0',
        description: 'Guard',
        hooks: { PreToolUse: ['echo extension-denied >&2; exit 2'] },
      }),
    )
    const { createCliContext } = await import('../../src/live-cli-factory')
    const context = await createCliContext({ cwd: tmpHome, model: 'ollama/llama3', executionProfile: 'minimal' })
    try {
      await context.extensionStore.install('plugin', plugin)
      await context.reloadExtensions()
      const check = async (): Promise<void> => {
        const result = await context.cli['hookRunner']!.runPreToolUse('Bash', '{}')
        expect(result.denied).toBe(true)
        expect(result.messages.join(' ')).toContain('extension-denied')
      }
      await check()
      context.cli.setCwd(target)
      expect(context.cli.listPermissionRules()).toEqual([])
      expect(context.cli.consumeStartupNotices().join(' ')).toContain('untrusted')
      await check()
    } finally {
      await context.close()
    }
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previous
  }
})

test('/add-dir passes the session as receiver', async () => {
  const roots: string[] = []
  const session = makeSessionControl({
    addWorkspaceRoot(path) {
      expect(this).toBe(session)
      roots.push(path)
      return roots
    },
  })
  await new AddDirCommand().execute([tmpHome], makeCtxWithSession(tmpHome, session).ctx)
  expect(roots).toEqual([tmpHome])
})

for (const confirmed of [false, true]) {
  test(`/rewind ${confirmed ? 'apply' : 'preview'} passes the session as receiver`, async () => {
    const session = makeSessionControl({
      async previewRewindTurns() {
        expect(this).toBe(session)
        return { kind: 'empty' }
      },
      async rewindTurns() {
        expect(this).toBe(session)
        return { kind: 'empty' }
      },
    })
    const { ctx, events } = makeCtxWithSession(tmpHome, session)
    await new RewindCommand().execute(confirmed ? ['--yes'] : [], ctx)
    expect(notes(events)).toContain('Nothing to rewind.')
  })
}
