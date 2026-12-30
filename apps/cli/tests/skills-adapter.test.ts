import { describe, expect, test } from 'bun:test'
import type { ParsedSkill } from '@orchentra/cli-core'
import { CommandRegistry } from '../src/commands/registry'
import { getLoadedSkills, registerSkillCommands } from '../src/commands/builtin/skills-adapter'
import type { CommandContext } from '../src/commands/registry'

const fakeSession = {} as CommandContext['session']

function fixtureSkill(overrides: Partial<ParsedSkill> = {}): ParsedSkill {
  return {
    name: 'hello',
    description: 'say hi',
    body: 'Greet the user warmly.',
    source: '/tmp/skills/hello/SKILL.md',
    allowedTools: [],
    argumentNames: [],
    meta: { name: 'hello', description: 'say hi' },
    ...overrides,
  }
}

describe('registerSkillCommands', () => {
  test('keeps shadowed interop skills discoverable without replacing commands or aliases', () => {
    const registry = new CommandRegistry()
    const skills = [
      fixtureSkill({ name: 'doctor', source: '/home/me/.claude/skills/doctor/SKILL.md' }),
      fixtureSkill({ name: 'plugins', source: 'C:\\repo\\.codex\\skills\\plugins\\SKILL.md' }),
      fixtureSkill({ name: 'review', source: '.agents/skills/review/SKILL.md' }),
      fixtureSkill({ name: 'health', source: '/repo/.claude/skills/health/SKILL.md' }),
    ]
    for (const name of ['doctor', 'plugins', 'review']) {
      registry.register({
        spec: { name, aliases: name === 'doctor' ? ['health'] : [], summary: 'built-in' },
        execute: async () => true,
      })
    }
    const before = registry.allSpecs()
    expect(registerSkillCommands(registry, skills, { runTurn: async () => {} })).toEqual([])
    expect(registry.allSpecs()).toEqual(before)
    expect(getLoadedSkills()).toEqual(skills)
  })

  test('reports collisions from native skill directories', () => {
    const registry = new CommandRegistry()
    registry.register({ spec: { name: 'doctor', aliases: [], summary: 'built-in' }, execute: async () => true })
    for (const root of ['.orchentra', '/home/me/.config/orchentra']) {
      const skill = fixtureSkill({ name: 'doctor', source: `${root}/skills/doctor/SKILL.md` })
      expect(registerSkillCommands(registry, [skill], { runTurn: async () => {} })).toEqual([
        '/doctor conflicts with existing command /doctor',
      ])
    }
  })

  test('replaces an interop command on reload without colliding with its previous handler', () => {
    const registry = new CommandRegistry()
    const skill = fixtureSkill({ source: '/repo/.agents/skills/hello/SKILL.md' })
    const deps = { runTurn: async () => {} }
    expect(registerSkillCommands(registry, [skill], deps)).toEqual([])
    expect(registerSkillCommands(registry, [{ ...skill, description: 'updated' }], deps)).toEqual([])
    expect(registry.allSpecs()).toEqual([{ name: 'hello', aliases: [], summary: 'updated' }])
  })

  test('registers each skill as a slash command in the registry', () => {
    const registry = new CommandRegistry()
    registerSkillCommands(
      registry,
      [fixtureSkill({ name: 'hello' }), fixtureSkill({ name: 'deploy', description: 'ship it' })],
      {
        runTurn: async () => {},
      },
    )

    const names = registry
      .allSpecs()
      .map((s) => s.name)
      .sort()
    expect(names).toEqual(['deploy', 'hello'])
  })

  test('handler invokes runTurn with the skill body when executed', async () => {
    const registry = new CommandRegistry()
    let received: string | null = null
    registerSkillCommands(registry, [fixtureSkill()], {
      runTurn: async (text) => {
        received = text
      },
    })

    const resolved = registry.resolve('/hello')
    expect(resolved).not.toBeNull()
    if (resolved === null || resolved instanceof Error) throw new Error('expected handler')

    await resolved.handler.execute([], { cwd: '/', session: fakeSession })

    expect(received).toContain('Greet the user warmly.')
  })

  test('command summary surfaces the skill description', () => {
    const registry = new CommandRegistry()
    registerSkillCommands(registry, [fixtureSkill({ name: 'deploy', description: 'deploy a service' })], {
      runTurn: async () => {},
    })

    const spec = registry.allSpecs().find((s) => s.name === 'deploy')
    expect(spec?.summary).toBe('deploy a service')
  })

  test('substitutes positional and $ARGUMENTS placeholders before dispatch', async () => {
    const registry = new CommandRegistry()
    let received: string | null = null
    registerSkillCommands(
      registry,
      [
        fixtureSkill({
          name: 'deploy',
          description: 'd',
          body: 'Deploy $0 to $1 (raw: $ARGUMENTS)',
        }),
      ],
      {
        runTurn: async (text) => {
          received = text
        },
      },
    )

    const resolved = registry.resolve('/deploy api prod')
    if (resolved === null || resolved instanceof Error) throw new Error('expected handler')
    await resolved.handler.execute(['api', 'prod'], { cwd: '/', session: fakeSession })

    expect(received).toContain('Deploy api to prod (raw: api prod)')
  })

  test('forwards allowed-tools as a permissionOverlay to runTurn', async () => {
    const registry = new CommandRegistry()
    let receivedOverlay: unknown = 'unset'
    registerSkillCommands(
      registry,
      [fixtureSkill({ name: 'deploy', description: 'd', allowedTools: ['Bash(kubectl:*)'] })],
      {
        runTurn: async (_text, opts) => {
          receivedOverlay = opts?.permissionOverlay
        },
      },
    )

    const resolved = registry.resolve('/deploy')
    if (resolved === null || resolved instanceof Error) throw new Error('expected handler')
    await resolved.handler.execute([], { cwd: '/', session: fakeSession })

    expect(receivedOverlay).toEqual({ allow: ['Bash(kubectl:*)'], deny: [], ask: [] })
  })

  test('omits permissionOverlay when allowed-tools is empty', async () => {
    const registry = new CommandRegistry()
    let receivedOpts: unknown = 'unset'
    registerSkillCommands(registry, [fixtureSkill()], {
      runTurn: async (_text, opts) => {
        receivedOpts = opts
      },
    })

    const resolved = registry.resolve('/hello')
    if (resolved === null || resolved instanceof Error) throw new Error('expected handler')
    await resolved.handler.execute([], { cwd: '/', session: fakeSession })

    expect(receivedOpts).toBeUndefined()
  })
})
