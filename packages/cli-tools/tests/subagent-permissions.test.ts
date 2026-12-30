import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ConversationRuntime,
  HookRunner,
  buildSystemPrompt,
  createEnforcer,
  evaluate,
  type PermissionMode,
  type PolicyRule,
  type PromptRequest,
  type Provider,
  type ToolCall,
  type ToolDefinition,
} from '@orchentra/cli-core'
import { agentTool } from '../src/tools/agent-tool'
import { agentControlTool, resetChildRegistryForTests } from '../src/tools/subagent-lifecycle'
import { DefaultToolRegistry } from '../src'

const DENY_PUSH: PolicyRule = { tool: 'bash', pattern: 'git push*', decision: 'deny' }

type Call = Omit<ToolCall, 'id'>
const bash = (command: string): Call => ({ name: 'bash', input: { command } })

/** A user's pre-tool hook that reacts to `git push` and lets everything else through. */
const pushHook = (reaction: string): HookRunner =>
  new HookRunner({ preToolUse: [`case "$HOOK_TOOL_INPUT" in *'"git push'*) ${reaction};; esac`] })

/** Plays each agent's script, keyed by its latest user message, one tool call per turn. */
function providerFor(scripts: Record<string, Call[]>): Provider {
  let id = 0
  return {
    async *stream(request) {
      const start = request.messages.findLastIndex((m) => m.role === 'user')
      const done = request.messages.slice(start).filter((m) => m.role === 'tool').length
      const call = scripts[String(request.messages[start]?.content)]?.[done]
      if (call) yield { kind: 'tool-use', call: { ...call, id: `call-${id++}` } }
      else yield { kind: 'text-delta', delta: 'finished' }
      yield { kind: 'finish', stopReason: call ? 'tool_use' : 'end_turn' }
    },
  }
}

describe('sub-agent permissions', () => {
  let cwd: string
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'orchentra-subagent-perms-'))
    resetChildRegistryForTests()
  })
  afterEach(() => rmSync(cwd, { recursive: true, force: true }))

  async function runParent(
    scripts: Record<string, Call[]>,
    rules: PolicyRule[],
    permissionMode: PermissionMode = 'workspace-write',
    hookRunner?: HookRunner,
    enforced = true,
  ): Promise<{ ran: string[]; prompts: PromptRequest[]; denied: string[] }> {
    const ran: string[] = []
    const prompts: PromptRequest[] = []
    const denied: string[] = []
    const fake = (name: string, level: ToolDefinition['level']): ToolDefinition => ({
      name,
      description: name,
      level,
      inputSchema: { type: 'object' },
      execute: async (args) => {
        const input = args as { command?: string; path?: string }
        ran.push(input.command ?? `${name} ${input.path}`)
        return { content: 'ok', isError: false }
      },
    })
    const tools = new DefaultToolRegistry([
      fake('bash', 'admin'),
      fake('write_file', 'write'),
      agentTool,
      agentControlTool,
    ])
    const runtime = new ConversationRuntime(
      {
        model: 'test-model',
        maxOutputTokens: 1024,
        contextWindowTokens: 100_000,
        compactionThreshold: 0.8,
        keepRecentOnCompact: 4,
        budget: { maxSteps: 20, maxTokens: 100_000 },
        sessionId: 'parent',
        cwd,
      },
      {
        provider: providerFor(scripts),
        tools,
        systemPrompt: buildSystemPrompt({ staticParts: ['root'], dynamicParts: [] }),
        traceSink: { append: () => {}, finalize: () => {} },
        permissionMode,
        hookRunner,
        ...(enforced && {
          enforcer: createEnforcer(),
          enforcerAskUser: async (request) => {
            prompts.push(request)
            return 'allow-once'
          },
          enforcerPolicy: (call) => evaluate(call, { version: 1, rules }),
          enforcerNotifyPolicy: async ({ kind, rule }) => {
            if (kind === 'deny') denied.push(rule.pattern)
          },
          enforcerToolRequirements: tools.requirements(),
        }),
      },
    )
    for await (const event of runtime.run({ userMessage: 'root task' })) {
      if (event.kind === 'error') throw new Error(event.message)
    }
    return { ran, prompts, denied }
  }

  for (const mode of ['workspace-write', 'danger-full-access'] as const) {
    test(`a parent deny rule blocks a sub-agent while other commands run (${mode})`, async () => {
      const { ran, prompts, denied } = await runParent(
        {
          'root task': [{ name: 'agent', input: { prompt: 'child' } }],
          child: [bash('git push origin main'), bash('bun test')],
        },
        [DENY_PUSH],
        mode,
      )
      expect(ran).toEqual(['bun test'])
      expect(denied).toEqual(['git push*'])
      // Only the spawn itself may prompt; the child never does.
      expect(prompts.map((p) => p.toolName)).toEqual(mode === 'workspace-write' ? ['agent'] : [])
    })
  }

  test('the deny rule reaches fan-out tasks and nested sub-agents', async () => {
    const { ran, denied } = await runParent(
      {
        'root task': [{ name: 'agent', input: { tasks: ['child a', 'child b'] } }],
        'child a': [bash('git push origin a')],
        'child b': [{ name: 'agent', input: { prompt: 'grandchild' } }],
        grandchild: [bash('git push origin b'), bash('bun run lint')],
      },
      [DENY_PUSH],
    )
    expect(ran).toEqual(['bun run lint'])
    expect(denied).toHaveLength(2)
  })

  test('the deny rule reaches background children, before and after resume', async () => {
    // agent_control needs the id the spawn returned, so read it back from "status".
    const child: ToolDefinition['execute'] = agentControlTool.execute
    let id = ''
    agentControlTool.execute = async (args, ctx) => {
      if (!id) id = (await child({ action: 'status' }, ctx)).content.split(':')[0]!
      return child({ ...(args as object), agentId: id }, ctx)
    }
    try {
      const { ran, denied } = await runParent(
        {
          'root task': [
            { name: 'agent', input: { prompt: 'child', background: true } },
            { name: 'agent_control', input: { action: 'wait' } },
            { name: 'agent_control', input: { action: 'resume', instruction: 'continue' } },
            { name: 'agent_control', input: { action: 'wait' } },
          ],
          child: [bash('git push origin main'), bash('bun test')],
          continue: [bash('git push origin again'), bash('bun run lint')],
        },
        [DENY_PUSH],
      )
      expect(ran).toEqual(['bun test', 'bun run lint'])
      expect(denied).toHaveLength(2)
    } finally {
      agentControlTool.execute = child
    }
  })

  test('an ask rule denies in a sub-agent instead of prompting', async () => {
    const { ran, prompts } = await runParent(
      {
        'root task': [{ name: 'agent', input: { prompt: 'child' } }],
        child: [bash('git push origin main'), bash('bun test')],
      },
      [{ ...DENY_PUSH, decision: 'ask' }],
    )
    expect(ran).toEqual(['bun test'])
    expect(prompts.map((p) => p.toolName)).toEqual(['agent'])
  })

  test('the parent write boundary applies to a sub-agent', async () => {
    const { ran } = await runParent(
      {
        'root task': [{ name: 'agent', input: { prompt: 'child' } }],
        child: [
          { name: 'write_file', input: { path: '/etc/outside.txt', content: 'x' } },
          { name: 'write_file', input: { path: 'inside.txt', content: 'x' } },
        ],
      },
      [],
    )
    expect(ran).toEqual(['write_file inside.txt'])
  })

  test('a pre-tool deny hook blocks sub-agents and nested sub-agents', async () => {
    const { ran } = await runParent(
      {
        'root task': [{ name: 'agent', input: { prompt: 'child' } }],
        child: [bash('git push origin main'), bash('bun test'), { name: 'agent', input: { prompt: 'grandchild' } }],
        grandchild: [bash('git push origin main'), bash('bun run lint')],
      },
      [],
      'workspace-write',
      pushHook('exit 2'),
    )
    expect(ran).toEqual(['bun test', 'bun run lint'])
  })

  test('a pre-tool ask hook denies in a sub-agent instead of prompting', async () => {
    const ask = JSON.stringify({ hookSpecificOutput: { permissionDecision: 'ask' } })
    const { ran, prompts } = await runParent(
      {
        'root task': [bash('git push origin root'), { name: 'agent', input: { prompt: 'child' } }],
        child: [bash('git push origin main'), bash('bun test')],
      },
      [],
      'workspace-write',
      pushHook(`echo '${ask}'`),
    )
    // The parent can still confirm its own push.
    expect(ran).toEqual(['git push origin root', 'bun test'])
    expect(prompts.map((p) => p.toolName)).toEqual(['bash', 'agent'])
  })

  test('a pre-tool JSON deny hook blocks a sub-agent that has no enforcer', async () => {
    const deny = JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny' } })
    const { ran } = await runParent(
      {
        'root task': [{ name: 'agent', input: { prompt: 'child' } }],
        child: [bash('git push origin main'), bash('bun test')],
      },
      [],
      'workspace-write',
      pushHook(`echo '${deny}'`),
      false,
    )
    expect(ran).toEqual(['bun test'])
  })
})
