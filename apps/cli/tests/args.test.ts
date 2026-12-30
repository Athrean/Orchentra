import { afterEach, beforeEach, test, expect, describe } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs, renderHelp } from '../src/args'
import { DEFAULT_MODEL_ID } from '../src/model-catalog'
import { setDefaultModel } from '../src/session-config'

describe('parseArgs', () => {
  let dir: string
  const prevCwd = process.cwd()
  const saved = new Map<string, string | undefined>()

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orchentra-args-'))
    for (const key of ['HOME', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'ORCHENTRA_MODEL', 'ORCHESTRA_MODEL']) {
      saved.set(key, process.env[key])
      delete process.env[key]
    }
    process.env.HOME = dir
    process.env.XDG_CONFIG_HOME = dir
    process.chdir(dir)
  })

  afterEach(() => {
    process.chdir(prevCwd)
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })

  test('bare invocation returns REPL action', () => {
    const action = parseArgs(['node', 'orchentra'])
    expect(action.kind).toBe('repl')
  })

  test('--version returns version action', () => {
    expect(parseArgs(['node', 'orchentra', '--version']).kind).toBe('version')
    expect(parseArgs(['node', 'orchentra', '-V']).kind).toBe('version')
    expect(parseArgs(['node', 'orchentra', 'version']).kind).toBe('version')
  })

  test('--help returns help action', () => {
    expect(parseArgs(['node', 'orchentra', '--help']).kind).toBe('help')
    expect(parseArgs(['node', 'orchentra', '-h']).kind).toBe('help')
  })

  test('init returns init action', () => {
    expect(parseArgs(['node', 'orchentra', 'init']).kind).toBe('init')
  })

  test('init rejects removed remote-bootstrap arguments', () => {
    expect(() => parseArgs(['node', 'orchentra', 'init', '--server-url', 'http://localhost'])).toThrow(
      'init: unknown argument',
    )
    expect(() => parseArgs(['node', 'orchentra', 'init', '--owner', 'Athrean'])).toThrow('init: unknown argument')
  })

  test('reauth returns reauth action', () => {
    expect(parseArgs(['node', 'orchentra', 'reauth']).kind).toBe('reauth')
  })

  test('-p with prompt returns prompt action', () => {
    const action = parseArgs(['node', 'orchentra', '-p', 'hello world'])
    expect(action.kind).toBe('prompt')
    if (action.kind === 'prompt') {
      expect(action.prompt).toBe('hello world')
    }
  })

  test('positional prompt returns prompt action', () => {
    const action = parseArgs(['node', 'orchentra', 'explain this code'])
    expect(action.kind).toBe('prompt')
    if (action.kind === 'prompt') {
      expect(action.prompt).toBe('explain this code')
    }
  })

  test('--model sets model', () => {
    const action = parseArgs(['node', 'orchentra', '--model', 'chosen', '-p', 'hi'])
    expect(action.kind).toBe('prompt')
    if (action.kind === 'prompt') {
      expect(action.model).toBe('chosen')
    }
  })

  test('saved default model is used when no --model is supplied', () => {
    setDefaultModel('saved')

    const action = parseArgs(['node', 'orchentra', '-p', 'hi'])

    expect(action.kind).toBe('prompt')
    if (action.kind === 'prompt') expect(action.model).toBe('saved')
  })

  test('--model overrides the saved default for that invocation', () => {
    setDefaultModel('saved')

    const action = parseArgs(['node', 'orchentra', '--model', 'chosen', '-p', 'hi'])

    expect(action.kind).toBe('prompt')
    if (action.kind === 'prompt') expect(action.model).toBe('chosen')
  })

  test('model env override beats the saved default', () => {
    setDefaultModel('saved')
    process.env.ORCHENTRA_MODEL = 'from-env'
    const action = parseArgs(['node', 'orchentra', '-p', 'hi'])
    expect(action.kind).toBe('prompt')
    if (action.kind === 'prompt') expect(action.model).toBe('from-env')
  })

  test('model order: flag, ORCHENTRA_MODEL, project settings, user settings, saved default, catalog default', () => {
    const model = (...flags: string[]): string => {
      const action = parseArgs(['node', 'orchentra', '-p', 'hi', ...flags])
      return action.kind === 'prompt' ? action.model : ''
    }
    const writeModel = (folder: string, value: string): void => {
      mkdirSync(join(dir, folder), { recursive: true })
      writeFileSync(join(dir, folder, 'settings.json'), JSON.stringify({ model: value }))
    }
    expect(model()).toBe(DEFAULT_MODEL_ID)
    setDefaultModel('saved')
    expect(model()).toBe('saved')
    writeModel('orchentra', 'user')
    expect(model()).toBe('user')
    writeModel('.orchentra', 'project')
    expect(model()).toBe('project')
    process.env.ORCHENTRA_MODEL = 'env'
    expect(model()).toBe('env')
    expect(model('--model', 'flag')).toBe('flag')
    // Set but empty, as in `ORCHENTRA_MODEL= orchentra`, counts as unset.
    process.env.ORCHENTRA_MODEL = ''
    expect(model()).toBe('project')
    // The old spelling keeps its place right behind the new one.
    process.env.ORCHESTRA_MODEL = 'legacy'
    expect(model()).toBe('legacy')
  })

  test('--permission-mode sets mode', () => {
    const action = parseArgs(['node', 'orchentra', '--permission-mode', 'read-only', '-p', 'hi'])
    expect(action.kind).toBe('prompt')
    if (action.kind === 'prompt') {
      expect(action.permissionMode).toBe('read-only')
    }
  })

  test('--permission-mode full-access is short for danger-full-access', () => {
    const action = parseArgs(['node', 'orchentra', '--permission-mode', 'full-access', '-p', 'hi'])
    expect(action).toMatchObject({ kind: 'prompt', permissionMode: 'danger-full-access' })
  })

  test('--dangerously-skip-permissions sets allow mode', () => {
    const action = parseArgs(['node', 'orchentra', '--dangerously-skip-permissions', '-p', 'hi'])
    expect(action.kind).toBe('prompt')
    if (action.kind === 'prompt') {
      expect(action.permissionMode).toBe('allow')
    }
  })

  test.each(['low', 'medium', 'high', 'xhigh', 'max'])('--effort accepts %s in both modes', (effort) => {
    for (const flags of [['--effort', effort], [`--effort=${effort}`]]) {
      expect(parseArgs(['node', 'orchentra', ...flags])).toMatchObject({ kind: 'repl', effort })
      expect(parseArgs(['node', 'orchentra', '-p', 'task', ...flags])).toMatchObject({ kind: 'prompt', effort })
    }
  })

  test('--effort rejects missing, empty and invalid tiers', () => {
    for (const flags of [['--effort'], ['--effort='], ['--effort', 'unknown'], ['--effort=invalid']]) {
      expect(() => parseArgs(['node', 'orchentra', ...flags])).toThrow(
        /--effort: expected low, medium, high, xhigh, max/,
      )
    }
  })

  test('effort is documented but only overrides settings when supplied', () => {
    expect(renderHelp()).toContain('--effort <tier>')
    expect(parseArgs(['node', 'orchentra'])).not.toHaveProperty('effort')
    expect(parseArgs(['node', 'orchentra', '-p', 'task'])).not.toHaveProperty('effort')
  })

  test('--execution-profile selects RLM explicitly and rejects unknown profiles', () => {
    expect(parseArgs(['node', 'orchentra', '--execution-profile', 'rlm'])).toMatchObject({
      kind: 'repl',
      executionProfile: 'rlm',
    })
    expect(parseArgs(['node', 'orchentra', '-p', 'task', '--execution-profile=direct'])).toMatchObject({
      kind: 'prompt',
      executionProfile: 'direct',
    })
    expect(() => parseArgs(['node', 'orchentra', '--execution-profile', 'unknown'])).toThrow(/expected direct or rlm/)
  })

  test('--resume returns resume action', () => {
    const action = parseArgs(['node', 'orchentra', '--resume', '/path/to/session.jsonl'])
    expect(action.kind).toBe('resume')
    if (action.kind === 'resume') {
      expect(action.sessionPath).toBe('/path/to/session.jsonl')
    }
  })

  test('unknown flag throws error', () => {
    expect(() => parseArgs(['node', 'orchentra', '--unknown-flag'])).toThrow('unknown flag')
  })

  test('invalid permission mode throws error', () => {
    expect(() => parseArgs(['node', 'orchentra', '--permission-mode', 'invalid', '-p', 'hi'])).toThrow(
      'invalid permission mode',
    )
  })
})
