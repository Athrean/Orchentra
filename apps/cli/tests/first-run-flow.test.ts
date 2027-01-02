import { describe, expect, test } from 'bun:test'
import { runFirstRunFlow, type FirstRunDeps, type FirstRunResult } from '../src/auth/first-run-flow'
import type { ProviderKey } from '@orchentra/cli-api'

function deps(overrides: Partial<FirstRunDeps>): FirstRunDeps {
  const calls: { saved: Array<{ provider: ProviderKey; apiKey: string }> } = { saved: [] }
  const base: FirstRunDeps = {
    pickProvider: async () => 'openai',
    promptApiKey: async () => 'sk-test',
    save: async (provider, apiKey) => {
      calls.saved.push({ provider, apiKey })
    },
    ...overrides,
  }
  ;(base as unknown as { __calls: typeof calls }).__calls = calls
  return base
}

function calls(d: FirstRunDeps): { saved: Array<{ provider: ProviderKey; apiKey: string }> } {
  return (d as unknown as { __calls: { saved: Array<{ provider: ProviderKey; apiKey: string }> } }).__calls
}

describe('runFirstRunFlow', () => {
  test('picks provider, prompts for key, saves, returns saved', async () => {
    const d = deps({})
    const result: FirstRunResult = await runFirstRunFlow(d)
    expect(result).toEqual({ kind: 'saved', provider: 'openai' })
    expect(calls(d).saved).toEqual([{ provider: 'openai', apiKey: 'sk-test' }])
  })

  test('returns cancelled when provider picker cancels', async () => {
    const d = deps({ pickProvider: async () => null })
    expect(await runFirstRunFlow(d)).toEqual({ kind: 'cancelled' })
    expect(calls(d).saved).toEqual([])
  })

  test('returns cancelled when api key prompt cancels', async () => {
    const d = deps({ promptApiKey: async () => null })
    expect(await runFirstRunFlow(d)).toEqual({ kind: 'cancelled' })
    expect(calls(d).saved).toEqual([])
  })

  test('treats blank api key as cancellation', async () => {
    const d = deps({ promptApiKey: async () => '   ' })
    expect(await runFirstRunFlow(d)).toEqual({ kind: 'cancelled' })
    expect(calls(d).saved).toEqual([])
  })

  test('trims surrounding whitespace from api key before saving', async () => {
    const d = deps({ promptApiKey: async () => '  sk-with-space  ' })
    await runFirstRunFlow(d)
    expect(calls(d).saved).toEqual([{ provider: 'openai', apiKey: 'sk-with-space' }])
  })

  test('propagates the chosen provider to save', async () => {
    const d = deps({ pickProvider: async () => 'anthropic', promptApiKey: async () => 'sk-anthro' })
    const r = await runFirstRunFlow(d)
    expect(r).toEqual({ kind: 'saved', provider: 'anthropic' })
    expect(calls(d).saved[0]?.provider).toBe('anthropic')
  })

  test('runs OAuth path when pickAuthMethod resolves to oauth', async () => {
    let oauthCalled = false
    const d = deps({
      pickProvider: async () => 'anthropic',
      pickAuthMethod: async () => 'oauth',
      runOAuth: async () => {
        oauthCalled = true
        return { ok: true }
      },
    })
    const r = await runFirstRunFlow(d)
    expect(r).toEqual({ kind: 'saved', provider: 'anthropic' })
    expect(oauthCalled).toBe(true)
    expect(calls(d).saved).toEqual([])
  })

  test('returns cancelled when OAuth flow fails', async () => {
    const d = deps({
      pickProvider: async () => 'anthropic',
      pickAuthMethod: async () => 'oauth',
      runOAuth: async () => ({ ok: false, message: 'denied' }),
    })
    expect(await runFirstRunFlow(d)).toEqual({ kind: 'cancelled' })
  })

  test('returns cancelled when auth-method picker cancels', async () => {
    const d = deps({
      pickProvider: async () => 'anthropic',
      pickAuthMethod: async () => null,
    })
    expect(await runFirstRunFlow(d)).toEqual({ kind: 'cancelled' })
  })
})

// ── Setting up more than one provider ──────────────────────────────────────
// First run used to ask for an API key for exactly one of five providers and
// never offer a browser sign-in, which left the two pure-subscription
// providers unreachable — Antigravity has no key, and without opencode's key
// every `go/` model answers 401 AuthError.

describe('runFirstRunFlow setup modes', () => {
  test("'all' walks every provider and reports the last one signed in", async () => {
    const attempted: ProviderKey[] = []
    const d = deps({
      pickMode: async () => 'all',
      providers: ['anthropic', 'antigravity', 'zen'],
      signIn: async (provider) => {
        attempted.push(provider)
        return provider !== 'antigravity'
      },
    })

    const result: FirstRunResult = await runFirstRunFlow(d)

    expect(attempted).toEqual(['anthropic', 'antigravity', 'zen'])
    // One refusal mid-walk must not abandon the rest of the list.
    expect(result).toEqual({ kind: 'saved', provider: 'zen' })
  })

  test("'all' skips providers already signed in", async () => {
    const attempted: ProviderKey[] = []
    const d = deps({
      pickMode: async () => 'all',
      providers: ['anthropic', 'zen'],
      configured: (p) => p === 'anthropic',
      signIn: async (provider) => {
        attempted.push(provider)
        return true
      },
    })

    await runFirstRunFlow(d)

    expect(attempted).toEqual(['zen'])
  })

  test("'all' is cancelled only when nothing at all got configured", async () => {
    const d = deps({
      pickMode: async () => 'all',
      providers: ['anthropic', 'zen'],
      signIn: async () => false,
    })

    expect(await runFirstRunFlow(d)).toEqual({ kind: 'cancelled' })
  })

  test("'one' signs in just the picked provider", async () => {
    const attempted: ProviderKey[] = []
    const d = deps({
      pickMode: async () => 'one',
      pickProvider: async () => 'antigravity',
      signIn: async (provider) => {
        attempted.push(provider)
        return true
      },
    })

    expect(await runFirstRunFlow(d)).toEqual({ kind: 'saved', provider: 'antigravity' })
    expect(attempted).toEqual(['antigravity'])
  })

  test("'skip' continues locally without touching any provider", async () => {
    const d = deps({
      pickMode: async () => 'skip',
      signIn: async () => {
        throw new Error('must not sign in after skip')
      },
    })

    expect(await runFirstRunFlow(d)).toEqual({ kind: 'skipped' })
  })

  test('the key-only flow is unchanged when no mode picker is supplied', async () => {
    const d = deps({})
    expect(await runFirstRunFlow(d)).toEqual({ kind: 'saved', provider: 'openai' })
    expect(calls(d).saved).toEqual([{ provider: 'openai', apiKey: 'sk-test' }])
  })
})
