import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  credentialsPath,
  loadCredentials,
  getCredential,
  saveCredential,
  clearCredential,
  listCredentialProviders,
  resolveApiKey,
} from '../src/credential-store'

let home: string
let previousConfigHome: string | undefined

beforeEach(() => {
  previousConfigHome = process.env.XDG_CONFIG_HOME
  delete process.env.XDG_CONFIG_HOME
  home = mkdtempSync(join(tmpdir(), 'orchentra-cred-'))
})

afterEach(() => {
  if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = previousConfigHome
  rmSync(home, { recursive: true, force: true })
})

describe('credentialsPath', () => {
  test('resolves under ~/.config/orchentra', () => {
    expect(credentialsPath(home)).toBe(join(home, '.config', 'orchentra', 'credentials.json'))
  })
})

describe('save + load roundtrip', () => {
  test('empty store loads as empty providers map', () => {
    const file = loadCredentials(home)
    expect(file.version).toBe(1)
    expect(file.providers).toEqual({})
  })

  test('saveCredential persists and getCredential returns it', () => {
    saveCredential('anthropic', { apiKey: 'sk-test' }, home)
    expect(getCredential('anthropic', home)).toEqual({ apiKey: 'sk-test' })
  })

  test('saving through a symlinked credentials file updates its target', () => {
    const real = join(home, 'real.json')
    writeFileSync(real, '{}')
    const link = credentialsPath(home)
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(real, link)
    saveCredential('openai', { accessToken: 'rotated' }, home)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(JSON.parse(readFileSync(real, 'utf8')).providers.openai).toEqual({ accessToken: 'rotated' })
  })

  test('saveCredential preserves other providers', () => {
    saveCredential('anthropic', { apiKey: 'sk-a' }, home)
    saveCredential('gemini', { accessToken: 'ya29-test', expiresAt: 1234 }, home)
    expect(getCredential('anthropic', home)?.apiKey).toBe('sk-a')
    expect(getCredential('gemini', home)?.accessToken).toBe('ya29-test')
  })

  test('saveCredential overwrites same provider', () => {
    saveCredential('anthropic', { apiKey: 'old' }, home)
    saveCredential('anthropic', { apiKey: 'new' }, home)
    expect(getCredential('anthropic', home)?.apiKey).toBe('new')
  })

  test('file is written with 0600 permissions on POSIX', () => {
    if (process.platform === 'win32') return
    saveCredential('openai', { apiKey: 'sk-secret' }, home)
    const mode = statSync(credentialsPath(home)).mode & 0o777
    expect(mode).toBe(0o600)
  })

  test('file contents are valid JSON', () => {
    saveCredential('github', { accessToken: 'gho_abc' }, home)
    const text = readFileSync(credentialsPath(home), 'utf8')
    expect(() => JSON.parse(text)).not.toThrow()
    expect(JSON.parse(text).providers.github.accessToken).toBe('gho_abc')
  })
})

describe('clearCredential', () => {
  test('returns false when provider absent', () => {
    expect(clearCredential('anthropic', home)).toBe(false)
  })

  test('returns true and removes when present', () => {
    saveCredential('anthropic', { apiKey: 'sk-x' }, home)
    expect(clearCredential('anthropic', home)).toBe(true)
    expect(getCredential('anthropic', home)).toBeNull()
  })

  test('does not remove other providers', () => {
    saveCredential('anthropic', { apiKey: 'a' }, home)
    saveCredential('gemini', { apiKey: 'g' }, home)
    clearCredential('anthropic', home)
    expect(getCredential('gemini', home)?.apiKey).toBe('g')
  })
})

describe('listCredentialProviders', () => {
  test('returns empty when no credentials stored', () => {
    expect(listCredentialProviders(home)).toEqual([])
  })

  test('lists all providers with stored creds', () => {
    saveCredential('anthropic', { apiKey: 'a' }, home)
    saveCredential('gemini', { accessToken: 'g' }, home)
    const list = listCredentialProviders(home)
    expect(list.sort()).toEqual(['anthropic', 'gemini'])
  })
})

describe('resolveApiKey', () => {
  const original = { ...process.env }
  afterEach(() => {
    for (const k of ['ANTHROPIC_API_KEY', 'TEST_KEY']) delete process.env[k]
    Object.assign(process.env, original)
  })

  test('env var takes precedence over stored', () => {
    saveCredential('anthropic', { apiKey: 'stored' }, home)
    process.env['ANTHROPIC_API_KEY'] = 'from-env'
    const r = resolveApiKey('anthropic', ['ANTHROPIC_API_KEY'], home)
    expect(r).toEqual({ apiKey: 'from-env', source: 'env', envVar: 'ANTHROPIC_API_KEY' })
  })

  test('falls through empty env to file', () => {
    saveCredential('anthropic', { apiKey: 'stored' }, home)
    process.env['ANTHROPIC_API_KEY'] = '   '
    const r = resolveApiKey('anthropic', ['ANTHROPIC_API_KEY'], home)
    expect(r).toEqual({ apiKey: 'stored', source: 'file' })
  })

  test('expired, revoked and malformed credentials fail closed unless overridden', () => {
    for (const credential of [
      { apiKey: 'old', expiresAt: Date.now() - 1 },
      { apiKey: 'old', revoked: true },
      { apiKey: '   ' },
    ]) {
      saveCredential('openai', credential, home)
      expect(resolveApiKey('openai', [], home)).toBeNull()
    }
    writeFileSync(credentialsPath(home), '{broken')
    expect(resolveApiKey('openai', [], home)).toBeNull()
    process.env['ANTHROPIC_API_KEY'] = 'override'
    expect(resolveApiKey('openai', ['ANTHROPIC_API_KEY'], home)?.apiKey).toBe('override')
  })

  test('returns null when env and file miss', () => {
    delete process.env['ANTHROPIC_API_KEY']
    expect(resolveApiKey('anthropic', ['ANTHROPIC_API_KEY'], home)).toBeNull()
  })
})

describe('sync Keychain fallback', () => {
  const originalConfigHome = process.env['XDG_CONFIG_HOME']

  afterEach(() => {
    if (originalConfigHome === undefined) delete process.env['XDG_CONFIG_HOME']
    else process.env['XDG_CONFIG_HOME'] = originalConfigHome
  })

  // `/login` writes through keytar, so getCredential falls back to reading the
  // login Keychain — but only for the real credential root. Without this guard
  // a test run would read (and be steered by) the developer's own Keychain.
  test('a redirected credential root never reaches the Keychain', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchentra-cred-guard-'))
    process.env['XDG_CONFIG_HOME'] = dir
    try {
      expect(getCredential('zen')).toBeNull()
      expect(getCredential('anthropic')).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
