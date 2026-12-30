import { describe, expect, test } from 'bun:test'
import {
  agentSystemPrompt,
  buildSystemPrompt,
  executionProfilePrompt,
  resolveExecutionProfile,
  type ModelProfile,
  type ToolDefinition,
} from '@orchentra/cli-core'
import { BUILTIN_TOOLS, DefaultToolRegistry } from '../src/tool-registry'
import { applyModelProfile, MINIMAL_TOOLS } from '../src/profile-tools'

const generic: ModelProfile = { family: 'x', match: [/^x-/], provider: 'openai', divergences: [] }
const diffDialect: ModelProfile = { ...generic, editDialect: 'unified-diff' }

const wire = (registry: DefaultToolRegistry): string => JSON.stringify(registry.list())
const names = (registry: DefaultToolRegistry): string[] => registry.list().map((t) => t.name)

describe('minimal tool profile', () => {
  test('is selectable without a separate profile prompt', () => {
    expect(resolveExecutionProfile({ env: { ORCHENTRA_EXECUTION_PROFILE: 'minimal' } })).toBe('minimal')
    expect(executionProfilePrompt('minimal')).toBe('')
  })

  test('exposes only the core coding and terminal tools', () => {
    const registry = new DefaultToolRegistry(MINIMAL_TOOLS)
    expect(names(registry)).toEqual([
      'bash',
      'edit_file',
      'glob_search',
      'grep_search',
      'pty',
      'read_file',
      'write_file',
    ])

    applyModelProfile(registry, diffDialect)
    expect(names(registry)).toEqual([
      'apply_patch',
      'bash',
      'glob_search',
      'grep_search',
      'pty',
      'read_file',
      'write_file',
    ])
  })

  test('serializes to under a quarter of the default tool schema', () => {
    const lean = wire(new DefaultToolRegistry(MINIMAL_TOOLS)).length
    const full = wire(new DefaultToolRegistry()).length
    expect(lean).toBeLessThan(full / 4)
  })
})

describe('minimal tool schemas', () => {
  interface Schema {
    properties: Record<string, unknown>
    required: string[]
  }
  const tool = (tools: ToolDefinition[], name: string): ToolDefinition => tools.find((t) => t.name === name)!
  const schema = (tools: ToolDefinition[], name: string): Schema => tool(tools, name).inputSchema as unknown as Schema

  test('trim bash and pty without changing what they run or the default profile', () => {
    for (const name of ['bash', 'pty']) {
      const [lean, full] = [tool(MINIMAL_TOOLS, name), tool(BUILTIN_TOOLS, name)]
      expect(lean.execute).toBe(full.execute)
      expect(lean.level).toBe(full.level)
      expect(schema(MINIMAL_TOOLS, name).required).toEqual(schema(BUILTIN_TOOLS, name).required)
    }
    expect(Object.keys(schema(MINIMAL_TOOLS, 'pty').properties)).toEqual(
      Object.keys(schema(BUILTIN_TOOLS, 'pty').properties),
    )
    expect(schema(BUILTIN_TOOLS, 'bash').properties).toHaveProperty('description')
    expect(schema(MINIMAL_TOOLS, 'bash').properties).not.toHaveProperty('description')
  })

  test('pty says in both profiles that write opens the session', () => {
    for (const tools of [MINIMAL_TOOLS, BUILTIN_TOOLS]) {
      expect(tool(tools, 'pty').description).toContain('write opens it if needed')
    }
  })

  test('bash states the timeout unit', () => {
    expect(JSON.stringify(schema(MINIMAL_TOOLS, 'bash').properties.timeout)).toContain('Seconds')
  })
})

describe('byte-stable prefix', () => {
  test('tool order does not depend on registration order', () => {
    expect(wire(new DefaultToolRegistry([...BUILTIN_TOOLS].reverse()))).toBe(wire(new DefaultToolRegistry()))
  })

  test('tools loaded mid-session append without shifting earlier schemas', () => {
    const registry = new DefaultToolRegistry()
    const load = (name: string): void => registry.register({ ...BUILTIN_TOOLS[0]!, name })
    for (const name of ['mcp__demo__zulu', 'mcp__demo__alpha']) {
      const before = wire(registry)
      load(name)
      expect(JSON.stringify(registry.list().slice(0, -1))).toBe(before)
    }
    expect(names(registry).slice(-2)).toEqual(['mcp__demo__zulu', 'mcp__demo__alpha'])
  })

  test('tool bytes survive a mid-session dialect switch and back', () => {
    const registry = new DefaultToolRegistry(MINIMAL_TOOLS)
    const before = wire(registry)
    applyModelProfile(registry, diffDialect)
    applyModelProfile(registry, generic)
    expect(wire(registry)).toBe(before)
  })

  test('static system prompt is identical across turns with different run state', () => {
    const turn = (state: string): string =>
      buildSystemPrompt({
        staticParts: [agentSystemPrompt('minimal')],
        trustedDynamicParts: [state],
      }).static
    expect(turn('CURRENT SESSION GOAL: a')).toBe(turn('CURRENT SESSION GOAL: b'))
  })

  test('minimal prompt never points at tools the profile does not have', () => {
    expect(agentSystemPrompt('minimal')).not.toMatch(/github_|web_fetch/)
    expect(agentSystemPrompt('direct')).toContain('github_list_issues')
  })
})
