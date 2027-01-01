import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Provider, ProviderRequest, ProviderStreamEvent, RuntimeEvent, SharedToolState } from '@orchentra/cli-core'
import { SessionWriter } from '@orchentra/cli-core'
import { DefaultToolRegistry } from '@orchentra/cli-tools'
import { trustWorkspace } from '../src/session-config'
import { LiveCli, type ModelResolver } from '../src/live-cli'
import { scriptedProvider, silentProvider as fakeProvider } from './support/provider'

function sharedState(): SharedToolState {
  return {
    taskStore: {
      create: () => {
        throw new Error('not used')
      },
      get: () => undefined,
      list: () => [],
      update: () => {},
      cancel: () => {},
    },
    todos: [],
    agentCounter: 0,
    planMode: false,
  }
}

describe('LiveCli sessions', () => {
  test('startNewSession clears context and rotates to a fresh session file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchentra-live-session-'))
    try {
      const provider = fakeProvider()
      const resolveModel: ModelResolver = (model) => ({ model, provider, providerName: 'test' })
      const cli = new LiveCli({
        model: 'test-model',
        permissionMode: 'workspace-write',
        provider,
        resolveModel,
        tools: new DefaultToolRegistry(),
        cwd: dir,
        sessionId: 'old-session',
        sharedState: sharedState(),
      })
      const writer = await SessionWriter.open({
        rootDir: dir,
        id: 'old-session',
        meta: { cwd: dir, model: 'test-model' },
      })
      await writer.append({ kind: 'text', delta: 'old turn' })
      cli.setSession(writer)

      await cli.startNewSession()
      const nextId = cli.getSessionId()
      await cli.persistSession()

      expect(nextId).not.toBe('old-session')
      expect(existsSync(join(dir, 'old-session.jsonl'))).toBe(true)
      expect(existsSync(join(dir, `${nextId}.jsonl`))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('startNewSession resets cost tracking and the session goal but keeps preferences', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchentra-live-reset-'))
    try {
      const provider = scriptedProvider([
        [
          { kind: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0 } },
          { kind: 'finish', stopReason: 'end_turn' },
        ],
      ])
      const resolveModel: ModelResolver = (model) => ({ model, provider, providerName: 'test' })
      const cli = new LiveCli({
        model: 'test-model',
        permissionMode: 'workspace-write',
        provider,
        resolveModel,
        tools: new DefaultToolRegistry(),
        cwd: dir,
        sessionId: 'reset-session',
        sharedState: sharedState(),
      })
      const writer = await SessionWriter.open({
        rootDir: dir,
        id: 'reset-session',
        meta: { cwd: dir, model: 'test-model' },
      })
      cli.setSession(writer)
      cli.setEventSink(() => {})
      cli.setGoal('ship the fix')

      await cli.runTurn('do work')
      expect(cli.getTurns()).toBe(1)
      expect(cli.getUsage().outputTokens).toBe(5)
      expect(cli.getGoal()).not.toBeNull()

      await cli.startNewSession()
      await cli.persistSession()

      expect(cli.getTurns()).toBe(0)
      expect(cli.getUsage()).toEqual({
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      })
      expect(cli.getGoal()).toBeNull()
      // User preferences (model, permission mode) survive a fresh session.
      expect(cli.getModel()).toBe('test-model')
      expect(cli.getPermissionMode()).toBe('workspace-write')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('startNewSession resets conversation-scoped scratch state but keeps tasks and plan mode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchentra-live-scratch-'))
    try {
      const provider = fakeProvider()
      const resolveModel: ModelResolver = (model) => ({ model, provider, providerName: 'test' })
      const state = sharedState()
      const originalTaskStore = state.taskStore
      state.todos = [{ id: 't1', content: 'do a thing', status: 'pending' }]
      state.agentCounter = 3
      state.planMode = true
      const cli = new LiveCli({
        model: 'test-model',
        permissionMode: 'workspace-write',
        provider,
        resolveModel,
        tools: new DefaultToolRegistry(),
        cwd: dir,
        sessionId: 'scratch-session',
        sharedState: state,
      })

      await cli.startNewSession()

      // Per-conversation scratch resets on a fresh session.
      expect(state.todos).toEqual([])
      expect(state.agentCounter).toBe(0)
      // Background tasks and the user-toggled plan mode survive /clear.
      expect(state.taskStore).toBe(originalTaskStore)
      expect(state.planMode).toBe(true)
      expect(cli.getPlanMode()).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('getContextBreakdown reports the built-in tool schemas and no duplicate reads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchentra-live-breakdown-'))
    try {
      const provider = fakeProvider()
      const resolveModel: ModelResolver = (model) => ({ model, provider, providerName: 'test' })
      const cli = new LiveCli({
        model: 'test-model',
        permissionMode: 'workspace-write',
        provider,
        resolveModel,
        tools: new DefaultToolRegistry(),
        cwd: dir,
        sessionId: 'breakdown-session',
        sharedState: sharedState(),
      })

      const breakdown = cli.getContextBreakdown()
      // No MCP servers are configured, so every tool is grouped under built-in.
      expect(breakdown.toolSources.map((s) => s.server)).toEqual(['built-in'])
      expect(breakdown.toolSources[0].tools).toBeGreaterThan(0)
      expect(breakdown.toolSources[0].estimatedTokens).toBeGreaterThan(0)
      // A fresh session has read nothing, so there is nothing to flag.
      expect(breakdown.duplicateReads).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('runTurn records user messages in the session log for future resume', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchentra-live-user-log-'))
    try {
      const provider = scriptedProvider([
        [
          { kind: 'text-delta', delta: 'hello back' },
          { kind: 'finish', stopReason: 'end_turn' },
        ],
      ])
      const resolveModel: ModelResolver = (model) => ({ model, provider, providerName: 'test' })
      const cli = new LiveCli({
        model: 'test-model',
        permissionMode: 'workspace-write',
        provider,
        resolveModel,
        tools: new DefaultToolRegistry(),
        cwd: dir,
        sessionId: 'user-log-session',
        sharedState: sharedState(),
      })
      const writer = await SessionWriter.open({
        rootDir: dir,
        id: 'user-log-session',
        meta: { cwd: dir, model: 'test-model' },
      })
      cli.setSession(writer)
      cli.setEventSink(() => {})

      await cli.runTurn('remember this prompt')
      await cli.persistSession()

      const raw = readFileSync(join(dir, 'user-log-session.jsonl'), 'utf8')
      expect(raw).toContain('"kind":"user_message"')
      expect(raw).toContain('"content":"remember this prompt"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('resumeSession hydrates prior messages and appends to the resumed file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchentra-live-resume-'))
    try {
      writeFileSync(
        join(dir, 'old-session.jsonl'),
        [
          JSON.stringify({
            meta: { id: 'old-session', createdAt: '2026-07-04T00:00:00.000Z', cwd: dir, model: 'test-model' },
            event: { kind: 'user_message', content: 'first prompt' },
            at: '2026-07-04T00:00:00.000Z',
          }),
          JSON.stringify({
            meta: { id: 'old-session', createdAt: '2026-07-04T00:00:00.000Z', cwd: dir, model: 'test-model' },
            event: { kind: 'text', delta: 'first answer' },
            at: '2026-07-04T00:00:01.000Z',
          }),
          JSON.stringify({
            meta: { id: 'old-session', createdAt: '2026-07-04T00:00:00.000Z', cwd: dir, model: 'test-model' },
            event: {
              kind: 'usage',
              step: 1,
              turn: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 },
              cumulative: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 },
            },
            at: '2026-07-04T00:00:02.000Z',
          }),
        ].join('\n') + '\n',
      )

      let seenRequest: ProviderRequest | null = null
      const provider: Provider = {
        async *stream(request: ProviderRequest): AsyncGenerator<ProviderStreamEvent> {
          seenRequest = request
          yield { kind: 'finish', stopReason: 'end_turn' }
        },
      }
      const resolveModel: ModelResolver = (model) => ({ model, provider, providerName: 'test' })
      const cli = new LiveCli({
        model: 'test-model',
        permissionMode: 'workspace-write',
        provider,
        resolveModel,
        tools: new DefaultToolRegistry(),
        cwd: dir,
        sessionId: 'new-session',
        sharedState: sharedState(),
      })
      const writer = await SessionWriter.open({
        rootDir: dir,
        id: 'new-session',
        meta: { cwd: dir, model: 'test-model' },
      })
      cli.setSession(writer)
      cli.setEventSink(() => {})

      const result = await cli.resumeSession(join(dir, 'old-session.jsonl'))

      expect(result.sessionId).toBe('old-session')
      expect(result.contextComplete).toBe(true)
      expect(cli.getSessionId()).toBe('old-session')
      expect(cli.getTurns()).toBe(1)

      await cli.runTurn('continue')
      await cli.persistSession()

      expect(seenRequest?.messages).toEqual([
        { role: 'user', content: 'first prompt' },
        { role: 'assistant', content: 'first answer', toolCalls: undefined },
        { role: 'user', content: 'continue' },
      ])
      const raw = readFileSync(join(dir, 'old-session.jsonl'), 'utf8')
      expect(raw).toContain('"content":"continue"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('forkSession clones the active session file and switches future appends to the clone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchentra-live-fork-'))
    try {
      const provider = scriptedProvider([[{ kind: 'finish', stopReason: 'end_turn' }]])
      const resolveModel: ModelResolver = (model) => ({ model, provider, providerName: 'test' })
      const cli = new LiveCli({
        model: 'test-model',
        permissionMode: 'workspace-write',
        provider,
        resolveModel,
        tools: new DefaultToolRegistry(),
        cwd: dir,
        sessionId: 'source-session',
        sharedState: sharedState(),
      })
      const writer = await SessionWriter.open({
        rootDir: dir,
        id: 'source-session',
        meta: { cwd: dir, model: 'test-model' },
      })
      await writer.append({ kind: 'user_message', content: 'before fork' })
      cli.setSession(writer)
      cli.setEventSink(() => {})

      const result = await cli.forkSession()
      await cli.runTurn('after fork')
      await cli.persistSession()

      expect(result.sessionId).not.toBe('source-session')
      expect(cli.getSessionId()).toBe(result.sessionId)
      const sourceRaw = readFileSync(join(dir, 'source-session.jsonl'), 'utf8')
      const forkRaw = readFileSync(result.path, 'utf8')
      expect(sourceRaw).toContain('"content":"before fork"')
      expect(sourceRaw).not.toContain('"content":"after fork"')
      expect(forkRaw).toContain('"content":"before fork"')
      expect(forkRaw).toContain('"content":"after fork"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('undoLastFileEdits removes files created by the previous agent turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchentra-live-undo-create-'))
    try {
      const target = join(dir, 'created.txt')
      const provider = scriptedProvider([
        [
          {
            kind: 'tool-use',
            call: { id: 'write-1', name: 'write_file', input: { path: 'created.txt', content: 'new content' } },
          },
          { kind: 'finish', stopReason: 'tool_use' },
        ],
        [{ kind: 'finish', stopReason: 'end_turn' }],
      ])
      const resolveModel: ModelResolver = (model) => ({ model, provider, providerName: 'test' })
      const cli = new LiveCli({
        model: 'test-model',
        permissionMode: 'workspace-write',
        provider,
        resolveModel,
        tools: new DefaultToolRegistry(),
        cwd: dir,
        sessionId: 'undo-session',
        sharedState: sharedState(),
      })
      cli.setEventSink(() => {})
      cli.setAskToolUser(async () => 'allow-once')

      await cli.runTurn('create a file')
      expect(readFileSync(target, 'utf8')).toBe('new content')

      const result = await cli.undoLastFileEdits()

      expect(result.kind).toBe('applied')
      if (result.kind === 'applied') {
        expect(result.files).toEqual([{ path: target, action: 'deleted' }])
      }
      expect(existsSync(target)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('undoLastFileEdits restores files edited by the previous agent turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchentra-live-undo-edit-'))
    try {
      const target = join(dir, 'existing.txt')
      writeFileSync(target, 'before\n')
      const provider = scriptedProvider([
        [
          {
            kind: 'tool-use',
            call: {
              id: 'edit-1',
              name: 'edit_file',
              input: { path: 'existing.txt', old_string: 'before', new_string: 'after' },
            },
          },
          { kind: 'finish', stopReason: 'tool_use' },
        ],
        [{ kind: 'finish', stopReason: 'end_turn' }],
      ])
      const resolveModel: ModelResolver = (model) => ({ model, provider, providerName: 'test' })
      const cli = new LiveCli({
        model: 'test-model',
        permissionMode: 'workspace-write',
        provider,
        resolveModel,
        tools: new DefaultToolRegistry(),
        cwd: dir,
        sessionId: 'undo-session',
        sharedState: sharedState(),
      })
      cli.setEventSink(() => {})
      cli.setAskToolUser(async () => 'allow-once')

      await cli.runTurn('edit a file')
      expect(readFileSync(target, 'utf8')).toBe('after\n')

      const result = await cli.undoLastFileEdits()

      expect(result.kind).toBe('applied')
      expect(readFileSync(target, 'utf8')).toBe('before\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('rewindTurns drops the last turn from context and reverts its file edits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchentra-live-rewind-'))
    try {
      const target = join(dir, 'created.txt')
      const provider = scriptedProvider([
        [
          {
            kind: 'tool-use',
            call: { id: 'w1', name: 'write_file', input: { path: 'created.txt', content: 'x' } },
          },
          { kind: 'finish', stopReason: 'tool_use' },
        ],
        [{ kind: 'finish', stopReason: 'end_turn' }],
      ])
      const resolveModel: ModelResolver = (model) => ({ model, provider, providerName: 'test' })
      const cli = new LiveCli({
        model: 'test-model',
        permissionMode: 'workspace-write',
        provider,
        resolveModel,
        tools: new DefaultToolRegistry(),
        cwd: dir,
        sessionId: 'rewind-session',
        sharedState: sharedState(),
      })
      cli.setEventSink(() => {})
      cli.setAskToolUser(async () => 'allow-once')

      await cli.runTurn('make a file')
      expect(readFileSync(target, 'utf8')).toBe('x')
      expect(cli.getContextStats().messages).toBeGreaterThan(0)

      const result = await cli.rewindTurns(1)

      expect(result.kind).toBe('applied')
      if (result.kind === 'applied') {
        expect(result.turnsDropped).toBe(1)
        expect(result.filesReverted).toBe(1)
      }
      expect(existsSync(target)).toBe(false)
      expect(cli.getContextStats().messages).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('previewRewindTurns reports the file revert without mutating anything', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchentra-live-rewind-preview-'))
    try {
      const target = join(dir, 'created.txt')
      const provider = scriptedProvider([
        [
          {
            kind: 'tool-use',
            call: { id: 'w1', name: 'write_file', input: { path: 'created.txt', content: 'x' } },
          },
          { kind: 'finish', stopReason: 'tool_use' },
        ],
        [{ kind: 'finish', stopReason: 'end_turn' }],
      ])
      const resolveModel: ModelResolver = (model) => ({ model, provider, providerName: 'test' })
      const cli = new LiveCli({
        model: 'test-model',
        permissionMode: 'workspace-write',
        provider,
        resolveModel,
        tools: new DefaultToolRegistry(),
        cwd: dir,
        sessionId: 'rewind-preview-session',
        sharedState: sharedState(),
      })
      cli.setEventSink(() => {})
      cli.setAskToolUser(async () => 'allow-once')

      await cli.runTurn('make a file')
      const messagesBefore = cli.getContextStats().messages

      const preview = await cli.previewRewindTurns(1)

      expect(preview.kind).toBe('preview')
      if (preview.kind === 'preview') {
        expect(preview.turnsToDrop).toBe(1)
        expect(preview.files).toHaveLength(1)
        expect(preview.files[0].action).toBe('delete')
        expect(preview.files[0].linesRemoved).toBeGreaterThan(0)
      }
      // Preview is a dry run: file still present, context untouched.
      expect(readFileSync(target, 'utf8')).toBe('x')
      expect(cli.getContextStats().messages).toBe(messagesBefore)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('LiveCli permission warnings', () => {
  function workspace(policy?: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'orchentra-live-warn-'))
    mkdirSync(join(dir, '.orchentra'))
    if (policy !== undefined) writeFileSync(join(dir, '.orchentra', 'permissions.json'), policy)
    return dir
  }

  function switchToTrusted(cli: LiveCli, dir: string): void {
    const previous = process.env.XDG_CONFIG_HOME
    try {
      process.env.XDG_CONFIG_HOME = dir
      trustWorkspace(dir)
      cli.setCwd(dir)
    } finally {
      if (previous === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previous
    }
  }
  function cliIn(cwd: string): LiveCli {
    const provider = fakeProvider()
    return new LiveCli({
      model: 'test-model',
      permissionMode: 'workspace-write',
      provider,
      resolveModel: (model) => ({ model, provider, providerName: 'test' }),
      tools: new DefaultToolRegistry(),
      cwd,
      sessionId: 'warn-session',
      sharedState: sharedState(),
    })
  }

  test('keeps startup warnings buffered until consumed once', () => {
    const dir = workspace('{')
    const cli = cliIn(dir)
    try {
      const events: RuntimeEvent[] = []
      cli.setEventSink((event) => events.push(event))

      expect(cli.consumeStartupNotices().join('\n')).toContain('malformed JSON')
      expect(cli.consumeStartupNotices()).toEqual([])
      expect(events).toEqual([])
    } finally {
      cli.closePolicyWatcher()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('routes warnings from a workspace switch and later reload to the live warning handler', async () => {
    const first = workspace()
    const second = workspace('{')
    const cli = cliIn(first)
    try {
      const events: string[] = []
      cli.consumeStartupNotices((message) => events.push(message))

      switchToTrusted(cli, second)
      expect(events.join(' ')).toContain('malformed JSON')

      events.length = 0
      writeFileSync(join(second, '.orchentra', 'permissions.json'), '[]')
      for (let i = 0; i < 100 && !JSON.stringify(events).includes('schema version'); i++) await Bun.sleep(20)
      expect(JSON.stringify(events)).toContain('schema version')
      expect(cli.consumeStartupNotices()).toEqual([])
    } finally {
      cli.closePolicyWatcher()
      rmSync(first, { recursive: true, force: true })
      rmSync(second, { recursive: true, force: true })
    }
  })

  test('writes mid-session warnings to stderr when no event sink is attached', () => {
    const first = workspace()
    const second = workspace('{')
    const cli = cliIn(first)
    const original = process.stderr.write
    let written = ''
    try {
      cli.consumeStartupNotices()
      process.stderr.write = ((chunk: string) => {
        written += chunk
        return true
      }) as typeof process.stderr.write

      switchToTrusted(cli, second)

      expect(written).toContain('malformed JSON')
      expect(cli.consumeStartupNotices()).toEqual([])
    } finally {
      process.stderr.write = original
      cli.closePolicyWatcher()
      rmSync(first, { recursive: true, force: true })
      rmSync(second, { recursive: true, force: true })
    }
  })
})
