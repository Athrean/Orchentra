import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getModelCatalog,
  isModelCacheStale,
  loadModelCache,
  mergeCatalog,
  refreshModelCatalog,
  resolveLiveModelAlias,
  resolveSignInDefaultModel,
  saveModelCache,
} from '../src/model-catalog-cache'
import { humanizeModelId, MODEL_CATALOG, registerDynamicModelLabels } from '../src/model-catalog'
import { resolveModelAlias } from '../src/provider-factory'

const ENV_KEYS = [
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'ORCHENTRA_OFFLINE',
  'ORCHENTRA_NO_CLAUDE_CODE_IMPORT',
  'ANTHROPIC_API_KEY',
  'XAI_API_KEY',
] as const

describe('dynamic model catalog & cache', () => {
  let tempDir: string
  let savedEnv: Record<string, string | undefined>

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'orchentra-catalog-'))
    savedEnv = {}
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k]
      delete process.env[k]
    }
    process.env['XDG_CACHE_HOME'] = join(tempDir, 'cache')
    process.env['XDG_CONFIG_HOME'] = join(tempDir, 'config')
    process.env['ORCHENTRA_NO_CLAUDE_CODE_IMPORT'] = '1'
    registerDynamicModelLabels([])
  })

  afterEach(() => {
    registerDynamicModelLabels([])
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('mergeCatalog replaces live provider sections and preserves fallback for others', () => {
    const merged = mergeCatalog(MODEL_CATALOG, {
      version: 1,
      updatedAt: Date.now(),
      providers: {
        Anthropic: {
          fetchedAt: Date.now(),
          models: [
            { id: 'claude-sonnet-6', label: 'Sonnet 6', provider: 'Anthropic' },
            { id: 'claude-opus-6', label: 'Opus 6', provider: 'Anthropic' },
          ],
        },
        Local: {
          fetchedAt: Date.now(),
          models: [{ id: 'ollama/qwen4:32b', label: 'qwen4:32b', provider: 'Local' }],
        },
      },
    })

    const anthropic = merged.filter((m) => m.provider === 'Anthropic')
    expect(anthropic.map((m) => m.id)).toEqual(['claude-sonnet-6', 'claude-opus-6'])
    // Uncached providers keep fallback rows.
    expect(merged.some((m) => m.provider === 'OpenAI')).toBe(true)
    // Extra discovered sections (Local) are appended.
    expect(merged.filter((m) => m.provider === 'Local').map((m) => m.id)).toEqual(['ollama/qwen4:32b'])
  })

  test('refreshModelCatalog persists cache, humanizes new ids, and skips network while fresh', async () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-live'
    let calls = 0
    const fakeFetch = (async () => {
      calls += 1
      return new Response(
        JSON.stringify({
          data: [
            { id: 'claude-opus-6', display_name: 'Claude Opus 6', created_at: '2026-12-20T00:00:00Z' },
            { id: 'claude-sonnet-6', display_name: 'Claude Sonnet 6', created_at: '2026-12-15T00:00:00Z' },
          ],
        }),
        { status: 200 },
      )
    }) as typeof fetch

    const first = await refreshModelCatalog({ fetchImpl: fakeFetch, providers: ['Anthropic'] })
    expect(first.fromCache).toBe(false)
    expect(calls).toBe(1)
    expect(humanizeModelId('claude-opus-6')).toBe('Claude Opus 6')
    expect(loadModelCache()?.providers['Anthropic']?.models.map((m) => m.id)).toEqual([
      'claude-opus-6',
      'claude-sonnet-6',
    ])

    // Fresh cache returns without calling fetch again.
    const second = await refreshModelCatalog({ fetchImpl: fakeFetch })
    expect(second.fromCache).toBe(true)
    expect(calls).toBe(1)
    expect(isModelCacheStale(loadModelCache())).toBe(false)
  })

  test('resolveSignInDefaultModel and resolveModelAlias prefer live discovered models when cached', () => {
    saveModelCache({
      version: 1,
      updatedAt: Date.now(),
      providers: {
        Anthropic: {
          fetchedAt: Date.now(),
          models: [
            { id: 'claude-opus-6', label: 'Opus 6', provider: 'Anthropic' },
            { id: 'claude-sonnet-6', label: 'Sonnet 6', provider: 'Anthropic' },
          ],
        },
        xAI: {
          fetchedAt: Date.now(),
          models: [{ id: 'grok-5', label: 'Grok 5', provider: 'xAI' }],
        },
      },
    })

    // Anthropic sign-in prefers newest Sonnet; xAI picks newest Grok.
    expect(resolveSignInDefaultModel('anthropic')).toBe('claude-sonnet-6')
    expect(resolveSignInDefaultModel('xai')).toBe('grok-5')
    // Uncached provider still falls back cleanly.
    expect(resolveSignInDefaultModel('codex')).toBe('gpt-5.6-sol')

    // Built-in aliases resolve dynamically against live cache; user aliases still win.
    expect(resolveLiveModelAlias('sonnet')).toBe('claude-sonnet-6')
    expect(resolveModelAlias('opus')).toBe('claude-opus-6')
    expect(resolveModelAlias('grok')).toBe('grok-5')
    expect(resolveModelAlias('opus', { opus: 'my-custom-opus' })).toBe('my-custom-opus')
    expect(getModelCatalog().some((m) => m.id === 'claude-opus-6')).toBe(true)
  })
})
