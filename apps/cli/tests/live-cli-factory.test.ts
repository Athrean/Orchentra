import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from '../src/args'
import { buildToolRegistry, createCliContext } from '../src/live-cli-factory'

describe('buildToolRegistry execution profiles', () => {
  test('direct stays unchanged; RLM advertises context and isolated execution tools', () => {
    const direct = buildToolRegistry({}, {}, 'direct').list()
    const rlm = buildToolRegistry({}, {}, 'rlm').list()

    expect(direct.some((tool) => tool.name.startsWith('context_'))).toBe(false)
    expect(rlm.filter((tool) => tool.name.startsWith('context_')).map((tool) => tool.name)).toEqual([
      'context_list',
      'context_read',
      'context_search',
      'context_store',
    ])
    expect(direct.some((tool) => tool.name === 'rlm_execute')).toBe(false)
    expect(rlm.some((tool) => tool.name === 'rlm_execute')).toBe(true)
  })

  test('minimal leaves out the agent tool and everything outside the core set', () => {
    expect(
      buildToolRegistry({}, {}, 'minimal')
        .list()
        .map((tool) => tool.name),
    ).toEqual(['bash', 'edit_file', 'glob_search', 'grep_search', 'pty', 'read_file', 'write_file'])
  })
})

describe('permission mode precedence', () => {
  const ENV = ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME'] as const
  let saved: Partial<Record<(typeof ENV)[number], string>>
  let home: string
  let cwd: string

  beforeEach(() => {
    saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]))
    home = mkdtempSync(join(tmpdir(), 'orchentra-mode-'))
    cwd = join(home, 'project')
    for (const key of ENV) process.env[key] = join(home, key)
  })

  afterEach(() => {
    for (const key of ENV) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(home, { recursive: true, force: true })
  })

  function writeSettings(dir: string, permissionMode: string): void {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ permissionMode }))
  }

  /** The mode a session really runs in, from command line to `LiveCli`. */
  async function modeFor(flags: string[], project?: string, user?: string): Promise<string> {
    mkdirSync(cwd, { recursive: true })
    if (project) writeSettings(join(cwd, '.orchentra'), project)
    if (user) writeSettings(join(process.env.XDG_CONFIG_HOME!, 'orchentra'), user)
    const action = parseArgs(['node', 'orchentra', '--model', 'ollama/llama3', ...flags])
    if (action.kind !== 'repl' && action.kind !== 'prompt') throw new Error(`unexpected action: ${action.kind}`)
    const context = await createCliContext({ ...action, cwd })
    try {
      expect(context.cli.getPermissionMode()).toBe(context.resolvedPermissionMode)
      return context.resolvedPermissionMode
    } finally {
      await context.close()
    }
  }

  for (const mode of ['danger-full-access', 'read-only']) {
    test(`--permission-mode ${mode} beats project settings`, async () => {
      expect(await modeFor(['--permission-mode', mode, '-p', 'hi'], 'workspace-write')).toBe(mode)
    })
  }

  test('an explicit flag that equals the default still beats project settings', async () => {
    expect(await modeFor(['--permission-mode', 'workspace-write'], 'danger-full-access')).toBe('workspace-write')
  })

  test('--dangerously-skip-permissions beats project settings', async () => {
    expect(await modeFor(['--dangerously-skip-permissions', '-p', 'hi'], 'workspace-write')).toBe('allow')
  })

  test('without the flag: project settings, then user settings, then workspace-write', async () => {
    // An unusable value counts as unset, and hides any legacy settings in the real home directory.
    expect(await modeFor(['-p', 'hi'], undefined, 'not-a-mode')).toBe('workspace-write')
    expect(await modeFor([], undefined, 'danger-full-access')).toBe('danger-full-access')
    expect(await modeFor([], 'read-only', 'danger-full-access')).toBe('read-only')
  })
})

test('direct requests append discovered tools without changing permissions or cached schemas', async () => {
  const registry = buildToolRegistry({}, {}, 'direct')
  const all = registry.list()
  const before = registry.listForProvider()
  const requirements = registry.requirements()
  expect(before.some((t) => t.name === 'browser_navigate')).toBe(false)
  expect(before.some((t) => t.name === 'tool_search')).toBe(true)
  expect(JSON.stringify(before).length).toBeLessThan(JSON.stringify(all).length * 0.8)
  const ctx = { sessionId: 'search', cwd: process.cwd() }
  const search = (query: string): ReturnType<typeof registry.execute> => registry.execute('tool_search', { query }, ctx)
  await search('browser')
  const second = registry.listForProvider()
  expect(second.slice(0, before.length)).toEqual(before)
  expect(second.some((t) => t.name === 'browser_navigate')).toBe(true)
  await search('git_diff')
  await search('git_diff')
  expect(registry.listForProvider().map((t) => t.name)).toEqual([...second.map((t) => t.name), 'git_diff'])
  for (const { name } of all) await search(name)
  expect(
    registry
      .listForProvider()
      .map((t) => t.name)
      .sort(),
  ).toEqual(all.map((t) => t.name).sort())
  expect(registry.requirements()).toEqual(requirements)
  expect(buildToolRegistry({}, {}, 'rlm').has('tool_search')).toBe(false)
})
