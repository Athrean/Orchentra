import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildCodexAuthorizeUrl,
  completeCodexLogin,
  CODEX_CHATGPT_SOURCE,
  parseCodexIdToken,
  importCodexCliAuth,
  isCodexBackendLogin,
  resolveOpenAiApiKeyFromCodex,
  resolveCodexBackendAuth,
  saveCredential,
  readCodexCliAuth,
  getCredential,
  logoutCodex,
} from '../src/index'

// A JWT is header.payload.signature; only the payload is read. Sign-nothing is
// fine — parseCodexIdToken deliberately does not verify signatures (the token
// arrives over TLS straight from the token endpoint).
function fakeJwt(payload: Record<string, unknown>): string {
  const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${b64({ alg: 'none' })}.${b64(payload)}.`
}

const ID_TOKEN = fakeJwt({
  email: 'dev@example.com',
  'https://api.openai.com/auth': {
    chatgpt_account_id: 'acc_123',
    chatgpt_plan_type: 'pro',
  },
})

describe('codex oauth', () => {
  const originalFetch = globalThis.fetch
  const saved = new Map<string, string | undefined>()
  let configHome: string

  beforeEach(() => {
    configHome = mkdtempSync(join(tmpdir(), 'codex-oauth-test-'))
    for (const key of ['HOME', 'XDG_CONFIG_HOME', 'CODEX_HOME', 'CODEX_OAUTH_CLIENT_ID']) {
      saved.set(key, process.env[key])
      delete process.env[key]
    }
    process.env.HOME = configHome
    process.env.XDG_CONFIG_HOME = configHome
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(configHome, { recursive: true, force: true })
  })

  function writeLogin(folder: string, auth: unknown): string {
    const home = join(configHome, folder)
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'auth.json'), JSON.stringify(auth))
    return home
  }

  test('builds the ChatGPT authorize URL with PKCE + Codex params', () => {
    const url = new URL(
      buildCodexAuthorizeUrl({ redirectUri: 'http://localhost:1455/auth/callback', challenge: 'CHAL', state: 'ST' }),
    )
    expect(url.origin + url.pathname).toBe('https://auth.openai.com/oauth/authorize')
    const p = url.searchParams
    expect(p.get('response_type')).toBe('code')
    expect(p.get('client_id')).toBe('app_EMoamEEZ73f0CkXaXp7hrann')
    expect(p.get('redirect_uri')).toBe('http://localhost:1455/auth/callback')
    // Must be EXACTLY the Codex scope — extra scopes make the authorize page
    // 400 with "The string did not match the expected pattern".
    expect(p.get('scope')).toBe('openid profile email offline_access')
    expect(p.get('code_challenge')).toBe('CHAL')
    expect(p.get('code_challenge_method')).toBe('S256')
    expect(p.get('state')).toBe('ST')
    expect(p.get('originator')).toBe('codex_cli_rs')
    expect(p.get('codex_cli_simplified_flow')).toBe('true')
  })

  test('honours CODEX_OAUTH_CLIENT_ID override', () => {
    process.env['CODEX_OAUTH_CLIENT_ID'] = 'app_custom'
    try {
      const url = new URL(
        buildCodexAuthorizeUrl({ redirectUri: 'http://localhost:1455/auth/callback', challenge: 'c', state: 's' }),
      )
      expect(url.searchParams.get('client_id')).toBe('app_custom')
    } finally {
      delete process.env['CODEX_OAUTH_CLIENT_ID']
    }
  })

  test('parses account id, plan type, and email from the id_token', () => {
    expect(parseCodexIdToken(ID_TOKEN)).toEqual({ accountId: 'acc_123', planType: 'pro', email: 'dev@example.com' })
  })

  test('never throws on a malformed id_token', () => {
    expect(parseCodexIdToken('not-a-jwt')).toEqual({})
    expect(parseCodexIdToken('')).toEqual({})
  })

  test('exchanges the code for tokens, mints an api key, and stores it under openai', async () => {
    const bodies: Record<string, string>[] = []
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? init.body : ''
      const form = Object.fromEntries(new URLSearchParams(body))
      bodies.push(form)
      // First call: authorization_code → tokens. Second: token-exchange → key.
      if (form['grant_type'] === 'authorization_code') {
        return jsonResponse({ id_token: ID_TOKEN, access_token: 'acc_tok', refresh_token: 'ref_tok' })
      }
      return jsonResponse({ access_token: 'sk-codex-minted' })
    }) as typeof globalThis.fetch

    const result = await completeCodexLogin({
      code: 'authcode',
      verifier: 'verifier123',
      redirectUri: 'http://localhost:1455/auth/callback',
    })

    // Code exchange body.
    expect(bodies[0]).toMatchObject({
      grant_type: 'authorization_code',
      code: 'authcode',
      redirect_uri: 'http://localhost:1455/auth/callback',
      client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
      code_verifier: 'verifier123',
    })
    // Token-exchange (RFC 8693) body → openai-api-key.
    expect(bodies[1]).toMatchObject({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      requested_token: 'openai-api-key',
      subject_token: ID_TOKEN,
      subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
    })

    expect(result.mode).toBe('api-key')
    expect(result.apiKey).toBe('sk-codex-minted')
    expect(result.planType).toBe('pro')
    expect(result.email).toBe('dev@example.com')

    // The minted key is the openai credential the existing provider reads.
    const stored = getCredential('openai')
    expect(stored?.apiKey).toBe('sk-codex-minted')
    expect(stored?.extra?.['source']).toBe('codex-oauth')
    expect(stored?.extra?.['account_id']).toBe('acc_123')
    // A minted key is NOT a ChatGPT-backend login.
    expect(isCodexBackendLogin()).toBe(false)
  })

  // Personal ChatGPT plans have no platform org: the api-key mint 401s/403s, and
  // — exactly like the official Codex CLI — we fall back to ChatGPT-backend mode
  // by persisting the OAuth tokens rather than failing the login.
  test.each([
    ['403', new Response('forbidden', { status: 403 })],
    [
      '401 missing organization_id',
      new Response(
        JSON.stringify({
          error: { message: 'Invalid ID token: missing organization_id', code: 'invalid_subject_token' },
        }),
        { status: 401 },
      ),
    ],
  ])('falls back to ChatGPT-backend mode when the api-key mint fails (%s)', async (_label, mintResponse) => {
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const form = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (form['grant_type'] === 'authorization_code') {
        return jsonResponse({ id_token: ID_TOKEN, access_token: 'chatgpt-access', refresh_token: 'chatgpt-refresh' })
      }
      return (mintResponse as Response).clone()
    }) as typeof globalThis.fetch

    const result = await completeCodexLogin({
      code: 'c',
      verifier: 'v',
      redirectUri: 'http://localhost:1455/auth/callback',
    })

    expect(result.mode).toBe('chatgpt')
    expect(result.apiKey).toBeUndefined()

    // The OAuth access token is persisted (no apiKey) so the backend provider
    // can drive models. The source marker flips the provider factory over.
    const stored = getCredential('openai')
    expect(stored?.apiKey).toBeUndefined()
    expect(stored?.accessToken).toBe('chatgpt-access')
    expect(stored?.refreshToken).toBe('chatgpt-refresh')
    expect(stored?.extra?.['source']).toBe('codex-chatgpt')
    expect(stored?.extra?.['account_id']).toBe('acc_123')
    expect(isCodexBackendLogin()).toBe(true)
  })

  test('an explicit login takes precedence over stored keys and tokens', async () => {
    process.env.CODEX_HOME = writeLogin('first', {
      OPENAI_API_KEY: '  ',
      tokens: { access_token: 'first', account_id: 'explicit', id_token: ID_TOKEN },
    })
    saveCredential('openai', { apiKey: 'stored-key' })
    expect(isCodexBackendLogin()).toBe(true)
    expect(await resolveCodexBackendAuth()).toEqual({ accessToken: 'first', accountId: 'explicit' })
    saveCredential('openai', { accessToken: 'stored', extra: { source: CODEX_CHATGPT_SOURCE } })
    expect(await resolveCodexBackendAuth()).toEqual({ accessToken: 'first', accountId: 'explicit' })
    expect(getCredential('openai')?.accessToken).toBe('stored')
  })

  test('the default login is a fallback behind stored keys and backend tokens', async () => {
    writeLogin('.codex', { tokens: { access_token: 'fallback', id_token: ID_TOKEN } })
    expect(isCodexBackendLogin()).toBe(true)
    expect(await resolveCodexBackendAuth()).toEqual({ accessToken: 'fallback', accountId: 'acc_123' })
    expect(getCredential('openai')).toBeNull()
    saveCredential('openai', { apiKey: 'stored-key' })
    expect(isCodexBackendLogin()).toBe(false)
    expect(await resolveCodexBackendAuth()).toBeNull()
    saveCredential('openai', { accessToken: 'stored', extra: { source: CODEX_CHATGPT_SOURCE } })
    expect((await resolveCodexBackendAuth())?.accessToken).toBe('stored')
  })

  test('an ambient default CODEX_HOME is not an override and stays out of a redirected config root', async () => {
    const xdg = mkdtempSync(join(tmpdir(), 'codex-xdg-'))
    process.env.XDG_CONFIG_HOME = xdg
    process.env.CODEX_HOME = writeLogin('.codex', { tokens: { access_token: 'host', id_token: ID_TOKEN } })
    try {
      saveCredential('openai', { accessToken: 'stored', extra: { source: CODEX_CHATGPT_SOURCE } })
      expect((await resolveCodexBackendAuth())?.accessToken).toBe('stored')
      saveCredential('openai', { apiKey: 'stored-key' })
      expect(isCodexBackendLogin()).toBe(false)
      expect(resolveOpenAiApiKeyFromCodex()).toBe('stored-key')
      logoutCodex()
      expect(isCodexBackendLogin()).toBe(false)
      expect(await resolveCodexBackendAuth()).toBeNull()
      writeLogin('.codex', { OPENAI_API_KEY: 'host-key' })
      expect(resolveOpenAiApiKeyFromCodex()).toBeNull()
    } finally {
      rmSync(xdg, { recursive: true, force: true })
    }
  })

  test('an explicit home holding an API key beats stored ChatGPT tokens and keys', () => {
    process.env.CODEX_HOME = writeLogin('first', { OPENAI_API_KEY: 'external-key' })
    saveCredential('openai', { accessToken: 'stored', extra: { source: CODEX_CHATGPT_SOURCE } })
    expect(isCodexBackendLogin()).toBe(false)
    saveCredential('openai', { apiKey: 'stored-key' })
    expect(resolveOpenAiApiKeyFromCodex()).toBe('external-key')
  })

  test('ignores blank tokens and defers to a nonempty key in the same file', async () => {
    process.env.CODEX_HOME = writeLogin('first', { tokens: { access_token: '  ' } })
    expect(isCodexBackendLogin()).toBe(false)
    writeLogin('first', { OPENAI_API_KEY: 'key', tokens: { access_token: 'unused' } })
    expect(isCodexBackendLogin()).toBe(false)
    expect(await resolveCodexBackendAuth()).toBeNull()
    expect(resolveOpenAiApiKeyFromCodex()).toBe('key')
  })

  test('a failed external refresh keeps the original login and allows a later retry', async () => {
    writeLogin('.codex', { tokens: { access_token: 'original', refresh_token: 'initial' } })
    let attempts = 0
    globalThis.fetch = (async () =>
      jsonResponse(++attempts === 1 ? {} : { access_token: 'renewed', id_token: ID_TOKEN })) as typeof globalThis.fetch
    expect((await resolveCodexBackendAuth({ forceRefresh: true }))?.accessToken).toBe('original')
    expect(await resolveCodexBackendAuth({ forceRefresh: true })).toEqual({
      accessToken: 'renewed',
      accountId: 'acc_123',
    })
    expect(getCredential('openai')).toBeNull()
  })

  test('shares a pending refresh and keeps rotated tokens isolated by home and login', async () => {
    saveCredential('openai', { apiKey: 'stored-key' })
    const tokens = {
      access_token: fakeJwt({ exp: Math.floor(Date.now() / 1000) + 30 }),
      refresh_token: 'initial',
      account_id: 'first',
    }
    const first = writeLogin('first', { tokens })
    const second = writeLogin('second', { tokens: { access_token: 'other', account_id: 'second' } })
    const requests: Array<string | null> = []
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = new URLSearchParams(String(init?.body))
      requests.push(body.get('refresh_token'))
      return jsonResponse({ access_token: `fresh-${requests.length}`, refresh_token: 'rotated' })
    }) as typeof globalThis.fetch

    process.env.CODEX_HOME = first
    const refreshed = { accessToken: 'fresh-1', accountId: 'first' }
    expect(await Promise.all([resolveCodexBackendAuth(), resolveCodexBackendAuth()])).toEqual([refreshed, refreshed])
    process.env.CODEX_HOME = second
    expect(await resolveCodexBackendAuth()).toEqual({ accessToken: 'other', accountId: 'second' })
    process.env.CODEX_HOME = first
    expect(await resolveCodexBackendAuth()).toEqual(refreshed)
    expect(await resolveCodexBackendAuth({ forceRefresh: true })).toEqual({
      accessToken: 'fresh-2',
      accountId: 'first',
    })
    expect(requests).toEqual(['initial', 'rotated'])
    expect(readCodexCliAuth()?.tokens).toEqual(tokens)
    expect(getCredential('openai')?.apiKey).toBe('stored-key')

    writeLogin('first', { tokens: { access_token: 'replacement' } })
    expect((await resolveCodexBackendAuth())?.accessToken).toBe('replacement')
    rmSync(join(first, 'auth.json'))
    expect(await resolveCodexBackendAuth()).toBeNull()
  })

  test('dedupes concurrent refreshes of the stored credential and cleans up after', async () => {
    saveCredential('openai', {
      accessToken: 'stale-access',
      refreshToken: 'stored-initial',
      expiresAt: Date.now() - 1000,
      extra: { source: CODEX_CHATGPT_SOURCE, account_id: 'acc_123' },
    })
    const requests: Array<string | null> = []
    let releaseRefresh: (response: Response) => void = () => {}
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      requests.push(new URLSearchParams(String(init?.body)).get('refresh_token'))
      if (requests.length === 1) {
        return new Promise<Response>((resolve) => {
          releaseRefresh = resolve
        })
      }
      return jsonResponse({ access_token: 'second-access', refresh_token: 'second-rotated', id_token: ID_TOKEN })
    }) as typeof globalThis.fetch

    const first = resolveCodexBackendAuth()
    const second = resolveCodexBackendAuth({ forceRefresh: true })
    // Both calls are in flight before the first refresh settles: only one
    // OAuth request may be issued for the stored credential.
    expect(requests).toEqual(['stored-initial'])
    releaseRefresh(jsonResponse({ access_token: 'fresh-access', refresh_token: 'stored-rotated', id_token: ID_TOKEN }))
    const expected = { accessToken: 'fresh-access', accountId: 'acc_123' }
    expect(await Promise.all([first, second])).toEqual([expected, expected])
    expect(getCredential('openai')?.accessToken).toBe('fresh-access')
    expect(getCredential('openai')?.refreshToken).toBe('stored-rotated')

    // The settled entry is cleaned up: a later forced refresh issues a fresh
    // request carrying the rotated refresh token instead of reusing it.
    expect(await resolveCodexBackendAuth({ forceRefresh: true })).toEqual({
      accessToken: 'second-access',
      accountId: 'acc_123',
    })
    expect(requests).toEqual(['stored-initial', 'stored-rotated'])
  })

  test('does not share an in-flight refresh across different CLI logins', async () => {
    const expiring = (
      accountId: string,
      refreshToken: string,
    ): { access_token: string; refresh_token: string; account_id: string } => ({
      access_token: fakeJwt({ exp: Math.floor(Date.now() / 1000) + 30 }),
      refresh_token: refreshToken,
      account_id: accountId,
    })
    const firstHome = writeLogin('first', { tokens: expiring('first', 'first-initial') })
    const secondHome = writeLogin('second', { tokens: expiring('second', 'second-initial') })
    const requests: string[] = []
    const releases = new Map<string, (response: Response) => void>()
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const token = new URLSearchParams(String(init?.body)).get('refresh_token') ?? ''
      requests.push(token)
      return new Promise<Response>((resolve) => {
        releases.set(token, resolve)
      })
    }) as typeof globalThis.fetch

    process.env.CODEX_HOME = firstHome
    const first = resolveCodexBackendAuth()
    process.env.CODEX_HOME = secondHome
    const second = resolveCodexBackendAuth()
    expect(requests).toEqual(['first-initial', 'second-initial'])

    releases.get('second-initial')?.(jsonResponse({ access_token: 'second-fresh', refresh_token: 'second-rotated' }))
    expect(await second).toEqual({ accessToken: 'second-fresh', accountId: 'second' })
    releases.get('first-initial')?.(jsonResponse({ access_token: 'first-fresh', refresh_token: 'first-rotated' }))
    expect(await first).toEqual({ accessToken: 'first-fresh', accountId: 'first' })

    // Each login kept its own rotated tokens; switching back needs no request.
    process.env.CODEX_HOME = firstHome
    expect((await resolveCodexBackendAuth())?.accessToken).toBe('first-fresh')
    expect(requests).toHaveLength(2)
  })

  test('does not share an in-flight refresh across different credential stores', async () => {
    const storeA = mkdtempSync(join(tmpdir(), 'codex-store-a-'))
    const storeB = mkdtempSync(join(tmpdir(), 'codex-store-b-'))
    const credential = {
      accessToken: 'stale-access',
      refreshToken: 'shared-initial',
      expiresAt: Date.now() - 1000,
      extra: { source: CODEX_CHATGPT_SOURCE, account_id: 'acc_123' },
    }
    try {
      process.env.XDG_CONFIG_HOME = storeA
      saveCredential('openai', credential)
      process.env.XDG_CONFIG_HOME = storeB
      saveCredential('openai', credential)

      const requests: Array<string | null> = []
      const releases: Array<(response: Response) => void> = []
      globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        requests.push(new URLSearchParams(String(init?.body)).get('refresh_token'))
        return new Promise<Response>((resolve) => {
          releases.push(resolve)
        })
      }) as typeof globalThis.fetch

      process.env.XDG_CONFIG_HOME = storeA
      const first = resolveCodexBackendAuth()
      process.env.XDG_CONFIG_HOME = storeB
      const second = resolveCodexBackendAuth()
      // Identical tokens in different stores must not share a refresh.
      expect(requests).toEqual(['shared-initial', 'shared-initial'])
      expect(releases).toHaveLength(2)

      // Settle each refresh under its own store so each persists to its own
      // store (a refresh settling under the other store would be guarded out).
      process.env.XDG_CONFIG_HOME = storeA
      releases[0]?.(
        jsonResponse({ access_token: 'fresh-a', refresh_token: 'rotated-a', id_token: ID_TOKEN }),
      )
      expect(await first).toEqual({ accessToken: 'fresh-a', accountId: 'acc_123' })
      process.env.XDG_CONFIG_HOME = storeB
      releases[1]?.(
        jsonResponse({ access_token: 'fresh-b', refresh_token: 'rotated-b', id_token: ID_TOKEN }),
      )
      expect(await second).toEqual({ accessToken: 'fresh-b', accountId: 'acc_123' })

      process.env.XDG_CONFIG_HOME = storeA
      expect(getCredential('openai')?.accessToken).toBe('fresh-a')
      expect(getCredential('openai')?.refreshToken).toBe('rotated-a')
      process.env.XDG_CONFIG_HOME = storeB
      expect(getCredential('openai')?.accessToken).toBe('fresh-b')
      expect(getCredential('openai')?.refreshToken).toBe('rotated-b')
    } finally {
      rmSync(storeA, { recursive: true, force: true })
      rmSync(storeB, { recursive: true, force: true })
    }
  })

  test('does not persist a refresh after switching credential stores mid-refresh', async () => {
    const storeA = mkdtempSync(join(tmpdir(), 'codex-store-a-'))
    const storeB = mkdtempSync(join(tmpdir(), 'codex-store-b-'))
    try {
      process.env.XDG_CONFIG_HOME = storeA
      saveCredential('openai', {
        accessToken: 'stale-a',
        refreshToken: 'a-initial',
        expiresAt: Date.now() - 1000,
        extra: { source: CODEX_CHATGPT_SOURCE, account_id: 'acc_123' },
      })
      process.env.XDG_CONFIG_HOME = storeB
      saveCredential('openai', {
        accessToken: 'b-access',
        refreshToken: 'b-initial',
        extra: { source: CODEX_CHATGPT_SOURCE, account_id: 'acc_b' },
      })

      let releaseRefresh: (response: Response) => void = () => {}
      globalThis.fetch = (async () =>
        new Promise<Response>((resolve) => {
          releaseRefresh = resolve
        })) as typeof globalThis.fetch

      process.env.XDG_CONFIG_HOME = storeA
      const pending = resolveCodexBackendAuth()
      process.env.XDG_CONFIG_HOME = storeB
      releaseRefresh(
        jsonResponse({ access_token: 'fresh-a', refresh_token: 'rotated-a', id_token: ID_TOKEN }),
      )
      await pending

      // The new store keeps its own login; the switched-away store is not
      // written to either, because the active store no longer matches.
      expect(getCredential('openai')).toMatchObject({ accessToken: 'b-access', refreshToken: 'b-initial' })
      process.env.XDG_CONFIG_HOME = storeA
      expect(getCredential('openai')).toMatchObject({ accessToken: 'stale-a', refreshToken: 'a-initial' })
    } finally {
      rmSync(storeA, { recursive: true, force: true })
      rmSync(storeB, { recursive: true, force: true })
    }
  })

  test('does not persist a refresh after signing out mid-refresh', async () => {
    saveCredential('openai', {
      accessToken: 'stale-access',
      refreshToken: 'stored-initial',
      expiresAt: Date.now() - 1000,
      extra: { source: CODEX_CHATGPT_SOURCE, account_id: 'acc_123' },
    })
    let releaseRefresh: (response: Response) => void = () => {}
    globalThis.fetch = (async () =>
      new Promise<Response>((resolve) => {
        releaseRefresh = resolve
      })) as typeof globalThis.fetch

    const pending = resolveCodexBackendAuth()
    expect(logoutCodex()).toBe(true)
    expect(getCredential('openai')).toBeNull()
    releaseRefresh(
      jsonResponse({ access_token: 'fresh-access', refresh_token: 'stored-rotated', id_token: ID_TOKEN }),
    )
    await pending
    expect(getCredential('openai')).toBeNull()
  })

  test('does not persist a refresh after the account is replaced mid-refresh', async () => {
    saveCredential('openai', {
      accessToken: 'stale-access',
      refreshToken: 'stored-initial',
      expiresAt: Date.now() - 1000,
      extra: { source: CODEX_CHATGPT_SOURCE, account_id: 'acc_123' },
    })
    let releaseRefresh: (response: Response) => void = () => {}
    globalThis.fetch = (async () =>
      new Promise<Response>((resolve) => {
        releaseRefresh = resolve
      })) as typeof globalThis.fetch

    const pending = resolveCodexBackendAuth()
    saveCredential('openai', {
      accessToken: 'replacement-access',
      refreshToken: 'replacement-refresh',
      extra: { source: CODEX_CHATGPT_SOURCE, account_id: 'acc_other' },
    })
    releaseRefresh(
      jsonResponse({ access_token: 'fresh-access', refresh_token: 'stored-rotated', id_token: ID_TOKEN }),
    )
    await pending
    expect(getCredential('openai')).toMatchObject({
      accessToken: 'replacement-access',
      refreshToken: 'replacement-refresh',
    })
    expect(getCredential('openai')?.extra?.['account_id']).toBe('acc_other')
  })

  test('issues a fresh request on a same-token sequential retry after the first refresh settles', async () => {
    saveCredential('openai', {
      accessToken: 'stale-access',
      refreshToken: 'same-token',
      expiresAt: Date.now() - 1000,
      extra: { source: CODEX_CHATGPT_SOURCE, account_id: 'acc_123' },
    })
    const requests: Array<string | null> = []
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      requests.push(new URLSearchParams(String(init?.body)).get('refresh_token'))
      const n = requests.length
      // The server does not rotate: the refresh token stays the same, so the
      // dedupe key is unchanged and only finally-cleanup can free the next try.
      return jsonResponse({
        access_token: `fresh-${n}`,
        refresh_token: 'same-token',
        id_token: ID_TOKEN,
      })
    }) as typeof globalThis.fetch

    expect(await resolveCodexBackendAuth()).toEqual({ accessToken: 'fresh-1', accountId: 'acc_123' })
    expect(await resolveCodexBackendAuth({ forceRefresh: true })).toEqual({
      accessToken: 'fresh-2',
      accountId: 'acc_123',
    })
    expect(requests).toEqual(['same-token', 'same-token'])
    expect(getCredential('openai')?.accessToken).toBe('fresh-2')
    expect(getCredential('openai')?.refreshToken).toBe('same-token')
  })

  test('imports an existing Codex CLI login from auth.json', () => {
    const codexHomeDir = mkdtempSync(join(tmpdir(), 'codex-home-'))
    process.env['CODEX_HOME'] = codexHomeDir
    writeFileSync(
      join(codexHomeDir, 'auth.json'),
      JSON.stringify({
        OPENAI_API_KEY: 'sk-from-codex-cli',
        auth_mode: 'chatgpt',
        tokens: { access_token: 'a', refresh_token: 'r', account_id: 'acc_9' },
      }),
    )
    try {
      expect(readCodexCliAuth()?.OPENAI_API_KEY).toBe('sk-from-codex-cli')
      const key = importCodexCliAuth()
      expect(key).toBe('sk-from-codex-cli')
      const stored = getCredential('openai')
      expect(stored?.apiKey).toBe('sk-from-codex-cli')
      expect(stored?.extra?.['source']).toBe('codex-cli-import')
    } finally {
      rmSync(codexHomeDir, { recursive: true, force: true })
    }
  })

  test('import returns null when no Codex login exists', () => {
    process.env['CODEX_HOME'] = configHome
    expect(importCodexCliAuth()).toBeNull()
  })

  test('resolveOpenAiApiKeyFromCodex prefers the stored credential over the default CLI login', () => {
    writeLogin('.codex', { OPENAI_API_KEY: 'sk-cli' })
    // No stored credential yet → falls back to the CLI import.
    expect(resolveOpenAiApiKeyFromCodex()).toBe('sk-cli')
    // Stored credential wins once present.
    importCodexCliAuth() // seeds store from CLI with sk-cli
    writeLogin('.codex', { OPENAI_API_KEY: 'sk-cli-changed' })
    expect(resolveOpenAiApiKeyFromCodex()).toBe('sk-cli')
  })
})

function jsonResponse(obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } })
}
