import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getActiveRepo,
  setActiveRepo,
  clearActiveRepo,
  getActiveTerseMode,
  setActiveTerseMode,
  getDefaultModel,
  setDefaultModel,
  getStatuslineConfig,
  setStatuslineConfig,
  isWorkspaceTrusted,
  trustWorkspace,
  sessionConfigPath,
} from '../src/session-config'

let tempDir: string
let savedEnv: string | undefined

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'orchentra-session-config-'))
  savedEnv = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = tempDir
})

afterEach(() => {
  if (savedEnv === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = savedEnv
  rmSync(tempDir, { recursive: true, force: true })
})

describe('session-config: activeRepo', () => {
  test('returns null when no session file exists', () => {
    expect(getActiveRepo()).toBeNull()
  })

  test('returns null when file exists but field is absent', () => {
    mkdirSync(join(tempDir, 'orchentra'), { recursive: true })
    writeFileSync(sessionConfigPath(), JSON.stringify({ version: 1 }))
    expect(getActiveRepo()).toBeNull()
  })

  test('round-trips a value through set + get', () => {
    setActiveRepo('acme/api')
    expect(getActiveRepo()).toBe('acme/api')
  })

  test('persists across reads via the file on disk', () => {
    setActiveRepo('acme/web')
    const raw = readFileSync(sessionConfigPath(), 'utf8')
    const parsed = JSON.parse(raw) as { activeRepo?: string }
    expect(parsed.activeRepo).toBe('acme/web')
  })

  test('overwrites prior value', () => {
    setActiveRepo('first/one')
    setActiveRepo('second/two')
    expect(getActiveRepo()).toBe('second/two')
  })

  test('clearActiveRepo wipes the field but keeps the file readable', () => {
    setActiveRepo('acme/api')
    clearActiveRepo()
    expect(getActiveRepo()).toBeNull()
    expect(existsSync(sessionConfigPath())).toBe(true)
  })

  test('writes the session file with 0600 mode', () => {
    setActiveRepo('acme/api')
    const mode = statSync(sessionConfigPath()).mode & 0o777
    expect(mode).toBe(0o600)
  })

  test('survives a corrupted on-disk JSON payload by treating it as empty', () => {
    mkdirSync(join(tempDir, 'orchentra'), { recursive: true })
    writeFileSync(sessionConfigPath(), 'not json {')
    expect(getActiveRepo()).toBeNull()
    setActiveRepo('acme/api')
    expect(getActiveRepo()).toBe('acme/api')
  })

  test('round-trips active terse mode and preserves other session keys', () => {
    setActiveRepo('acme/api')
    setActiveTerseMode('full')

    expect(getActiveRepo()).toBe('acme/api')
    expect(getActiveTerseMode()).toBe('full')

    const raw = JSON.parse(readFileSync(sessionConfigPath(), 'utf8')) as {
      activeRepo?: string
      activeTerseMode?: string
    }
    expect(raw.activeRepo).toBe('acme/api')
    expect(raw.activeTerseMode).toBe('full')
  })

  test('a workspace is untrusted until it is explicitly trusted', () => {
    expect(isWorkspaceTrusted(tempDir)).toBe(false)
    trustWorkspace(tempDir)
    expect(isWorkspaceTrusted(tempDir)).toBe(true)
  })

  test('trust is scoped per workspace and does not leak to siblings', () => {
    const other = mkdtempSync(join(tmpdir(), 'orchentra-other-ws-'))
    try {
      trustWorkspace(tempDir)
      expect(isWorkspaceTrusted(tempDir)).toBe(true)
      expect(isWorkspaceTrusted(other)).toBe(false)
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  test('trusting is idempotent and preserves other session keys', () => {
    setActiveRepo('acme/api')
    trustWorkspace(tempDir)
    trustWorkspace(tempDir)
    expect(getActiveRepo()).toBe('acme/api')
    const raw = JSON.parse(readFileSync(sessionConfigPath(), 'utf8')) as { trustedWorkspaces?: string[] }
    expect(raw.trustedWorkspaces).toHaveLength(1)
  })

  test('round-trips default model and preserves existing session keys', () => {
    setActiveRepo('acme/api')
    setActiveTerseMode('lite')
    setDefaultModel('gpt-5')

    expect(getDefaultModel()).toBe('gpt-5')
    expect(getActiveRepo()).toBe('acme/api')
    expect(getActiveTerseMode()).toBe('lite')

    const raw = JSON.parse(readFileSync(sessionConfigPath(), 'utf8')) as {
      activeRepo?: string
      activeTerseMode?: string
      defaultModel?: string
    }
    expect(raw.defaultModel).toBe('gpt-5')
    expect(raw.activeRepo).toBe('acme/api')
    expect(raw.activeTerseMode).toBe('lite')
  })

  test('round-trips statusline config and drops unsupported fields', () => {
    setActiveRepo('acme/api')
    setStatuslineConfig({
      useThemeColors: false,
      fields: ['model', 'weekly-limit', 'pull-request-number', 'context-used', 'model'],
    })

    expect(getStatuslineConfig()).toEqual({
      useThemeColors: false,
      fields: ['model', 'weekly-limit', 'context-used'],
    })
    expect(getActiveRepo()).toBe('acme/api')
  })
})
