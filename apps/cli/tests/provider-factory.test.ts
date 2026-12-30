import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexBackendProvider, OpenAiCompatProvider, ResponsesProvider, saveCredential } from '@orchentra/cli-api'

import { createProvider, resolveModelAlias, thinkingTokenBudgetForEffort } from '../src/provider-factory'

describe('provider factory', () => {
  let cacheDir: string
  let prevCacheHome: string | undefined

  beforeEach(() => {
    cacheDir = mkdtempSync(join(tmpdir(), 'orchentra-pf-cache-'))
    prevCacheHome = process.env['XDG_CACHE_HOME']
    process.env['XDG_CACHE_HOME'] = cacheDir
  })

  afterEach(() => {
    if (prevCacheHome === undefined) delete process.env['XDG_CACHE_HOME']
    else process.env['XDG_CACHE_HOME'] = prevCacheHome
    rmSync(cacheDir, { recursive: true, force: true })
  })

  test.each([
    ['opus', 'claude-opus-5', 'anthropic'],
    ['fable', 'claude-fable-5-1', 'anthropic'],
    ['gpt-5.5', 'gpt-5.5', 'openai'],
    ['grok', 'grok-4.3', 'xai'],
    ['qwen-max', 'qwen-max', 'dashscope'],
    ['qwen', 'qwen/qwen3.6-35b-a3b', 'openrouter'],
    // Bare `gemini-*` is the public API; Antigravity's overlapping ids sit
    // behind the prefix and route to its own host.
    ['gemini-pro', 'antigravity/gemini-3.1-pro-low', 'antigravity'],
    ['gemini-3.1-pro-preview', 'gemini-3.1-pro-preview', 'gemini'],
    ['antigravity/claude-sonnet-4-6', 'antigravity/claude-sonnet-4-6', 'antigravity'],
    // Same opencode key, two hosts: `go/` bills the flat plan, `zen/` credits.
    ['go', 'go/omen-alpha', 'zen-go'],
    ['go/qwen3.8-flash', 'go/qwen3.8-flash', 'zen-go'],
    ['zen', 'zen/muse-spark-1.3-contributor-free', 'zen'],
    ['glm', 'z-ai/glm-5.2', 'openrouter'],
    ['mistral', 'mistralai/mistral-medium-3-5', 'openrouter'],
    ['deepseek', 'deepseek/deepseek-v4-pro', 'openrouter'],
    ['gpt-oss', 'openai/gpt-oss-120b', 'openrouter'],
    ['gpt-oss-local', 'ollama/gpt-oss:120b', 'local'],
    ['ollama/llama3', 'ollama/llama3', 'local'],
    ['ollama/qwen2.5-coder:7b', 'ollama/qwen2.5-coder:7b', 'local'],
    ['openai/gpt-oss-120b', 'openai/gpt-oss-120b', 'openrouter'],
    ['z-ai/glm-5.2', 'z-ai/glm-5.2', 'openrouter'],
  ])('resolves %s to model %s on %s', (raw, expectedModel, expectedProviderName) => {
    const model = resolveModelAlias(raw)
    const resolved = createProvider(model)

    expect(model).toBe(expectedModel)
    expect(resolved.providerName).toBe(expectedProviderName)
  })

  describe('OpenAI endpoints', () => {
    const keys = ['CODEX_HOME', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'XDG_CONFIG_HOME'] as const
    const saved = new Map<string, string | undefined>()

    beforeEach(() => {
      for (const key of keys) saved.set(key, process.env[key])
      delete process.env['CODEX_HOME']
      process.env['XDG_CONFIG_HOME'] = cacheDir
      process.env['OPENAI_API_KEY'] = 'test-key'
      delete process.env['OPENAI_BASE_URL']
    })

    afterEach(() => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })

    test.each(['gpt-6.3-astra', 'gpt-5', 'gpt-5.5', 'codex/mini', 'o3'])('%s uses Responses by default', (model) => {
      expect(createProvider(model).provider).toBeInstanceOf(ResponsesProvider)
    })

    test.each(['', '   ', 'https://api.openai.com/v1/'])('uses Responses with OpenAI base URL "%s"', (url) => {
      process.env['OPENAI_BASE_URL'] = url
      expect(createProvider('gpt-6.3-astra').provider).toBeInstanceOf(ResponsesProvider)
    })

    test.each(['http://127.0.0.1:8080/v1', 'https://api.openai.com.example.test/v1', 'invalid'])(
      'keeps chat completions for custom base URL %s',
      (url) => {
        process.env['OPENAI_BASE_URL'] = url
        expect(createProvider('gpt-6.3-astra').provider).toBeInstanceOf(OpenAiCompatProvider)
      },
    )

    test('keeps older chat models and OpenRouter on chat completions', () => {
      expect(createProvider('gpt-4o').provider).toBeInstanceOf(OpenAiCompatProvider)
      expect(createProvider('openai/gpt-6.3-astra').provider).toBeInstanceOf(OpenAiCompatProvider)
    })

    test.each(['', '   '])('chat completions uses the stored key and default URL for blank env "%s"', async (blank) => {
      process.env['OPENAI_API_KEY'] = blank
      process.env['OPENAI_BASE_URL'] = blank
      saveCredential('openai', { apiKey: 'saved-key' })
      const originalFetch = globalThis.fetch
      const calls: unknown[] = []
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        calls.push([url, new Headers(init.headers).get('Authorization')])
        return new Response('data: [DONE]\n\n')
      }) as typeof fetch
      try {
        const model = 'gpt-4o'
        await Array.fromAsync(
          createProvider(model).provider.stream({
            model,
            systemStatic: '',
            systemDynamic: '',
            messages: [{ role: 'user', content: 'hello' }],
            tools: [],
            maxOutputTokens: 1024,
          }),
        )
        expect(calls).toEqual([['https://api.openai.com/v1/chat/completions', 'Bearer saved-key']])
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('a ChatGPT login selects the Codex backend unless an explicit key wins', () => {
      saveCredential('openai', { accessToken: 'test-token', extra: { source: 'codex-chatgpt' } })
      expect(createProvider('gpt-6.3-astra').provider).toBeInstanceOf(ResponsesProvider)
      process.env['OPENAI_API_KEY'] = '   '
      expect(createProvider('gpt-6.3-astra').provider).toBeInstanceOf(CodexBackendProvider)
      delete process.env['OPENAI_API_KEY']
      expect(createProvider('gpt-6.3-astra').provider).toBeInstanceOf(CodexBackendProvider)
    })
  })

  test('user aliases win over builtin aliases', () => {
    expect(resolveModelAlias('opus', { opus: 'custom-opus' })).toBe('custom-opus')
  })

  test('maps effort tiers to provider thinking budgets', () => {
    expect(thinkingTokenBudgetForEffort('low')).toBe(1024)
    expect(thinkingTokenBudgetForEffort('medium')).toBe(4096)
    expect(thinkingTokenBudgetForEffort('high')).toBe(8192)
    expect(thinkingTokenBudgetForEffort('xhigh')).toBe(16384)
    expect(thinkingTokenBudgetForEffort('max')).toBe(32768)
  })
})
