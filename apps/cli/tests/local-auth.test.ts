import { afterEach, beforeEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { credentialsPath, type KeychainShim, saveCredential } from '@orchentra/cli-api'
import { makeDefaultFirstRunDeps } from '../src/auth/first-run-flow'
import { hasAnyLlmCredential, hasLocalEndpoint, LLM_PROVIDER_ENV_VARS } from '../src/auth/credential-check'

const original = new Map<string, string | undefined>()
let home: string
let reads: number
const offline: KeychainShim = {
  async getPassword() {
    reads++
    throw new Error('locked')
  },
  async setPassword() {
    throw new Error('read-only')
  },
  async deletePassword() {
    return false
  },
  async findCredentials() {
    return []
  },
}

beforeEach(() => {
  reads = 0
  home = mkdtempSync(join(tmpdir(), 'local-auth-'))
  for (const name of [
    'CODEX_HOME',
    'XDG_CONFIG_HOME',
    'OPENAI_BASE_URL',
    'OLLAMA_BASE_URL',
    ...Object.values(LLM_PROVIDER_ENV_VARS).flat(),
  ]) {
    original.set(name, process.env[name])
    delete process.env[name]
  }
  process.env.XDG_CONFIG_HOME = home
  process.env.CODEX_HOME = home
})

afterEach(() => {
  for (const [name, value] of original) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  rmSync(home, { recursive: true, force: true })
})

test.each([
  ['OPENAI_BASE_URL', 'http://127.0.0.1:11434/v1', 'gpt-5'],
  ['OLLAMA_BASE_URL', 'http://localhost:11434', 'ollama/test'],
  ['OPENAI_BASE_URL', 'http://[::1]:8080/v1', 'gpt-5'],
])('fresh home enters with %s and no Keychain reads', async (name, value, model) => {
  process.env[name] = value
  expect(hasLocalEndpoint(model)).toBe(true)
  expect(await hasAnyLlmCredential(home, offline, model)).toBe(true)
  expect(reads).toBe(0)
})

test('remote lookalikes and malformed URLs do not bypass setup offline', async () => {
  for (const url of ['http://localhost.example.org', 'https://127.0.0.1@remote.example', 'not a URL']) {
    process.env['OPENAI_BASE_URL'] = url
    expect(await hasAnyLlmCredential(home, offline)).toBe(false)
  }
})

test('late provider environment and file hits both precede Keychain', async () => {
  process.env['ZEN_API_KEY'] = 'override'
  expect(await hasAnyLlmCredential(home, offline)).toBe(true)
  delete process.env['ZEN_API_KEY']
  saveCredential('zen', { apiKey: 'stored' }, home)
  expect(await hasAnyLlmCredential(home, offline)).toBe(true)
  expect(reads).toBe(0)
})

test('rejects expired, revoked and corrupt entries but accepts a current token', async () => {
  saveCredential('openai', { accessToken: 'expired', expiresAt: Date.now() - 1 }, home)
  saveCredential('anthropic', { apiKey: 'old', revoked: true }, home)
  const shim = { ...offline, getPassword: async () => '{bad' }
  expect(await hasAnyLlmCredential(home, shim)).toBe(false)
  saveCredential('openai', { accessToken: 'current', expiresAt: Date.now() + 60000 }, home)
  expect(await hasAnyLlmCredential(home, shim)).toBe(true)
})

test('a loopback URL never bypasses a different remote route', async () => {
  const local = 'http://localhost:11434/v1'
  const remote = 'https://remote.example/v1'
  Object.assign(process.env, { OPENAI_BASE_URL: local, OLLAMA_BASE_URL: remote })
  expect(await hasAnyLlmCredential(home, offline, 'ollama/test')).toBe(false)
  Object.assign(process.env, { OPENAI_BASE_URL: remote, OLLAMA_BASE_URL: local })
  expect(await hasAnyLlmCredential(home, offline, 'gpt-5')).toBe(false)
})

test('first run and preflight recognize refreshable OAuth but not revoked or blank refresh tokens', async () => {
  for (const [refreshToken, revoked, expected] of [
    ['refresh', false, true],
    ['refresh', true, false],
    ['  ', false, false],
  ] as const) {
    saveCredential('gemini', { accessToken: 'expired', expiresAt: 1, refreshToken, revoked }, home)
    expect(await hasAnyLlmCredential(home, offline)).toBe(expected)
    expect(makeDefaultFirstRunDeps(home, null).configured?.('gemini')).toBe(expected)
  }
})

test('only a missing file allows fallback to a valid Keychain credential', async () => {
  const shim = {
    ...offline,
    getPassword: async () => {
      reads++
      return JSON.stringify({ apiKey: 'old' })
    },
  }
  expect(await hasAnyLlmCredential(home, shim)).toBe(true)
  expect(reads).toBe(1)
  saveCredential('zen', { apiKey: 'stored' }, home)
  for (const corrupt of ['{broken', '', '{"version":1,"providers":[]}']) {
    writeFileSync(credentialsPath(home), corrupt)
    expect(await hasAnyLlmCredential(home, shim)).toBe(false)
    expect(reads).toBe(1)
  }
})

// Isolate Bun module mocks so they cannot affect other auth tests.
test.each([
  ['gpt-5', 1],
  ['gpt-oss-local', 0],
])('runRepl reaches the TUI after Skip or local alias: %s', (model, picks) => {
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      `
    import { mock } from 'bun:test'
    let picks = 0
    let launched = false
    mock.module('keytar', () => ({ getPassword: async () => null }))
    mock.module('./src/ui/select', () => ({ promptSelect: async () => {
      picks++
      return { type: 'selected', value: 'skip' }
    } }))
    mock.module('./src/live-cli-factory', () => ({ createCliContext: async () => ({
      cli: { consumeStartupNotices: () => [], getEffort: () => undefined },
      extensionSkills: { skills: [], errors: [] }, close: async () => {}
    }) }))
    mock.module('./src/tui', () => ({ runTui: async () => { launched = true } }))
    const { runRepl } = await import('./src/repl')
    const code = await runRepl({ cwd: process.env.HOME, model: ${JSON.stringify(model)} })
    console.log(JSON.stringify({ code, picks, launched }))
  `,
    ],
    { cwd: join(import.meta.dir, '..'), env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 4000 },
  )
  expect(result.stderr).not.toContain('needs at least one LLM provider')
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain(JSON.stringify({ code: 0, picks, launched: true }))
})
