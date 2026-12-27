import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  ConversationRuntime,
  buildSystemPrompt,
  type ChatMessage,
  type Provider,
  type ToolDefinition,
} from '@orchentra/cli-core'
import { agentTool } from '../src/tools/agent-tool'
import { bashTool } from '../src/tools/bash-tool'
import { fileReadTool } from '../src/tools/file-read-tool'
import { grepTool } from '../src/tools/grep-tool'
import { closeAllPtySessions } from '../src/tools/pty-session'
import { ptyTool } from '../src/tools/pty-tool'
import { DefaultToolRegistry } from '../src'

const LOG = Array.from({ length: 6000 }, (_, i) => `log line ${i}`).join('\n')

const build: ToolDefinition = {
  name: 'build',
  description: 'build',
  level: 'read',
  inputSchema: { type: 'object' },
  execute: async () => ({ content: LOG, isError: false }),
}

/** Runs one turn against `provider`; the session's recovery files are removed afterwards. */
async function run(provider: Provider, toolOutputBudgetChars?: number): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), 'orchentra-recovery-'))
  const sessionId = randomUUID()
  try {
    const runtime = new ConversationRuntime(
      {
        model: 'test-model',
        maxOutputTokens: 1024,
        contextWindowTokens: 200_000,
        compactionThreshold: 0.9,
        keepRecentOnCompact: 6,
        budget: { maxSteps: 10, maxTokens: 200_000 },
        sessionId,
        cwd,
        toolOutputBudgetChars,
      },
      {
        provider,
        tools: new DefaultToolRegistry([build, bashTool, ptyTool, fileReadTool, grepTool, agentTool]),
        systemPrompt: buildSystemPrompt({ staticParts: ['root'], dynamicParts: [] }),
        traceSink: { append: () => {}, finalize: () => {} },
        permissionMode: 'danger-full-access',
      },
    )
    for await (const event of runtime.run({ userMessage: 'root task' })) {
      if (event.kind === 'error') throw new Error(event.message)
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
    rmSync(join(tmpdir(), 'orchentra-tool-output', sessionId), { recursive: true, force: true })
  }
}

const toolResults = (messages: readonly ChatMessage[]): string[] =>
  messages.filter((m) => m.role === 'tool').map((m) => String(m.content))

test('the model can page and search the full output at the path in the trim marker', async () => {
  let results: string[] = []
  await run({
    async *stream(request) {
      results = toolResults(request.messages)
      const path = /on (\S+\.txt) or grep/.exec(results[0] ?? '')?.[1]
      const calls = [
        { name: 'build', input: {} },
        { name: 'read_file', input: { path, offset: 3000, limit: 2 } },
        { name: 'grep_search', input: { pattern: 'line 3210$', path, output_mode: 'content' } },
        // Only this session's files are readable, not the shared folder above them.
        { name: 'read_file', input: { path: path && join(dirname(path), '../../other/tool-results/x.txt') } },
      ]
      const call = calls[results.length]
      if (call) yield { kind: 'tool-use', call: { ...call, id: `call-${results.length}` } }
      yield { kind: 'finish', stopReason: call ? 'tool_use' : 'end_turn' }
    },
  })
  expect(results[0]).not.toContain('log line 3000')
  expect(results[1]).toBe('log line 3000\nlog line 3001')
  expect(results[2]).toContain('log line 3210')
  expect(results[3]).toContain('escapes workspace boundary')
})

test('a failed command keeps its whole stderr trace and stays recoverable in full', async () => {
  let results: string[] = []
  const command =
    "seq -f 'compiled %g' 1 4000; echo 'TypeError: boom' >&2; seq -f '    at frame (src/app.ts:%g)' 1 450 >&2; exit 3"
  await run({
    async *stream(request) {
      results = toolResults(request.messages)
      const path = /on (\S+\.txt) or grep/.exec(results[0] ?? '')?.[1]
      const calls = [
        { name: 'bash', input: { command } },
        { name: 'grep_search', input: { pattern: '^compiled 2000$', path, output_mode: 'content' } },
      ]
      const call = calls[results.length]
      if (call) yield { kind: 'tool-use', call: { ...call, id: `call-${results.length}` } }
      yield { kind: 'finish', stopReason: call ? 'tool_use' : 'end_turn' }
    },
  })
  expect(results[0]).toStartWith('exit code 3\ncompiled 1\n')
  expect(results[0]).toContain('TypeError: boom\n    at frame (src/app.ts:1)\n')
  expect(results[0]).toContain('    at frame (src/app.ts:450)\n')
  expect(results[0]).not.toContain('compiled 2000\n')
  expect(results[0]!.length).toBeLessThan(24_500)
  expect(results[1]).toContain('compiled 2000')
})

for (const [exit, keepsCause] of [
  [3, true],
  [0, false],
] as const) {
  test(`a pty command that exits ${exit} is trimmed as a ${exit ? 'failure' : 'success'}`, async () => {
    let results: string[] = []
    // One long error line, then more stack than half the budget holds.
    const input =
      "seq -f 'compiled %g' 1 700; printf '%03000d ROOT CAUSE\\n' 0; " +
      `seq -f '    at frame (src/app.ts:%g)' 1 480; (exit ${exit})`
    try {
      await run({
        async *stream(request) {
          results = toolResults(request.messages)
          const call = [{ action: 'start' }, { action: 'write', input }][results.length]
          if (call) yield { kind: 'tool-use', call: { id: `call-${results.length}`, name: 'pty', input: call } }
          yield { kind: 'finish', stopReason: call ? 'tool_use' : 'end_turn' }
        },
      })
    } finally {
      await closeAllPtySessions()
    }
    expect(results[1]).toStartWith('compiled 1\n')
    expect(results[1]).toContain('trimmed by tool-output budget')
    expect(results[1]).toContain(`at frame (src/app.ts:480)\n[pty main idle exit=${exit} `)
    expect(results[1]!.includes('ROOT CAUSE')).toBe(keepsCause)
  })
}

for (const [budget, trimmed] of [
  [undefined, true],
  [0, false],
] as const) {
  test(`a sub-agent inherits the parent's budget (${budget})`, async () => {
    let childResult = ''
    await run(
      {
        async *stream(request) {
          const child = request.messages.some((m) => m.role === 'user' && String(m.content).includes('child task'))
          const results = toolResults(request.messages)
          if (child && results[0]) childResult = results[0]
          if (results.length === 0) {
            const call = child
              ? { id: 'child-build', name: 'build', input: {} }
              : { id: 'spawn', name: 'agent', input: { prompt: 'child task' } }
            yield { kind: 'tool-use', call }
          } else yield { kind: 'text-delta', delta: 'finished' }
          yield { kind: 'finish', stopReason: results.length === 0 ? 'tool_use' : 'end_turn' }
        },
      },
      budget,
    )
    expect(childResult.includes('trimmed by tool-output budget')).toBe(trimmed)
    expect(childResult === LOG).toBe(!trimmed)
  })
}
