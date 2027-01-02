import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveCredential, type KeychainShim, KEYCHAIN_SERVICE } from '@orchentra/cli-api'
import { hasAnyLlmCredential, listLlmProvidersWithCreds, LLM_PROVIDER_ENV_VARS } from '../src/auth/credential-check'

class InMemoryKeychain implements KeychainShim {
  private store = new Map<string, string>()
  async getPassword(service: string, account: string): Promise<string | null> {
    return this.store.get(`${service}::${account}`) ?? null
  }
  async setPassword(service: string, account: string, password: string): Promise<void> {
    this.store.set(`${service}::${account}`, password)
  }
  async deletePassword(service: string, account: string): Promise<boolean> {
    return this.store.delete(`${service}::${account}`)
  }
  async findCredentials(service: string): Promise<Array<{ account: string; password: string }>> {
    const out: Array<{ account: string; password: string }> = []
    const prefix = `${service}::`
    for (const [k, v] of this.store.entries()) {
      if (k.startsWith(prefix)) out.push({ account: k.slice(prefix.length), password: v })
    }
    return out
  }
}

let home: string
let kc: InMemoryKeychain
const saved = new Map<string, string | undefined>()

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'orchentra-credcheck-'))
  kc = new InMemoryKeychain()
  for (const key of [
    'HOME',
    'XDG_CONFIG_HOME',
    'CODEX_HOME',
    'OPENAI_BASE_URL',
    'OLLAMA_BASE_URL',
    ...Object.values(LLM_PROVIDER_ENV_VARS).flat(),
  ]) {
    saved.set(key, process.env[key])
    delete process.env[key]
  }
  process.env.HOME = home
  process.env.XDG_CONFIG_HOME = home
  process.env.CODEX_HOME = home
})

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(home, { recursive: true, force: true })
})

describe('LLM_PROVIDER_ENV_VARS', () => {
  test('covers the supported LLM providers', () => {
    expect(LLM_PROVIDER_ENV_VARS).toHaveProperty('anthropic')
    expect(LLM_PROVIDER_ENV_VARS).toHaveProperty('openai')
    expect(LLM_PROVIDER_ENV_VARS).toHaveProperty('xai')
    expect(LLM_PROVIDER_ENV_VARS).toHaveProperty('gemini')
  })
})

describe('hasAnyLlmCredential', () => {
  test('returns false when nothing configured', async () => {
    expect(await hasAnyLlmCredential(home, kc)).toBe(false)
  })

  test.each([{ tokens: { access_token: 'external' } }, { OPENAI_API_KEY: 'external-key' }])(
    'recognizes an external login without a stored credential: %j',
    async (auth) => {
      writeFileSync(join(home, 'auth.json'), JSON.stringify(auth))
      expect(await hasAnyLlmCredential(home, kc)).toBe(true)
      expect(await listLlmProvidersWithCreds(home, kc)).toEqual(['openai'])
      rmSync(join(home, 'auth.json'))
      expect(await hasAnyLlmCredential(home, kc)).toBe(false)
    },
  )

  test('returns true when env var is set', async () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-from-env'
    expect(await hasAnyLlmCredential(home, kc)).toBe(true)
  })

  test('accepts OpenRouter from the environment or a stored key', async () => {
    process.env['OPENROUTER_API_KEY'] = 'sk-or-env'
    expect(await hasAnyLlmCredential(home, kc)).toBe(true)
    expect(await listLlmProvidersWithCreds(home, kc)).toEqual(['openrouter'])
    delete process.env['OPENROUTER_API_KEY']
    saveCredential('openrouter', { apiKey: 'sk-or-file' }, home)
    expect(await hasAnyLlmCredential(home, kc)).toBe(true)
  })

  test('accepts Zen from the environment, a stored key or the keychain', async () => {
    process.env['ZEN_API_KEY'] = 'zen-env'
    expect(await hasAnyLlmCredential(home, kc)).toBe(true)
    expect(await listLlmProvidersWithCreds(home, kc)).toEqual(['zen'])
    delete process.env['ZEN_API_KEY']
    await kc.setPassword(KEYCHAIN_SERVICE, 'zen', JSON.stringify({ apiKey: 'zen-keychain' }))
    expect(await hasAnyLlmCredential(home, kc)).toBe(true)
    await kc.deletePassword(KEYCHAIN_SERVICE, 'zen')
    expect(await hasAnyLlmCredential(home, kc)).toBe(false)
    saveCredential('zen', { apiKey: 'zen-file' }, home)
    expect(await hasAnyLlmCredential(home, kc)).toBe(true)
  })

  test('returns true when keychain has a stored key', async () => {
    await kc.setPassword(KEYCHAIN_SERVICE, 'openai', JSON.stringify({ apiKey: 'sk-x' }))
    expect(await hasAnyLlmCredential(home, kc)).toBe(true)
  })

  test('returns true when plaintext file has a stored key', async () => {
    saveCredential('xai', { apiKey: 'xai-x' }, home)
    expect(await hasAnyLlmCredential(home, kc)).toBe(true)
  })

  test('returns true when OAuth token persists for anthropic', async () => {
    saveCredential('anthropic', { accessToken: 'oat-1', refreshToken: 'rt-1', expiresAt: Date.now() + 10000 }, home)
    expect(await hasAnyLlmCredential(home, kc)).toBe(true)
  })

  test('ignores whitespace-only env values', async () => {
    process.env['OPENAI_API_KEY'] = '   '
    expect(await hasAnyLlmCredential(home, kc)).toBe(false)
  })

  test('ignores github credentials (not an LLM provider)', async () => {
    saveCredential('github', { accessToken: 'gho-x' }, home)
    expect(await hasAnyLlmCredential(home, kc)).toBe(false)
  })
})

describe('listLlmProvidersWithCreds', () => {
  test('lists providers across env, keychain, and file', async () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-a'
    await kc.setPassword(KEYCHAIN_SERVICE, 'openai', JSON.stringify({ apiKey: 'sk-o' }))
    saveCredential('xai', { apiKey: 'xai' }, home)
    const list = (await listLlmProvidersWithCreds(home, kc)).slice().sort()
    expect(list).toEqual(['anthropic', 'openai', 'xai'])
  })

  test('deduplicates providers present in multiple stores', async () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-a'
    saveCredential('anthropic', { apiKey: 'sk-file' }, home)
    expect(await listLlmProvidersWithCreds(home, kc)).toEqual(['anthropic'])
  })
})

test('Antigravity alone is sufficient in the Keychain or the file', async () => {
  const oauth = { accessToken: 'token' }
  await kc.setPassword(KEYCHAIN_SERVICE, 'antigravity', JSON.stringify(oauth))
  expect(await hasAnyLlmCredential(home, kc)).toBe(true)
  expect(await listLlmProvidersWithCreds(home, kc)).toEqual(['antigravity'])
  await kc.deletePassword(KEYCHAIN_SERVICE, 'antigravity')
  saveCredential('antigravity', oauth, home)
  expect(await hasAnyLlmCredential(home, kc)).toBe(true)
  expect(await listLlmProvidersWithCreds(home, kc)).toEqual(['antigravity'])
})
