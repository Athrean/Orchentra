import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { profileFor } from '@orchentra/cli-core'
import { discoverModels } from '../src/models/discover'
import { saveCredential } from '../src/credential-store'
import { CODEX_CHATGPT_SOURCE } from '../src/openai/codex-oauth'

const ENV_KEYS = [
  'CODEX_HOME',
  'XDG_CONFIG_HOME',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ORCHENTRA_NO_CLAUDE_CODE_IMPORT',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_OAUTH_TOKEN',
  'ANTIGRAVITY_OAUTH_TOKEN',
  'ZEN_API_KEY',
  'XAI_API_KEY',
  'OPENROUTER_API_KEY',
  'DASHSCOPE_API_KEY',
  'OLLAMA_BASE_URL',
] as const

describe('discoverModels', () => {
  let tempDir: string
  let savedEnv: Record<string, string | undefined>

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'orchentra-discover-'))
    savedEnv = {}
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k]
      delete process.env[k]
    }
    process.env['XDG_CONFIG_HOME'] = tempDir
    process.env['ORCHENTRA_NO_CLAUDE_CODE_IMPORT'] = '1'
  })

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('discovers Anthropic models via API key sorted newest first', async () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test'
    let seenHeaders: Record<string, string> = {}
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      seenHeaders = (init?.headers ?? {}) as Record<string, string>
      return new Response(
        JSON.stringify({
          data: [
            { id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5', created_at: '2026-08-01T00:00:00Z' },
            { id: 'claude-opus-6', display_name: 'Claude Opus 6', created_at: '2026-12-01T00:00:00Z' },
            { id: 'not-a-claude-model', display_name: 'Ignored', created_at: '2026-12-10T00:00:00Z' },
          ],
        }),
        { status: 200 },
      )
    }) as typeof fetch

    const results = await discoverModels({ fetchImpl: fakeFetch, providers: ['Anthropic'] })
    expect(results).toHaveLength(1)
    expect(results[0]!.ok).toBe(true)
    expect(seenHeaders['x-api-key']).toBe('sk-ant-test')
    expect(results[0]!.models.map((m) => m.id)).toEqual(['claude-opus-6', 'claude-sonnet-5'])
    expect(results[0]!.models[0]!.label).toBe('Claude Opus 6')
  })

  test('discovers Anthropic models via OAuth bearer with oauth beta header', async () => {
    process.env['ANTHROPIC_AUTH_TOKEN'] = 'sk-ant-oat01-token'
    let seenHeaders: Record<string, string> = {}
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      seenHeaders = (init?.headers ?? {}) as Record<string, string>
      return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-6', display_name: 'Sonnet 6' }] }), {
        status: 200,
      })
    }) as typeof fetch

    const results = await discoverModels({ fetchImpl: fakeFetch, providers: ['Anthropic'] })
    expect(results[0]!.ok).toBe(true)
    expect(seenHeaders['authorization']).toBe('Bearer sk-ant-oat01-token')
    expect(seenHeaders['anthropic-beta']).toContain('oauth-2025-04-20')
    expect(results[0]!.models[0]!.id).toBe('claude-sonnet-6')
  })

  test('discovers OpenAI Codex subscription models and skips hidden entries', async () => {
    saveCredential('openai', {
      accessToken: 'codex-jwt',
      expiresAt: Date.now() + 600_000,
      extra: { source: CODEX_CHATGPT_SOURCE, account_id: 'acct_123' },
    })

    let seenUrl = ''
    let seenHeaders: Record<string, string> = {}
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url)
      seenHeaders = (init?.headers ?? {}) as Record<string, string>
      return new Response(
        JSON.stringify({
          models: [
            {
              slug: 'gpt-6.5-nova',
              context_window: 321000,
              display_name: 'GPT-6.5 Nova',
              description: 'Flagship coding',
              visibility: 'list',
            },
            { slug: 'gpt-internal', display_name: 'Internal', visibility: 'hide' },
            { slug: 'gpt-unsupported', display_name: 'No API', supported_in_api: false },
          ],
        }),
        { status: 200 },
      )
    }) as typeof fetch

    const results = await discoverModels({ fetchImpl: fakeFetch, providers: ['OpenAI'] })
    expect(seenUrl).toBe('https://chatgpt.com/backend-api/codex/models?client_version=99.0.0')
    expect(seenHeaders['chatgpt-account-id']).toBe('acct_123')
    expect(results[0]!.ok).toBe(true)
    expect(results[0]!.models.map((m) => m.id)).toEqual(['gpt-6.5-nova'])
    expect(results[0]!.models[0]!.contextWindowTokens).toBe(321000)
    expect(results[0]!.models[0]!.hint).toBe('Flagship coding')
  })

  test('discovers OpenAI API-key models and filters out non-chat models', async () => {
    process.env['OPENAI_API_KEY'] = 'sk-openai-test'
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'gpt-6.2', created: 1790000000 },
            { id: 'o4-mini', created: 1780000000 },
            { id: 'text-embedding-3-large', created: 1795000000 },
            { id: 'whisper-1', created: 1795000000 },
            { id: 'dall-e-3', created: 1795000000 },
          ],
        }),
        { status: 200 },
      )) as typeof fetch

    const results = await discoverModels({ fetchImpl: fakeFetch, providers: ['OpenAI'] })
    expect(results[0]!.ok).toBe(true)
    expect(results[0]!.models.map((m) => m.id)).toEqual(['gpt-6.2', 'o4-mini'])
  })

  test('discovers Antigravity models via Code Assist fetchAvailableModels with antigravity/ prefix', async () => {
    process.env['ANTIGRAVITY_OAUTH_TOKEN'] = 'ya29.antigravity'
    let seenUrl = ''
    let seenHeaders: Record<string, string> = {}
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url)
      seenHeaders = (init?.headers ?? {}) as Record<string, string>
      return new Response(
        JSON.stringify({
          imageGenerationModelIds: ['gemini-nano-banana-3'],
          deprecatedModelIds: { 'old-model': { newModelId: 'gemini-4-neon-high' } },
          agentModelSorts: [
            {
              displayName: 'Recommended',
              groups: [{ modelIds: ['gemini-4-neon-high', 'gemini-helium-high'] }],
            },
          ],
          models: {
            'gemini-2.5-flash': { displayName: 'Gemini 3.5 Flash Lite', recommended: true },
            'gemini-3.5-flash-lite': { displayName: 'Gemini 3.5 Flash Lite', recommended: true },
            tab_flash_lite_preview: { model: 'MODEL_PLACEHOLDER_M19' },
            'gemini-nano-banana-3': { displayName: 'Nano Banana 3' },
            'old-model': { displayName: 'Old Model', recommended: true },
            'gemini-helium-tiered-high': { displayName: 'Gemini Helium (High)', recommended: true },
            'gemini-helium-high': { displayName: 'Gemini Helium (High)', recommended: true },
            'gemini-4-neon-high': { displayName: 'Gemini Neon (High)', recommended: true },
            'internal-debug': { displayName: 'Internal', isInternal: true },
            'text-embedding-004': { displayName: 'Embedding' },
          },
        }),
        { status: 200 },
      )
    }) as typeof fetch

    const results = await discoverModels({ fetchImpl: fakeFetch, providers: ['Antigravity'] })
    expect(seenUrl).toContain('v1internal:fetchAvailableModels')
    expect(seenHeaders['User-Agent']).toBe('antigravity/cli/99.0.0')
    expect(results[0]!.ok).toBe(true)
    expect(results[0]!.models).toEqual([
      {
        id: 'antigravity/gemini-4-neon-high',
        label: 'Gemini Neon (High)',
        provider: 'Antigravity',
        hint: 'recommended',
      },
      {
        id: 'antigravity/gemini-helium-high',
        label: 'Gemini Helium (High)',
        provider: 'Antigravity',
        hint: 'recommended',
      },
      {
        id: 'antigravity/gemini-3.5-flash-lite',
        label: 'Gemini 3.5 Flash Lite',
        provider: 'Antigravity',
        hint: 'recommended',
      },
    ])
  })

  test('discovers opencode Go and Zen models publicly with routing prefixes and Free tags', async () => {
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (headers['Authorization']) {
        return new Response(JSON.stringify({ error: { message: 'Invalid credential' } }), { status: 401 })
      }
      const u = String(url)
      if (u.includes('/zen/go/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'kimi-k4', name: 'Kimi K4' }] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          data: [
            { id: 'nemotron-4-free', name: 'Nemotron 4' },
            { id: 'glm-6', name: 'GLM 6' },
          ],
        }),
        { status: 200 },
      )
    }) as typeof fetch

    const results = await discoverModels({ fetchImpl: fakeFetch, providers: ['opencode Go', 'opencode Zen'] })
    const go = results.find((r) => r.provider === 'opencode Go')!
    const zen = results.find((r) => r.provider === 'opencode Zen')!
    expect(go.models).toEqual([{ id: 'go/kimi-k4', label: 'Kimi K4', provider: 'opencode Go' }])
    expect(zen.models).toEqual([
      { id: 'zen/nemotron-4-free', label: 'Nemotron 4', provider: 'opencode Zen', tag: 'Free' },
      { id: 'zen/glm-6', label: 'GLM 6', provider: 'opencode Zen' },
    ])
  })

  test('discovers Google Gemini API models supporting generateContent', async () => {
    process.env['GEMINI_API_KEY'] = 'AIza-test'
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-4.0-pro-preview',
              displayName: 'Gemini 4.0 Pro',
              supportedGenerationMethods: ['generateContent'],
            },
            {
              name: 'models/gemini-embedding-001',
              displayName: 'Embedding',
              supportedGenerationMethods: ['embedContent'],
            },
          ],
        }),
        { status: 200 },
      )) as typeof fetch

    const results = await discoverModels({ fetchImpl: fakeFetch, providers: ['Google'] })
    expect(results[0]!.ok).toBe(true)
    expect(results[0]!.models).toEqual([{ id: 'gemini-4.0-pro-preview', label: 'Gemini 4.0 Pro', provider: 'Google' }])
  })

  test('discovers xAI, OpenRouter, DashScope, and Local Ollama models and isolates failures', async () => {
    process.env['XAI_API_KEY'] = 'xai-key'
    process.env['OPENROUTER_API_KEY'] = 'or-key'
    process.env['DASHSCOPE_API_KEY'] = 'ds-key'

    const fakeFetch = (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.includes('api.x.ai')) {
        return new Response(JSON.stringify({ data: [{ id: 'grok-5', created: 1800000000 }] }), { status: 200 })
      }
      if (u.includes('openrouter.ai')) {
        return new Response('rate limited', { status: 429 })
      }
      if (u.includes('dashscope')) {
        return new Response(JSON.stringify({ data: [{ id: 'qwen4-max', created: 1800000000 }] }), { status: 200 })
      }
      if (u.includes('localhost:11434')) {
        return new Response(JSON.stringify({ data: [{ id: 'qwen3.6:32b' }] }), { status: 200 })
      }
      return new Response('', { status: 404 })
    }) as typeof fetch

    const results = await discoverModels({
      fetchImpl: fakeFetch,
      providers: ['xAI', 'OpenRouter', 'DashScope', 'Local'],
    })
    expect(results.find((r) => r.provider === 'xAI')?.models.map((m) => m.id)).toEqual(['grok-5'])
    expect(results.find((r) => r.provider === 'OpenRouter')?.ok).toBe(false)
    expect(results.find((r) => r.provider === 'OpenRouter')?.error).toContain('429')
    expect(results.find((r) => r.provider === 'DashScope')?.models.map((m) => m.id)).toEqual(['qwen4-max'])
    expect(results.find((r) => r.provider === 'Local')?.models.map((m) => m.id)).toEqual(['ollama/qwen3.6:32b'])
  })

  test('every discovered id routes back to the provider that listed it', async () => {
    for (const k of ['ANTHROPIC', 'OPENAI', 'GEMINI', 'XAI', 'OPENROUTER', 'DASHSCOPE']) {
      process.env[`${k}_API_KEY`] = 'fake'
    }
    process.env['ANTIGRAVITY_OAUTH_TOKEN'] = 'fake'
    const tricky = [
      'go/example',
      'zen/foo',
      'antigravity/bar',
      'ollama/baz',
      'codex/example',
      'acme+labs/chat',
      'a*b/chat',
      'openai/gpt-7',
      'claude-7',
      'claude-openai',
      'gpt-7',
      'gpt/x',
      'grok-7',
      'grok/x',
      'grok-openai',
      'qwen-7',
      'qwen/x',
      'qwen-xai',
      'gemini-7',
      'gemini/x',
      'gemini-qwen',
      'plain',
    ]
    const fetchImpl = (async (url: string | URL | Request) => {
      const google = String(url).includes('generativelanguage')
      const models = google ? tricky.map((id) => ({ name: `models/${id}` })) : tricky.map((id) => ({ id }))
      return new Response(JSON.stringify({ data: models, models }), { status: 200 })
    }) as typeof fetch

    const routes: Record<string, string> = {
      Anthropic: 'anthropic',
      OpenAI: 'openai',
      Antigravity: 'antigravity',
      'opencode Go': 'zen-go',
      'opencode Zen': 'zen',
      Google: 'gemini',
      xAI: 'xai',
      OpenRouter: 'openrouter',
      DashScope: 'dashscope',
      Local: 'local',
    }
    const results = await discoverModels({ fetchImpl })
    expect(results.map((r) => r.provider).sort()).toEqual(Object.keys(routes).sort())
    for (const { provider, models } of results) {
      expect(models.length).toBeGreaterThan(0)
      const misrouted = models.filter((m) => profileFor(m.id).provider !== routes[provider]).map((m) => m.id)
      expect({ provider, misrouted }).toEqual({ provider, misrouted: [] })
    }
    const ids = (provider: string): string[] => results.find((r) => r.provider === provider)!.models.map((m) => m.id)
    expect(ids('OpenAI')).toContain('codex/example')
    expect(ids('OpenRouter')).toContain('acme+labs/chat')
    expect(ids('OpenRouter')).not.toContain('go/example')
    expect(ids('opencode Go')).toContain('go/go/example')
  })
})
