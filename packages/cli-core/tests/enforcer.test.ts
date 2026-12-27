import { describe, expect, test } from 'bun:test'
import {
  createEnforcer,
  type AskUser,
  type Decision,
  type PromptChoice,
  type PromptRequest,
} from '../src/permissions/enforcer'
import { evaluate, type Ruleset } from '../src/permissions/policy'
import { createPermissionStore } from '../src/permissions/store'
import type { ToolCall } from '../src/runtime/events'

const bashCall: ToolCall = { id: 't1', name: 'bash', input: { command: 'npm publish --access public' } }
const readCall: ToolCall = { id: 't2', name: 'read_file', input: { path: '/tmp/x' } }

const ctx = (askUser: AskUser): { mode: 'workspace-write'; askUser: AskUser } => ({ mode: 'workspace-write', askUser })

describe('enforce', () => {
  test('auto-allows read-class tools without consulting askUser', async () => {
    let called = false
    const askUser: AskUser = async () => {
      called = true
      return 'deny'
    }
    const decision = await createEnforcer().enforce(readCall, ctx(askUser))
    expect(decision.kind).toBe('allow')
    expect(called).toBe(false)
  })

  test('auto-allows actual read-class registry tools without consulting askUser', async () => {
    for (const name of ['read_file', 'glob_search', 'grep_search', 'git_status', 'git_diff', 'git_log']) {
      let called = false
      const decision = await createEnforcer().enforce(
        { id: name, name, input: { path: '/tmp/x', pattern: 'TODO' } },
        {
          mode: 'workspace-write',
          askUser: async () => {
            called = true
            return 'deny'
          },
          toolRequirements: {
            [name]: 'read-only',
          },
        },
      )
      expect(decision.kind).toBe('allow')
      expect(called).toBe(false)
    }
  })

  test('admin web tools do not use the read auto-allow path', async () => {
    let prompted = false
    const decision = await createEnforcer().enforce(
      { id: 'web', name: 'web_search', input: { query: 'release notes' } },
      {
        mode: 'workspace-write',
        askUser: async () => {
          prompted = true
          return 'allow-once'
        },
        toolRequirements: { web_search: 'danger-full-access' },
      },
    )
    expect(prompted).toBe(true)
    expect(decision.kind).toBe('allow')
  })

  test('prompts for non-read tools and allows on "allow-once"', async () => {
    const seen: PromptRequest[] = []
    const askUser: AskUser = async (req) => {
      seen.push(req)
      return 'allow-once'
    }
    const decision = await createEnforcer().enforce(bashCall, ctx(askUser))
    expect(decision.kind).toBe('allow')
    expect(seen).toHaveLength(1)
    expect(seen[0]?.toolName).toBe('bash')
    expect(seen[0]?.suggestedPattern).toContain('npm publish')
  })

  test('"allow-pattern" also allows in A2 (no store yet — slice A3 will persist)', async () => {
    const askUser: AskUser = async () => 'allow-pattern'
    const decision = await createEnforcer().enforce(bashCall, ctx(askUser))
    expect(decision.kind).toBe('allow')
  })

  test('"deny" returns a denied decision the agent can react to', async () => {
    const askUser: AskUser = async () => 'deny'
    const decision = await createEnforcer().enforce(bashCall, ctx(askUser))
    expect(decision.kind).toBe('deny')
    if (decision.kind === 'deny') expect(decision.reason).toMatch(/denied/i)
  })

  test('"cancel" returns a denied decision with a distinct cancel reason', async () => {
    const askUser: AskUser = async () => 'cancel'
    const decision = await createEnforcer().enforce(bashCall, ctx(askUser))
    expect(decision.kind).toBe('deny')
    if (decision.kind === 'deny') expect(decision.reason).toMatch(/cancel/i)
  })

  test('passes JSON-stringified input through to the prompt request', async () => {
    let captured: PromptRequest | null = null
    const askUser: AskUser = async (req) => {
      captured = req
      return 'allow-once'
    }
    await createEnforcer().enforce(bashCall, ctx(askUser))
    expect(captured?.inputJson).toBe(JSON.stringify({ command: 'npm publish --access public' }))
  })
})

describe('enforce — policy hook', () => {
  test('policy allow → allow and fires notifyPolicy with kind allow', async () => {
    const calls: { kind: string; pattern: string }[] = []
    const decision = await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser: async () => 'deny',
      policy: () => ({ kind: 'allow', rule: { tool: 'bash', pattern: 'npm publish *', decision: 'allow' } }),
      notifyPolicy: async (info) => {
        calls.push({ kind: info.kind, pattern: info.rule.pattern })
      },
    })
    expect(decision.kind).toBe('allow')
    expect(calls).toEqual([{ kind: 'allow', pattern: 'npm publish *' }])
  })

  test('policy deny → deny with reason and fires notifyPolicy with kind deny', async () => {
    const calls: { kind: string; pattern: string }[] = []
    const decision = await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser: async () => 'allow-once',
      policy: () => ({ kind: 'deny', rule: { tool: 'bash', pattern: '*', decision: 'deny' } }),
      notifyPolicy: async (info) => {
        calls.push({ kind: info.kind, pattern: info.rule.pattern })
      },
    })
    expect(decision.kind).toBe('deny')
    if (decision.kind === 'deny') expect(decision.reason).toMatch(/policy deny/i)
    expect(calls).toEqual([{ kind: 'deny', pattern: '*' }])
  })

  test('policy no-match → falls through to existing layers (store / askUser)', async () => {
    let prompted = false
    await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser: async () => {
        prompted = true
        return 'deny'
      },
      policy: () => ({ kind: 'no-match' }),
    })
    expect(prompted).toBe(true)
  })

  test('destructive hard-deny still wins over a policy allow', async () => {
    const decision = await createEnforcer().enforce(
      { id: 't', name: 'bash', input: { command: 'rm -rf /' } },
      {
        mode: 'danger-full-access',
        askUser: async () => 'allow-once',
        policy: () => ({ kind: 'allow', rule: { tool: 'bash', pattern: '*', decision: 'allow' } }),
      },
    )
    expect(decision.kind).toBe('deny')
    if (decision.kind === 'deny') expect(decision.reason).toMatch(/destructive/i)
  })

  test('policy allow short-circuits before consulting the store', async () => {
    const store = createPermissionStore()
    store.remember({ tool: 'bash', pattern: '*', decision: 'deny' })
    const decision = await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser: async () => 'deny',
      policy: () => ({ kind: 'allow', rule: { tool: 'bash', pattern: 'npm publish *', decision: 'allow' } }),
      store,
    })
    expect(decision.kind).toBe('allow')
  })

  test('policy ask → forces askUser even when stored allow rule would match', async () => {
    const store = createPermissionStore()
    store.remember({ tool: 'bash', pattern: 'npm publish *', decision: 'allow' })
    let prompted = false
    const decision = await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser: async () => {
        prompted = true
        return 'allow-once'
      },
      policy: () => ({ kind: 'ask', rule: { tool: 'bash', pattern: 'npm publish *', decision: 'ask' } }),
      store,
    })
    expect(prompted).toBe(true)
    expect(decision.kind).toBe('allow')
  })

  test('policy ask → user "deny" turns into a deny decision', async () => {
    const decision = await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser: async () => 'deny',
      policy: () => ({ kind: 'ask', rule: { tool: 'bash', pattern: 'npm publish *', decision: 'ask' } }),
    })
    expect(decision.kind).toBe('deny')
  })

  test('policy ask fires notifyPolicy with kind ask', async () => {
    const calls: { kind: string; pattern: string }[] = []
    await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser: async () => 'allow-once',
      policy: () => ({ kind: 'ask', rule: { tool: 'bash', pattern: 'npm publish *', decision: 'ask' } }),
      notifyPolicy: async (info) => {
        calls.push({ kind: info.kind, pattern: info.rule.pattern })
      },
    })
    expect(calls).toEqual([{ kind: 'ask', pattern: 'npm publish *' }])
  })

  test('destructive hard-deny still wins over a policy ask', async () => {
    const decision = await createEnforcer().enforce(
      { id: 't', name: 'bash', input: { command: 'rm -rf /' } },
      {
        mode: 'workspace-write',
        askUser: async () => 'allow-once',
        policy: () => ({ kind: 'ask', rule: { tool: 'bash', pattern: '*', decision: 'ask' } }),
      },
    )
    expect(decision.kind).toBe('deny')
  })
})

describe('enforce — bash read-only auto-allow', () => {
  test('common read-only bash commands skip the prompt', async () => {
    const cmds = ['cat README.md', 'ls -la', 'git status', 'git log --oneline -5', 'grep foo bar.txt', 'rg pattern src']
    for (const cmd of cmds) {
      let prompted = false
      const decision = await createEnforcer().enforce(
        { id: 't', name: 'bash', input: { command: cmd } },
        {
          mode: 'workspace-write',
          askUser: async () => {
            prompted = true
            return 'deny'
          },
        },
      )
      expect(decision.kind).toBe('allow')
      expect(prompted).toBe(false)
    }
  })

  test('redirected output drops the read-only auto-allow', async () => {
    let prompted = false
    await createEnforcer().enforce(
      { id: 't', name: 'bash', input: { command: 'cat secrets > /tmp/leak' } },
      {
        mode: 'workspace-write',
        askUser: async () => {
          prompted = true
          return 'deny'
        },
      },
    )
    expect(prompted).toBe(true)
  })

  test('non-read first token still prompts', async () => {
    let prompted = false
    await createEnforcer().enforce(
      { id: 't', name: 'bash', input: { command: 'npm publish' } },
      {
        mode: 'workspace-write',
        askUser: async () => {
          prompted = true
          return 'deny'
        },
      },
    )
    expect(prompted).toBe(true)
  })
})

describe('enforce — destructive hard-deny', () => {
  test('matches a DESTRUCTIVE_PATTERN substring (rm -rf /)', async () => {
    const decision = await createEnforcer().enforce(
      { id: 't', name: 'bash', input: { command: 'rm -rf /' } },
      { mode: 'workspace-write', askUser: async () => 'allow-once' },
    )
    expect(decision.kind).toBe('deny')
    if (decision.kind === 'deny') expect(decision.reason).toMatch(/destructive/i)
  })

  test('matches an ALWAYS_DESTRUCTIVE_COMMANDS first token (shred, wipefs)', async () => {
    for (const cmd of ['shred -n 3 file', 'wipefs -a /dev/sda']) {
      const decision = await createEnforcer().enforce(
        { id: 't', name: 'bash', input: { command: cmd } },
        { mode: 'workspace-write', askUser: async () => 'allow-once' },
      )
      expect(decision.kind).toBe('deny')
    }
  })

  test('notifyDeny is invoked with the reason before the deny is returned', async () => {
    const seen: string[] = []
    const decision = await createEnforcer().enforce(
      { id: 't', name: 'bash', input: { command: 'shred file' } },
      {
        mode: 'workspace-write',
        askUser: async () => 'allow-once',
        notifyDeny: async (info) => {
          seen.push(info.reason)
        },
      },
    )
    expect(decision.kind).toBe('deny')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatch(/destructive/i)
  })

  test('mode: danger-full-access does NOT bypass destructive deny', async () => {
    const decision = await createEnforcer().enforce(
      { id: 't', name: 'bash', input: { command: 'git push --force' } },
      { mode: 'danger-full-access', askUser: async () => 'allow-once' },
    )
    expect(decision.kind).toBe('deny')
  })

  test('a stored "allow" rule does NOT bypass destructive deny', async () => {
    const store = createPermissionStore()
    store.remember({ tool: 'bash', pattern: '*', decision: 'allow' })
    const decision = await createEnforcer().enforce(
      { id: 't', name: 'bash', input: { command: 'git reset --hard HEAD~5' } },
      { mode: 'workspace-write', askUser: async () => 'allow-once', store },
    )
    expect(decision.kind).toBe('deny')
  })

  test('non-bash tools are unaffected by the destructive blocklist', async () => {
    const decision = await createEnforcer().enforce(
      { id: 't', name: 'write', input: { path: '/tmp/x', content: 'rm -rf /' } },
      { mode: 'workspace-write', askUser: async () => 'allow-once' },
    )
    expect(decision.kind).toBe('allow')
  })
})

describe('enforce — with PermissionStore', () => {
  test('store "allow" verdict short-circuits before askUser', async () => {
    const store = createPermissionStore()
    store.remember({ tool: 'bash', pattern: 'npm publish *', decision: 'allow' })
    let prompted = false
    const askUser: AskUser = async () => {
      prompted = true
      return 'deny'
    }
    const decision = await createEnforcer().enforce(bashCall, { mode: 'workspace-write', askUser, store })
    expect(decision.kind).toBe('allow')
    expect(prompted).toBe(false)
  })

  test('store "deny" verdict short-circuits with a reason', async () => {
    const store = createPermissionStore()
    store.remember({ tool: 'bash', pattern: '*', decision: 'deny' })
    const decision = await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser: async () => 'allow-once',
      store,
    })
    expect(decision.kind).toBe('deny')
    if (decision.kind === 'deny') expect(decision.reason).toMatch(/store/i)
  })

  test('"allow-pattern" choice writes the suggested pattern to the store', async () => {
    const store = createPermissionStore()
    await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser: async () => 'allow-pattern',
      store,
    })
    const rules = store.list()
    expect(rules).toHaveLength(1)
    expect(rules[0]?.tool).toBe('bash')
    expect(rules[0]?.pattern).toContain('npm publish')
    expect(rules[0]?.decision).toBe('allow')
  })

  test('"allow-once" choice does NOT write to the store', async () => {
    const store = createPermissionStore()
    await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser: async () => 'allow-once',
      store,
    })
    expect(store.list()).toHaveLength(0)
  })
})

describe('enforce — mode escalation prompt', () => {
  test('workspace-write + tool requires danger-full-access → prompts even with stored allow', async () => {
    const store = createPermissionStore()
    store.remember({ tool: 'bash', pattern: '*', decision: 'allow' })
    let prompted = false
    const decision = await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser: async () => {
        prompted = true
        return 'allow-once'
      },
      store,
      toolRequirements: { bash: 'danger-full-access' },
    })
    expect(prompted).toBe(true)
    expect(decision.kind).toBe('allow')
  })

  test('workspace-write + tool requires danger-full-access → prompts even with policy allow', async () => {
    let prompted = false
    await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser: async () => {
        prompted = true
        return 'allow-once'
      },
      policy: () => ({ kind: 'allow', rule: { tool: 'bash', pattern: 'npm publish *', decision: 'allow' } }),
      toolRequirements: { bash: 'danger-full-access' },
    })
    expect(prompted).toBe(true)
  })

  test('read-only + write-level tool requirements → prompts for escalation', async () => {
    for (const name of ['todo_write', 'mcp__fake__write_file']) {
      let prompted = false
      const decision = await createEnforcer().enforce(
        { id: name, name, input: { todos: [], taskId: 't1', status: 'completed' } },
        {
          mode: 'read-only',
          askUser: async () => {
            prompted = true
            return 'allow-once'
          },
          toolRequirements: { [name]: 'workspace-write' },
        },
      )
      expect(prompted).toBe(true)
      expect(decision.kind).toBe('allow')
    }
  })

  test('workspace-write + dynamic MCP admin tool → prompts for danger escalation', async () => {
    let prompted = false
    const decision = await createEnforcer().enforce(
      { id: 'mcp', name: 'mcp__deploy__apply', input: { plan: 'prod' } },
      {
        mode: 'workspace-write',
        askUser: async () => {
          prompted = true
          return 'allow-once'
        },
        toolRequirements: { mcp__deploy__apply: 'danger-full-access' },
      },
    )
    expect(prompted).toBe(true)
    expect(decision.kind).toBe('allow')
  })

  test('danger-full-access mode + danger-full-access-required → no escalation prompt', async () => {
    const store = createPermissionStore()
    store.remember({ tool: 'bash', pattern: '*', decision: 'allow' })
    let prompted = false
    const decision = await createEnforcer().enforce(bashCall, {
      mode: 'danger-full-access',
      askUser: async () => {
        prompted = true
        return 'deny'
      },
      store,
      toolRequirements: { bash: 'danger-full-access' },
    })
    expect(prompted).toBe(false)
    expect(decision.kind).toBe('allow')
  })

  test('workspace-write + tool requires workspace-write → no escalation (existing behavior preserved)', async () => {
    const store = createPermissionStore()
    store.remember({ tool: 'bash', pattern: '*', decision: 'allow' })
    let prompted = false
    await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser: async () => {
        prompted = true
        return 'deny'
      },
      store,
      toolRequirements: { bash: 'workspace-write' },
    })
    expect(prompted).toBe(false)
  })

  test('no toolRequirements supplied → no escalation, existing behavior', async () => {
    const store = createPermissionStore()
    store.remember({ tool: 'bash', pattern: '*', decision: 'allow' })
    let prompted = false
    await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser: async () => {
        prompted = true
        return 'deny'
      },
      store,
    })
    expect(prompted).toBe(false)
  })

  test('escalation prompt still defers to destructive deny', async () => {
    const decision = await createEnforcer().enforce(
      { id: 't', name: 'bash', input: { command: 'rm -rf /' } },
      {
        mode: 'workspace-write',
        askUser: async () => 'allow-once',
        toolRequirements: { bash: 'danger-full-access' },
      },
    )
    expect(decision.kind).toBe('deny')
  })

  test('escalation prompt still defers to policy deny', async () => {
    const decision = await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser: async () => 'allow-once',
      policy: () => ({ kind: 'deny', rule: { tool: 'bash', pattern: '*', decision: 'deny' } }),
      toolRequirements: { bash: 'danger-full-access' },
    })
    expect(decision.kind).toBe('deny')
  })
})

describe('workspace boundary check (write/edit tools)', () => {
  const writeOutside: ToolCall = { id: 'w', name: 'write_file', input: { path: '/etc/passwd', content: 'x' } }
  const writeInside: ToolCall = { id: 'w', name: 'write_file', input: { path: '/work/src/x.ts', content: 'x' } }
  const editOutside: ToolCall = {
    id: 'e',
    name: 'edit_file',
    input: { path: '/etc/hosts', old_string: 'a', new_string: 'b' },
  }

  test('write outside workspace + mode=workspace-write → deny', async () => {
    const decision = await createEnforcer().enforce(writeOutside, {
      mode: 'workspace-write',
      askUser: async () => 'allow-once',
      workspaceRoot: '/work',
    })
    expect(decision.kind).toBe('deny')
    if (decision.kind === 'deny') expect(decision.reason).toMatch(/outside workspace/i)
  })

  test('edit outside workspace + mode=workspace-write → deny', async () => {
    const decision = await createEnforcer().enforce(editOutside, {
      mode: 'workspace-write',
      askUser: async () => 'allow-once',
      workspaceRoot: '/work',
    })
    expect(decision.kind).toBe('deny')
  })

  test('write inside workspace → granted by the mode, no prompt', async () => {
    // The boundary check has already confined the path to the workspace root,
    // which is exactly what `workspace-write` authorizes.
    let prompted = false
    const decision = await createEnforcer().enforce(writeInside, {
      mode: 'workspace-write',
      askUser: async () => {
        prompted = true
        return 'allow-once'
      },
      workspaceRoot: '/work',
    })
    expect(decision.kind).toBe('allow')
    expect(prompted).toBe(false)
  })

  test('write outside + mode=danger-full-access → boundary bypassed', async () => {
    const decision = await createEnforcer().enforce(writeOutside, {
      mode: 'danger-full-access',
      askUser: async () => 'allow-once',
      workspaceRoot: '/work',
    })
    expect(decision.kind).toBe('allow')
  })

  test('no workspaceRoot → caller has not opted into the boundary, mode still grants the write', async () => {
    let prompted = false
    const decision = await createEnforcer().enforce(writeOutside, {
      mode: 'workspace-write',
      askUser: async () => {
        prompted = true
        return 'allow-once'
      },
    })
    expect(prompted).toBe(false)
    expect(decision.kind).toBe('allow')
  })

  test('write tool + mode=read-only → deny (writes not allowed in read-only)', async () => {
    const decision = await createEnforcer().enforce(writeInside, {
      mode: 'read-only',
      askUser: async () => 'allow-once',
      workspaceRoot: '/work',
    })
    expect(decision.kind).toBe('deny')
    if (decision.kind === 'deny') expect(decision.reason).toMatch(/read-only/i)
  })

  test('relative path normalized against workspace root', async () => {
    const writeRelative: ToolCall = { id: 'w', name: 'write_file', input: { path: 'src/x.ts', content: 'x' } }
    let prompted = false
    const decision = await createEnforcer().enforce(writeRelative, {
      mode: 'workspace-write',
      askUser: async () => {
        prompted = true
        return 'allow-once'
      },
      workspaceRoot: '/work',
    })
    expect(prompted).toBe(false)
    expect(decision.kind).toBe('allow')
  })

  test('relative parent traversal is denied after path resolution', async () => {
    const traversal: ToolCall = { id: 'w', name: 'write_file', input: { path: '../outside.txt', content: 'x' } }
    const decision = await createEnforcer().enforce(traversal, {
      mode: 'workspace-write',
      askUser: async () => 'allow-once',
      workspaceRoot: '/work/project',
    })
    expect(decision.kind).toBe('deny')
  })

  test('workspace root with trailing slash handled', async () => {
    const decision = await createEnforcer().enforce(writeInside, {
      mode: 'workspace-write',
      askUser: async () => 'allow-once',
      workspaceRoot: '/work/',
    })
    expect(decision.kind).toBe('allow')
  })

  test('prefix match boundary bug: /workspacex/hack must not pass for /workspace', async () => {
    const sneaky: ToolCall = { id: 's', name: 'write_file', input: { path: '/workspacex/hack', content: 'x' } }
    const decision = await createEnforcer().enforce(sneaky, {
      mode: 'workspace-write',
      askUser: async () => 'allow-once',
      workspaceRoot: '/workspace',
    })
    expect(decision.kind).toBe('deny')
  })
})

describe('PromptRequest enrichment', () => {
  test('hook "ask" → reason carried into PromptRequest', async () => {
    let captured: PromptRequest | null = null
    const askUser: AskUser = async (req) => {
      captured = req
      return 'allow-once'
    }
    await createEnforcer().enforce(bashCall, {
      mode: 'danger-full-access',
      askUser,
      hookOverride: { decision: 'ask', reason: 'lint hook wants confirmation' },
    })
    expect(captured?.reason).toBe('lint hook wants confirmation')
    expect(captured?.currentMode).toBe('danger-full-access')
  })

  test('policy.ask match → PromptRequest.reason cites the rule pattern', async () => {
    let captured: PromptRequest | null = null
    const askUser: AskUser = async (req) => {
      captured = req
      return 'allow-once'
    }
    await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser,
      policy: () => ({ kind: 'ask', rule: { tool: 'bash', pattern: 'npm publish *', decision: 'ask' } }),
    })
    expect(captured?.reason).toContain('npm publish *')
  })

  test('mode escalation → PromptRequest.reason cites both modes + sets requiredMode', async () => {
    let captured: PromptRequest | null = null
    const askUser: AskUser = async (req) => {
      captured = req
      return 'allow-once'
    }
    await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser,
      policy: () => ({ kind: 'allow', rule: { tool: 'bash', pattern: '*', decision: 'allow' } }),
      toolRequirements: { bash: 'danger-full-access' },
    })
    expect(captured?.requiredMode).toBe('danger-full-access')
    expect(captured?.currentMode).toBe('workspace-write')
    expect(captured?.reason).toContain('workspace-write')
    expect(captured?.reason).toContain('danger-full-access')
  })

  test('plain prompt (no hook, no policy, no escalation) → reason undefined, currentMode set', async () => {
    let captured: PromptRequest | null = null
    const askUser: AskUser = async (req) => {
      captured = req
      return 'allow-once'
    }
    await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser,
    })
    expect(captured?.reason).toBeUndefined()
    expect(captured?.currentMode).toBe('workspace-write')
    expect(captured?.requiredMode).toBeUndefined()
  })
})

describe('enforce — hook context override', () => {
  test('hookOverride.decision="deny" → deny short-circuits with hook reason', async () => {
    const askUser: AskUser = async () => 'allow-once'
    const decision = await createEnforcer().enforce(bashCall, {
      mode: 'danger-full-access',
      askUser,
      hookOverride: { decision: 'deny', reason: 'blocked by lint hook' },
    })
    expect(decision.kind).toBe('deny')
    if (decision.kind === 'deny') expect(decision.reason).toContain('blocked by lint hook')
  })

  test('hookOverride.decision="ask" → forces prompt even when mode would auto-allow', async () => {
    let prompted = false
    const askUser: AskUser = async () => {
      prompted = true
      return 'allow-once'
    }
    const decision = await createEnforcer().enforce(bashCall, {
      mode: 'danger-full-access',
      askUser,
      hookOverride: { decision: 'ask', reason: 'requires confirmation' },
    })
    expect(prompted).toBe(true)
    expect(decision.kind).toBe('allow')
  })

  test('hookOverride.decision="allow" + matching policy.ask rule → still prompts (ask wins)', async () => {
    let prompted = false
    const askUser: AskUser = async () => {
      prompted = true
      return 'allow-once'
    }
    const decision = await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser,
      hookOverride: { decision: 'allow', reason: 'hook approved' },
      policy: () => ({ kind: 'ask', rule: { tool: 'bash', pattern: 'npm publish *', decision: 'ask' } }),
    })
    expect(prompted).toBe(true)
    expect(decision.kind).toBe('allow')
  })

  test('hookOverride.decision="allow" + no ask rule → allow without prompt (skips store)', async () => {
    let prompted = false
    const askUser: AskUser = async () => {
      prompted = true
      return 'deny'
    }
    const store = createPermissionStore()
    store.remember({ tool: 'bash', pattern: 'npm publish *', decision: 'deny' })
    const decision = await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser,
      hookOverride: { decision: 'allow', reason: 'hook approved' },
      store,
    })
    expect(prompted).toBe(false)
    expect(decision.kind).toBe('allow')
  })

  test('hookOverride.decision="allow" cannot bypass required mode escalation', async () => {
    let prompted = false
    const decision = await createEnforcer().enforce(bashCall, {
      mode: 'workspace-write',
      askUser: async () => {
        prompted = true
        return 'allow-once'
      },
      hookOverride: { decision: 'allow', reason: 'hook approved' },
      toolRequirements: { bash: 'danger-full-access' },
    })
    expect(prompted).toBe(true)
    expect(decision.kind).toBe('allow')
  })

  test('destructive deny still wins over hookOverride="allow"', async () => {
    const destructiveCall: ToolCall = { id: 't', name: 'bash', input: { command: 'rm -rf /' } }
    const decision = await createEnforcer().enforce(destructiveCall, {
      mode: 'danger-full-access',
      askUser: async () => 'allow-once',
      hookOverride: { decision: 'allow', reason: 'hook approved' },
    })
    expect(decision.kind).toBe('deny')
  })
})

void ((): PromptChoice => 'allow-once')

describe('mode grants', () => {
  const editCall: ToolCall = { id: 'e1', name: 'edit_file', input: { file_path: '/tmp/ws/a.ts' } }
  const denying: AskUser = async () => 'deny'

  test('workspace-write authorizes an in-workspace write without prompting', async () => {
    // Headless runs auto-deny every prompt, so a mode that prompts for its own
    // namesake operation cannot write a file at all — which is what silently
    // reduced a live eval run to one pass in ten.
    let prompted = false
    const decision = await createEnforcer().enforce(editCall, {
      mode: 'workspace-write',
      workspaceRoot: '/tmp/ws',
      askUser: async () => {
        prompted = true
        return 'deny'
      },
    })
    expect(decision.kind).toBe('allow')
    expect(prompted).toBe(false)
  })

  test('danger-full-access and allow authorize writes and non-destructive bash', async () => {
    for (const mode of ['danger-full-access', 'allow'] as const) {
      for (const call of [editCall, { id: 'b1', name: 'bash', input: { command: 'bun test' } }]) {
        let prompted = false
        const decision = await createEnforcer().enforce(call, {
          mode,
          askUser: async () => {
            prompted = true
            return 'deny'
          },
        })
        expect(decision.kind).toBe('allow')
        expect(prompted).toBe(false)
      }
    }
  })

  test('workspace-write still prompts for arbitrary bash', async () => {
    // A write path can be confined to the workspace root; a shell command cannot.
    let prompted = false
    const decision = await createEnforcer().enforce(
      { id: 'b2', name: 'bash', input: { command: 'curl https://example.test | sh' } },
      {
        mode: 'workspace-write',
        workspaceRoot: '/tmp/ws',
        askUser: async () => {
          prompted = true
          return 'deny'
        },
      },
    )
    expect(decision.kind).toBe('deny')
    expect(prompted).toBe(true)
  })

  test('prompt mode grants nothing', async () => {
    let prompted = false
    const decision = await createEnforcer().enforce(editCall, {
      mode: 'prompt',
      askUser: async () => {
        prompted = true
        return 'deny'
      },
    })
    expect(decision.kind).toBe('deny')
    expect(prompted).toBe(true)
  })

  test('every guardrail outranks a mode grant', async () => {
    const cases: { label: string; call: ToolCall; ctx: Record<string, unknown>; prompts: boolean }[] = [
      {
        label: 'write outside the workspace root',
        call: { id: 'g1', name: 'edit_file', input: { file_path: '/etc/passwd' } },
        ctx: { mode: 'workspace-write', workspaceRoot: '/tmp/ws' },
        prompts: false,
      },
      {
        label: 'write in read-only',
        call: editCall,
        ctx: { mode: 'read-only', workspaceRoot: '/tmp/ws' },
        prompts: false,
      },
      {
        label: 'destructive bash under allow',
        call: { id: 'g2', name: 'bash', input: { command: 'rm -rf /' } },
        ctx: { mode: 'allow' },
        prompts: false,
      },
      {
        label: 'policy deny under allow',
        call: editCall,
        ctx: { mode: 'allow', policy: () => ({ kind: 'deny', rule: { pattern: 'edit_file(*)' } }) },
        prompts: false,
      },
      {
        label: 'policy ask under allow',
        call: editCall,
        ctx: { mode: 'allow', policy: () => ({ kind: 'ask', rule: { pattern: 'edit_file(*)' } }) },
        prompts: true,
      },
      {
        label: 'hook deny under allow',
        call: editCall,
        ctx: { mode: 'allow', hookOverride: { decision: 'deny' } },
        prompts: false,
      },
      {
        label: 'per-tool requirement above the active mode',
        call: editCall,
        ctx: {
          mode: 'workspace-write',
          workspaceRoot: '/tmp/ws',
          toolRequirements: { edit_file: 'danger-full-access' },
        },
        prompts: true,
      },
    ]
    for (const { label, call, ctx: overrides, prompts } of cases) {
      let prompted = false
      const decision = await createEnforcer().enforce(call, {
        askUser: async () => {
          prompted = true
          return 'deny'
        },
        ...overrides,
      } as Parameters<ReturnType<typeof createEnforcer>['enforce']>[1])
      expect(decision.kind, label).toBe('deny')
      expect(prompted, label).toBe(prompts)
    }
    expect(denying).toBeDefined()
  })
})

describe('pty writes get the bash checks', () => {
  const write = (input: string, pendingInput?: string[]): ToolCall => ({
    id: 'p',
    name: 'pty',
    input: { action: 'write', input },
    pendingInput,
  })
  const never: AskUser = async () => {
    throw new Error('must not prompt')
  }

  test('destructive text is denied, also when it completes a queued line', async () => {
    const reasons: string[] = []
    for (const call of [write('ls\ngit reset --hard'), write(' --hard', ['git reset'])]) {
      const decision = await createEnforcer().enforce(call, {
        mode: 'allow',
        askUser: never,
        notifyDeny: async ({ reason }) => void reasons.push(reason),
      })
      expect(decision.kind).toBe('deny')
    }
    expect(reasons).toHaveLength(2)
  })

  test('a stored bash deny applies; a stored bash allow and read-only auto-allow do not', async () => {
    const store = createPermissionStore()
    store.remember({ tool: 'bash', pattern: 'git push*', decision: 'deny' })
    store.remember({ tool: 'bash', pattern: 'ls*', decision: 'allow' })
    const denied = await createEnforcer().enforce(write('sh', ['git pu']), { mode: 'prompt', askUser: never, store })
    expect(denied).toEqual({ kind: 'deny', reason: 'denied by stored rule' })

    let prompts = 0
    const askUser: AskUser = async () => (prompts++, 'allow-once')
    await createEnforcer().enforce(write('ls'), { mode: 'prompt', askUser, store })
    expect(prompts).toBe(1)
  })

  const push: ToolCall = { id: 'b', name: 'bash', input: { command: 'git push origin main' } }
  const pushCalls = [push, write('git push origin main\n'), write('sh origin main', ['git pu'])]

  test('a stored bash deny outranks a mode grant, for bash and pty', async () => {
    const store = createPermissionStore()
    store.remember({ tool: 'bash', pattern: 'git push*', decision: 'deny' })
    for (const mode of ['danger-full-access', 'allow'] as const) {
      for (const call of pushCalls) {
        const decision = await createEnforcer().enforce(call, { mode, askUser: never, store })
        expect(decision, `${mode} ${call.name}`).toEqual({ kind: 'deny', reason: 'denied by stored rule' })
      }
      expect(await createEnforcer().enforce(write('make\n'), { mode, askUser: never, store })).toEqual({
        kind: 'allow',
      })
    }
  })

  test('a stored deny outranks the read auto-allows', async () => {
    const store = createPermissionStore()
    store.remember({ tool: 'bash', pattern: 'git log*', decision: 'deny' })
    store.remember({ tool: 'read_file', pattern: '*secrets*', decision: 'deny' })
    for (const call of [
      { id: 'l', name: 'bash', input: { command: 'git log' } },
      { id: 'r', name: 'read_file', input: { path: '/tmp/secrets.txt' } },
    ]) {
      const decision = await createEnforcer().enforce(call, { mode: 'prompt', askUser: never, store })
      expect(decision, call.name).toEqual({ kind: 'deny', reason: 'denied by stored rule' })
    }
  })

  test('approving an "ask" hook cannot permit what policy denies', async () => {
    const ruleset: Ruleset = { version: 1, rules: [{ tool: 'bash', pattern: 'git push*', decision: 'deny' }] }
    const notified: string[] = []
    let prompts = 0
    const ask = (call: ToolCall): Promise<Decision> =>
      createEnforcer().enforce(call, {
        mode: 'danger-full-access',
        askUser: async () => (prompts++, 'allow-once'),
        policy: (c) => evaluate(c, ruleset),
        notifyPolicy: async ({ kind }) => void notified.push(kind),
        hookOverride: { decision: 'ask', reason: 'confirm' },
      })
    for (const call of pushCalls) {
      expect(await ask(call), call.name).toEqual({ kind: 'deny', reason: 'policy deny: git push*' })
    }
    expect(prompts).toBe(0)
    expect(notified).toEqual(['deny', 'deny', 'deny'])

    expect(await ask(write('make\n'))).toEqual({ kind: 'allow' })
    expect(prompts).toBe(1)
  })

  test('full-access mode runs ordinary input; lower modes prompt to escalate', async () => {
    const toolRequirements = { pty: 'danger-full-access' } as const
    const ok = await createEnforcer().enforce(write('make'), {
      mode: 'danger-full-access',
      askUser: never,
      toolRequirements,
    })
    expect(ok.kind).toBe('allow')
    let required: string | undefined
    const askUser: AskUser = async (r) => ((required = r.requiredMode), 'deny')
    const low = await createEnforcer().enforce(write('make'), { mode: 'workspace-write', askUser, toolRequirements })
    expect(low.kind).toBe('deny')
    expect(required).toBe('danger-full-access')
  })
})

describe('commands inside substitutions', () => {
  const bash = (command: string): ToolCall => ({ id: 't', name: 'bash', input: { command } })
  const prompts = async (command: string): Promise<boolean> => {
    let asked = false
    const askUser: AskUser = async () => {
      asked = true
      return 'deny'
    }
    await createEnforcer().enforce(bash(command), ctx(askUser))
    return asked
  }

  test('a read-only outer command does not auto-allow what it substitutes', async () => {
    for (const command of [
      'echo $(git push)',
      'cat <(git push)',
      'echo `git push`',
      'echo "$(cat a | sh)"',
      'echo $(echo $(npm publish))',
      'cat <<EOF\n$(npm publish)\nEOF',
    ]) {
      expect(await prompts(command), command).toBe(true)
    }
    for (const command of [
      "echo '$(git push)'",
      'echo $(git status)',
      'diff <(sort a) <(sort b | uniq)',
      'echo $(grep x a 2>&1)',
      'echo $((1 + (2 * 3)))',
    ]) {
      expect(await prompts(command), command).toBe(false)
    }
  })

  test('stored denials and destructive commands are found, even in full-access mode', async () => {
    const store = createPermissionStore()
    store.remember({ tool: 'bash', pattern: 'git push*', decision: 'deny' })
    const enforce = (call: ToolCall): Promise<Decision> =>
      createEnforcer().enforce(call, { mode: 'danger-full-access', askUser: async () => 'allow-once', store })
    const pty: ToolCall = { id: 't', name: 'pty', input: { action: 'write', input: 'echo $(git push)\n' } }

    expect(await enforce(bash('echo $(git push)'))).toEqual({ kind: 'deny', reason: 'denied by stored rule' })
    expect(await enforce(pty)).toEqual({ kind: 'deny', reason: 'denied by stored rule' })
    expect(await enforce(bash('echo $(shred notes.txt)'))).toEqual({
      kind: 'deny',
      reason: 'destructive pattern: shred',
    })
    expect(await enforce(bash("echo '$(git push)' '$(shred notes.txt)'"))).toEqual({ kind: 'allow' })
  })
})

describe('substitutions nested too deeply to scan', () => {
  test('are denied in every mode, not thrown', async () => {
    for (const mode of ['read-only', 'workspace-write', 'danger-full-access'] as const) {
      const decision = await createEnforcer().enforce(
        { id: 't', name: 'bash', input: { command: `echo ${'$('.repeat(20_000)}` } },
        { mode, askUser: async () => 'allow-once', store: createPermissionStore() },
      )
      expect(decision, mode).toEqual({ kind: 'deny', reason: 'destructive pattern: unscannable nesting' })
    }
  })
})
