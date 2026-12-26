import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CompletionPolicy,
  ConversationRuntime,
  buildSystemPrompt,
  createRunState,
  recordToolResult,
  traceManifestPath,
  traceSpecPath,
  type ConversationConfig,
  type ConversationDeps,
  type Provider,
  type ProviderStreamEvent,
  type RunState,
  type RuntimeEvent,
  type ToolRegistry,
  type ToolResult,
} from '../src/runtime'

function provider(turns: ProviderStreamEvent[][]): Provider {
  let index = 0
  return {
    async *stream() {
      for (const event of turns[index++] ?? []) yield event
    },
  }
}

function verificationTools(): ToolRegistry {
  return {
    list: () => [{ name: 'verify', description: 'run verification', inputSchema: { type: 'object' } }],
    has: (name) => name === 'verify',
    register: () => {},
    execute: async (): Promise<ToolResult> => ({
      content: 'tests passed',
      isError: false,
      evidence: [{ kind: 'exit-status', summary: 'exit code 0', detail: { exitCode: 0, command: 'bun test' } }],
    }),
  }
}

function config(cwd: string): ConversationConfig {
  return {
    model: 'test',
    maxOutputTokens: 1024,
    contextWindowTokens: 200_000,
    compactionThreshold: 0.8,
    keepRecentOnCompact: 6,
    budget: { maxSteps: 10, maxTokens: 100_000 },
    sessionId: 'completion-gate',
    cwd,
  }
}

function deps(source: Provider, tools: ToolRegistry): ConversationDeps {
  return { provider: source, tools, systemPrompt: buildSystemPrompt({ staticParts: ['test'], dynamicParts: [] }) }
}

function policy(replay?: ConstructorParameters<typeof CompletionPolicy>[0]['replay']): CompletionPolicy {
  return new CompletionPolicy({
    obligations: [{ id: 'test', description: 'tests pass', evidenceKinds: ['exit-status'] }],
    k: 3,
    maxRetries: 2,
    replay,
  })
}

async function run(
  runtime: ConversationRuntime,
  input: Parameters<ConversationRuntime['run']>[0],
): Promise<RuntimeEvent[]> {
  const events: RuntimeEvent[] = []
  for await (const event of runtime.run(input)) events.push(event)
  return events
}

describe('CompletionPolicy gate', () => {
  test('unverified fixture cannot report done even when provider says end_turn', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'orchentra-gate-missing-'))
    try {
      const runtime = new ConversationRuntime(
        config(cwd),
        deps(
          provider([
            [{ kind: 'finish', stopReason: 'end_turn' }],
            [{ kind: 'finish', stopReason: 'end_turn' }],
            [{ kind: 'finish', stopReason: 'end_turn' }],
          ]),
          verificationTools(),
        ),
      )
      const events = await run(runtime, { userMessage: 'fix fixture', completionPolicy: policy() })
      const done = events
        .filter((event): event is Extract<RuntimeEvent, { kind: 'done' }> => event.kind === 'done')
        .at(-1)
      const gates = events.filter(
        (event): event is Extract<RuntimeEvent, { kind: 'gate_decision' }> => event.kind === 'gate_decision',
      )

      expect(done?.reason).toBe('gate_failed')
      expect(gates).toHaveLength(3)
      expect(gates.every((event) => event.decision.outcome === 'assert_failed')).toBe(true)
      expect(events.some((event) => event.kind === 'done' && event.reason === 'stop')).toBe(false)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test('approved k/k gate records decision, finalizes manifest, then emits replay spec from it', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'orchentra-gate-pass-'))
    try {
      const runtime = new ConversationRuntime(
        config(cwd),
        deps(
          provider([
            [
              { kind: 'tool-use', call: { id: 'verify-1', name: 'verify', input: {} } },
              { kind: 'finish', stopReason: 'tool_use' },
            ],
            [{ kind: 'finish', stopReason: 'end_turn' }],
          ]),
          verificationTools(),
        ),
      )
      const events = await run(runtime, { userMessage: 'fix fixture', completionPolicy: policy() })
      const done = events.find((event): event is Extract<RuntimeEvent, { kind: 'done' }> => event.kind === 'done')
      const decision = events.find(
        (event): event is Extract<RuntimeEvent, { kind: 'gate_decision' }> => event.kind === 'gate_decision',
      )
      const traceId = runtime.lastTraceId!

      expect(done?.reason).toBe('stop')
      expect(decision?.decision.outcome).toBe('pass')
      expect(decision?.decision.trials).toHaveLength(3)
      const manifest = JSON.parse(readFileSync(traceManifestPath(cwd, traceId), 'utf8')) as {
        gateDecisions: Array<{ outcome: string }>
      }
      expect(manifest.gateDecisions.at(-1)?.outcome).toBe('pass')
      const spec = traceSpecPath(cwd, traceId)
      expect(existsSync(spec)).toBe(true)
      expect(readFileSync(spec, 'utf8')).toContain(traceManifestPath(cwd, traceId))
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test('seeded 1/3 replay auto-quarantines with normalized failure signature', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'orchentra-gate-flaky-'))
    try {
      const replay = {
        replay: async () => [
          { passed: true, summary: 'trial 1 passed' },
          { passed: false, summary: 'trial 2 failed at 2026-07-15T12:30:00Z /tmp/flaky.ts:44' },
          { passed: false, summary: 'trial 3 failed at 2026-07-15T12:30:01Z /tmp/flaky.ts:45' },
        ],
      }
      const runtime = new ConversationRuntime(
        config(cwd),
        deps(
          provider([
            [
              { kind: 'tool-use', call: { id: 'verify-1', name: 'verify', input: {} } },
              { kind: 'finish', stopReason: 'tool_use' },
            ],
            [{ kind: 'finish', stopReason: 'end_turn' }],
          ]),
          verificationTools(),
        ),
      )
      const events = await run(runtime, { userMessage: 'flaky fixture', completionPolicy: policy(replay) })
      const done = events.find((event): event is Extract<RuntimeEvent, { kind: 'done' }> => event.kind === 'done')
      const decision = events.find(
        (event): event is Extract<RuntimeEvent, { kind: 'gate_decision' }> => event.kind === 'gate_decision',
      )
      const quarantined = events.find(
        (event): event is Extract<RuntimeEvent, { kind: 'run_state' }> =>
          event.kind === 'run_state' && event.state.state === 'QUARANTINE',
      )

      expect(done?.reason).toBe('quarantined')
      expect(decision?.decision.outcome).toBe('quarantined')
      expect(quarantined?.state.artifacts[0]?.uri).toMatch(/\.orchentra\/quarantine\/[a-f0-9]{16}\.json$/)
      expect(existsSync(quarantined!.state.artifacts[0]!.uri)).toBe(true)
      const saved = JSON.parse(readFileSync(quarantined!.state.artifacts[0]!.uri, 'utf8')) as {
        signature: { normalizedLog: string }
      }
      expect(saved.signature.normalizedLog).toContain('<TS>')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test('restored mid-EXECUTE state resumes through observe/assert/gate to done', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'orchentra-gate-resume-'))
    try {
      let state: RunState = createRunState('interrupted fixture', policy().obligations, '2026-07-15T00:00:00.000Z')
      state = recordToolResult(
        state,
        {
          id: 'verify-before-kill',
          content: 'tests passed',
          isError: false,
          evidence: [{ kind: 'exit-status', summary: 'exit code 0' }],
        },
        '2026-07-15T00:00:01.000Z',
      )
      state = { ...state, state: 'EXECUTE' }
      const runtime = new ConversationRuntime(
        config(cwd),
        deps(provider([[{ kind: 'finish', stopReason: 'end_turn' }]]), verificationTools()),
      )
      const events = await run(runtime, {
        userMessage: 'interrupted fixture',
        completionPolicy: policy(),
        runState: state,
        resume: true,
      })
      const states = events
        .filter((event): event is Extract<RuntimeEvent, { kind: 'run_state' }> => event.kind === 'run_state')
        .map((event) => event.state.state)

      expect(states).toContain('OBSERVE')
      expect(states).toContain('ASSERT')
      expect(states).toContain('GATE')
      expect(states.at(-1)).toBe('DONE')
      expect(events.find((event) => event.kind === 'done')?.reason).toBe('stop')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test('rejects verification evidence recorded before a later workspace mutation', () => {
    let state = createRunState('stale evidence fixture', policy().obligations, '2026-07-15T00:00:00.000Z')
    state = recordToolResult(
      state,
      {
        id: 'verify-before-edit',
        content: 'tests passed',
        isError: false,
        evidence: [{ kind: 'exit-status', summary: 'exit code 0' }],
      },
      '2026-07-15T00:00:01.000Z',
    )
    expect(policy().assert(state).passed).toBe(true)

    state = recordToolResult(
      state,
      {
        id: 'edit-after-verify',
        content: 'edited: src/app.ts',
        isError: false,
        artifacts: [{ uri: '/tmp/src/app.ts', kind: 'file', action: 'modified' }],
        evidence: [{ kind: 'diff', summary: '1 hunk applied to /tmp/src/app.ts' }],
      },
      '2026-07-15T00:00:02.000Z',
    )

    expect(policy().assert(state)).toEqual({ passed: false, missingObligations: ['test'] })

    state = recordToolResult(
      state,
      {
        id: 'verify-after-edit',
        content: 'tests passed',
        isError: false,
        evidence: [{ kind: 'exit-status', summary: 'exit code 0' }],
      },
      '2026-07-15T00:00:03.000Z',
    )
    expect(policy().assert(state).passed).toBe(true)
  })

  test('mutating bash invalidates prior evidence and its own exit status is not verification', () => {
    let state = createRunState('mutating bash fixture', policy().obligations, '2026-07-15T00:00:00.000Z')
    state = recordToolResult(
      state,
      {
        id: 'verify-1',
        content: 'tests passed',
        isError: false,
        evidence: [{ kind: 'exit-status', summary: 'exit code 0' }],
      },
      '2026-07-15T00:00:01.000Z',
    )
    state = recordToolResult(
      state,
      {
        id: 'bash-mutate',
        content: '',
        isError: false,
        mutatesWorkspace: true,
        evidence: [{ kind: 'exit-status', summary: 'exit code 0', detail: { command: 'rm src/app.ts' } }],
      },
      '2026-07-15T00:00:02.000Z',
    )
    expect(policy().assert(state)).toEqual({ passed: false, missingObligations: ['test'] })

    state = recordToolResult(
      state,
      {
        id: 'verify-2',
        content: 'tests passed',
        isError: false,
        evidence: [{ kind: 'exit-status', summary: 'exit code 0' }],
      },
      '2026-07-15T00:00:03.000Z',
    )
    expect(policy().assert(state).passed).toBe(true)
  })

  test('runtime requires verification after the last edit before reporting stop', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'orchentra-gate-stale-edit-'))
    try {
      const tools: ToolRegistry = {
        list: () => [
          { name: 'verify', description: 'run verification', inputSchema: { type: 'object' } },
          { name: 'edit_file', description: 'edit file', inputSchema: { type: 'object' } },
        ],
        has: (name) => name === 'verify' || name === 'edit_file',
        register: () => {},
        execute: async (name): Promise<ToolResult> =>
          name === 'edit_file'
            ? {
                content: 'edited: /tmp/app.ts',
                isError: false,
                artifacts: [{ uri: '/tmp/app.ts', kind: 'file', action: 'modified' }],
                evidence: [{ kind: 'diff', summary: '1 hunk applied' }],
              }
            : {
                content: 'tests passed',
                isError: false,
                evidence: [{ kind: 'exit-status', summary: 'exit code 0', detail: { exitCode: 0 } }],
              },
      }
      const runtime = new ConversationRuntime(
        config(cwd),
        deps(
          provider([
            [
              { kind: 'tool-use', call: { id: 'verify-1', name: 'verify', input: {} } },
              { kind: 'finish', stopReason: 'tool_use' },
            ],
            [
              { kind: 'tool-use', call: { id: 'edit-1', name: 'edit_file', input: {} } },
              { kind: 'finish', stopReason: 'tool_use' },
            ],
            [{ kind: 'finish', stopReason: 'end_turn' }],
            [{ kind: 'finish', stopReason: 'end_turn' }],
            [{ kind: 'finish', stopReason: 'end_turn' }],
          ]),
          tools,
        ),
      )
      const events = await run(runtime, { userMessage: 'fix stale edit fixture', completionPolicy: policy() })
      const done = events.find((event): event is Extract<RuntimeEvent, { kind: 'done' }> => event.kind === 'done')
      const gates = events.filter(
        (event): event is Extract<RuntimeEvent, { kind: 'gate_decision' }> => event.kind === 'gate_decision',
      )

      expect(done?.reason).toBe('gate_failed')
      expect(gates).toHaveLength(3)
      expect(gates.every((event) => event.decision.outcome === 'assert_failed')).toBe(true)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test('runtime passes when verification runs after the last edit', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'orchentra-gate-fresh-edit-'))
    try {
      const tools: ToolRegistry = {
        list: () => [
          { name: 'verify', description: 'run verification', inputSchema: { type: 'object' } },
          { name: 'edit_file', description: 'edit file', inputSchema: { type: 'object' } },
        ],
        has: (name) => name === 'verify' || name === 'edit_file',
        register: () => {},
        execute: async (name): Promise<ToolResult> =>
          name === 'edit_file'
            ? {
                content: 'edited: /tmp/app.ts',
                isError: false,
                artifacts: [{ uri: '/tmp/app.ts', kind: 'file', action: 'modified' }],
                evidence: [{ kind: 'diff', summary: '1 hunk applied' }],
              }
            : {
                content: 'tests passed',
                isError: false,
                evidence: [{ kind: 'exit-status', summary: 'exit code 0', detail: { exitCode: 0 } }],
              },
      }
      const runtime = new ConversationRuntime(
        config(cwd),
        deps(
          provider([
            [
              { kind: 'tool-use', call: { id: 'verify-1', name: 'verify', input: {} } },
              { kind: 'finish', stopReason: 'tool_use' },
            ],
            [
              { kind: 'tool-use', call: { id: 'edit-1', name: 'edit_file', input: {} } },
              { kind: 'finish', stopReason: 'tool_use' },
            ],
            [
              { kind: 'tool-use', call: { id: 'verify-2', name: 'verify', input: {} } },
              { kind: 'finish', stopReason: 'tool_use' },
            ],
            [{ kind: 'finish', stopReason: 'end_turn' }],
          ]),
          tools,
        ),
      )
      const events = await run(runtime, { userMessage: 'fix fresh edit fixture', completionPolicy: policy() })
      const done = events.find((event): event is Extract<RuntimeEvent, { kind: 'done' }> => event.kind === 'done')
      const gate = events.find(
        (event): event is Extract<RuntimeEvent, { kind: 'gate_decision' }> => event.kind === 'gate_decision',
      )

      expect(done?.reason).toBe('stop')
      expect(gate?.decision.outcome).toBe('pass')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test('replay-less gate records skipped replay instead of fabricating k/k passes', async () => {
    let state = createRunState('replay-less fixture', policy().obligations, '2026-07-15T00:00:00.000Z')
    state = recordToolResult(
      state,
      {
        id: 'verify-1',
        content: 'tests passed',
        isError: false,
        evidence: [{ kind: 'exit-status', summary: 'exit code 0' }],
      },
      '2026-07-15T00:00:01.000Z',
    )
    const decision = await policy().decide(state, '2026-07-15T00:00:02.000Z')

    expect(decision.outcome).toBe('pass')
    expect(decision.replaySkipped).toBe(true)
    expect(decision.summary).toContain('skipped')
    expect(decision.summary).not.toContain('3/3 replay trials passed')
    expect(decision.trials).toHaveLength(3)
    expect(decision.trials.every((trial) => trial.skipped === true)).toBe(true)
    expect(decision.trials.every((trial) => trial.passed === false)).toBe(true)
    expect(decision.trials.every((trial) => trial.summary.includes('skipped'))).toBe(true)
  })

  test('replay-less gate spec does not count skipped trials as passes', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'orchentra-gate-skipped-spec-'))
    try {
      const runtime = new ConversationRuntime(
        config(cwd),
        deps(
          provider([
            [
              { kind: 'tool-use', call: { id: 'verify-1', name: 'verify', input: {} } },
              { kind: 'finish', stopReason: 'tool_use' },
            ],
            [{ kind: 'finish', stopReason: 'end_turn' }],
          ]),
          verificationTools(),
        ),
      )
      const events = await run(runtime, { userMessage: 'replay skipped spec', completionPolicy: policy() })
      const decision = events.find(
        (event): event is Extract<RuntimeEvent, { kind: 'gate_decision' }> => event.kind === 'gate_decision',
      )
      expect(decision?.decision.outcome).toBe('pass')
      expect(decision?.decision.trials.every((trial) => trial.skipped === true && trial.passed === false)).toBe(true)
      const spec = readFileSync(traceSpecPath(cwd, runtime.lastTraceId!), 'utf8')
      expect(spec).toContain('const expectedPasses = 0')
      expect(spec).toContain('const expectedTrials = 0')
      expect(spec).toContain('const replaySkipped = true')
      expect(spec).toContain('replaySkipped ? test.skip : test')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test('requireReplay refuses to pass without a replay executor', async () => {
    const strict = new CompletionPolicy({
      obligations: [{ id: 'test', description: 'tests pass', evidenceKinds: ['exit-status'] }],
      k: 3,
      maxRetries: 2,
      requireReplay: true,
    })
    let state = createRunState('strict replay fixture', strict.obligations, '2026-07-15T00:00:00.000Z')
    state = recordToolResult(
      state,
      {
        id: 'verify-1',
        content: 'tests passed',
        isError: false,
        evidence: [{ kind: 'exit-status', summary: 'exit code 0' }],
      },
      '2026-07-15T00:00:01.000Z',
    )
    const decision = await strict.decide(state, '2026-07-15T00:00:02.000Z')

    expect(decision.outcome).toBe('gate_failed')
    expect(decision.summary).toContain('replay executor required')
    expect(decision.trials.every((trial) => trial.passed === false)).toBe(true)
  })

  test('retries transient partial replay before giving up', async () => {
    let calls = 0
    const replay = {
      replay: async () => {
        calls++
        return calls === 1
          ? [
              { passed: true, summary: 'trial 1 passed' },
              { passed: false, summary: 'trial 2 transient failure' },
              { passed: false, summary: 'trial 3 transient failure' },
            ]
          : [
              { passed: true, summary: 'trial 1 passed' },
              { passed: true, summary: 'trial 2 passed' },
              { passed: true, summary: 'trial 3 passed' },
            ]
      },
    }
    const retrying = new CompletionPolicy({
      obligations: [{ id: 'test', description: 'tests pass', evidenceKinds: ['exit-status'] }],
      k: 3,
      maxRetries: 2,
      maxReplayRetries: 1,
      replay,
    })
    let state = createRunState('transient replay fixture', retrying.obligations, '2026-07-15T00:00:00.000Z')
    state = recordToolResult(
      state,
      {
        id: 'verify-1',
        content: 'tests passed',
        isError: false,
        evidence: [{ kind: 'exit-status', summary: 'exit code 0' }],
      },
      '2026-07-15T00:00:01.000Z',
    )
    const decision = await retrying.decide(state, '2026-07-15T00:00:02.000Z')

    expect(calls).toBe(2)
    expect(decision.outcome).toBe('pass')
    expect(decision.trials.every((trial) => trial.passed)).toBe(true)
  })
})
