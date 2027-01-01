import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getModelCatalog,
  isModelCacheStale,
  loadModelCache,
  mergeCatalog,
  modelCachePath,
  refreshModelCatalog,
  resolveLiveModelAlias,
  resolveSignInDefaultModel,
  saveModelCache,
  type CachedProviderModels,
} from '../src/model-catalog-cache'
import { contextWindowForModel, humanizeModelId, MODEL_CATALOG, registerDynamicModelLabels } from '../src/model-catalog'
import { profileFor } from '@orchentra/cli-core'
import { createProvider, resolveModelAlias } from '../src/provider-factory'

const ENV_KEYS = [
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'ORCHENTRA_OFFLINE',
  'ORCHENTRA_NO_CLAUDE_CODE_IMPORT',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'DASHSCOPE_API_KEY',
  'XAI_API_KEY',
  'OPENROUTER_API_KEY',
  'ZEN_API_KEY',
] as const

/** A model-list endpoint that answers with `ids` once `release` is called. */
function heldFetch(ids: readonly string[]): { fetchImpl: typeof fetch; release: () => void } {
  let release = (): void => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  const fetchImpl = (async () => {
    await held
    return new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { status: 200 })
  }) as unknown as typeof fetch
  return { fetchImpl, release }
}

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

  test('cached context limits follow the selected route and clear on catalog replacement', async () => {
    saveModelCache({
      version: 1,
      updatedAt: Date.now(),
      providers: {
        Anthropic: {
          fetchedAt: Date.now(),
          models: [
            { id: 'claude-sonnet-6', label: 'Sonnet 6', provider: 'Anthropic', contextWindowTokens: 64000 },
            { id: 'claude-opus-6', label: 'Opus 6', provider: 'Anthropic', contextWindowTokens: -1 },
          ],
        },
      },
    })
    process.env['ORCHENTRA_OFFLINE'] = '1'
    await refreshModelCatalog()
    expect(contextWindowForModel('claude-sonnet-6')).toBe(64000)
    expect(contextWindowForModel('claude-opus-6')).toBe(200000)
    expect(contextWindowForModel('antigravity/claude-sonnet-6')).toBe(200000)
    registerDynamicModelLabels([])
    expect(contextWindowForModel('claude-sonnet-6')).toBe(200000)
  })

  test('wire names supply routed aliases but routed ids never supply bare aliases', () => {
    for (const [provider, prefix, wire] of [
      ['opencode Go', 'go', 'omen-alpha'],
      ['opencode Zen', 'zen', 'nemotron-3-ultra-free'],
      ['Antigravity', 'antigravity', 'gemini-3.6-flash-high'],
      ['Local', 'ollama', 'qwen3.6:35b'],
    ] as const) {
      const routed = `${prefix}/${wire}`
      const metadata = { label: 'Example', provider, contextWindowTokens: 64000 }
      registerDynamicModelLabels([{ ...metadata, id: routed }])
      expect(contextWindowForModel(wire)).toBe(200000)
      expect(humanizeModelId(wire)).toBe(wire)
      registerDynamicModelLabels([{ ...metadata, id: wire }])
      expect(contextWindowForModel(routed)).toBe(64000)
      expect(contextWindowForModel(`other/${wire}`)).toBe(200000)
    }
    registerDynamicModelLabels([])
    expect(contextWindowForModel('ollama/qwen3.6:35b')).toBe(200000)
  })

  test('bare Grok routes to xAI and cannot inherit a Go limit without an xAI catalog row', () => {
    const id = 'go/grok-4.5'
    registerDynamicModelLabels([{ id, label: 'Grok 4.5', provider: 'opencode Go', contextWindowTokens: 64000 }])
    expect(profileFor(id).provider).toBe('zen-go')
    expect(profileFor('grok-4.5').provider).toBe('xai')
    expect(contextWindowForModel(id)).toBe(64000)
    expect(contextWindowForModel('grok-4.5')).toBe(200000)
  })

  test('exact ids win and gateway limits stay isolated across refreshes', () => {
    const go = { id: 'go/shared', label: 'Go', provider: 'opencode Go', contextWindowTokens: 64000 }
    const zen = { id: 'zen/shared', label: 'Zen', provider: 'opencode Zen', contextWindowTokens: 32000 }
    registerDynamicModelLabels([go, zen])
    expect(contextWindowForModel('shared')).toBe(200000)
    expect(contextWindowForModel(go.id)).toBe(64000)
    expect(contextWindowForModel(zen.id)).toBe(32000)
    registerDynamicModelLabels([
      { id: 'shared', provider: 'Anthropic', label: 'Direct', contextWindowTokens: 8000 },
      go,
    ])
    expect(contextWindowForModel('shared')).toBe(8000)
    registerDynamicModelLabels([zen])
    expect(contextWindowForModel('shared')).toBe(200000)
    expect(contextWindowForModel(go.id)).toBe(200000)
  })

  test('shared bare ids retain separate route limits even when one is missing', () => {
    const go = { id: 'shared', label: 'Go', provider: 'opencode Go', contextWindowTokens: 64000 }
    const zen = { id: 'shared', label: 'Zen', provider: 'opencode Zen' }
    for (const [other, expectedZen] of [
      [zen, 200000],
      [{ ...zen, contextWindowTokens: 32000 }, 32000],
      [{ ...zen, provider: 'Anthropic', contextWindowTokens: 8000 }, 200000],
    ] as const) {
      for (const rows of [
        [go, other],
        [other, go],
      ]) {
        registerDynamicModelLabels(rows)
        expect(contextWindowForModel('shared')).toBe(200000)
        expect(contextWindowForModel('go/shared')).toBe(64000)
        expect(contextWindowForModel('zen/shared')).toBe(expectedZen)
      }
    }
  })

  test('identical rows agree but conflicting duplicates invalidate both names', () => {
    const go = { id: 'go/omen-alpha', label: 'Omen Alpha', provider: 'opencode Go', contextWindowTokens: 64000 }
    for (const contextWindowTokens of [64000, 32000, 0, undefined]) {
      const duplicate = { ...go, contextWindowTokens }
      for (const rows of [
        [go, duplicate],
        [duplicate, go],
      ]) {
        registerDynamicModelLabels(rows)
        const expected = contextWindowTokens === 64000 ? 64000 : 200000
        expect(contextWindowForModel(go.id)).toBe(expected)
        expect(contextWindowForModel('omen-alpha')).toBe(200000)
        registerDynamicModelLabels(rows.map((row) => ({ ...row, id: 'omen-alpha' })))
        expect(contextWindowForModel(go.id)).toBe(expected)
      }
    }
  })

  test('nested local wire names are preserved when adding the route prefix', () => {
    const wire = 'hf.co/user/model'
    const local = { label: 'Local model', provider: 'Local', contextWindowTokens: 8192 }
    for (const id of [wire, `ollama/${wire}`]) {
      registerDynamicModelLabels([{ ...local, id }])
      expect(contextWindowForModel(wire)).toBe(id === wire ? 8192 : 200000)
      expect(contextWindowForModel(`ollama/${wire}`)).toBe(8192)
      expect(contextWindowForModel('model')).toBe(200000)
    }
  })

  test('invalid limits never supply an alias or borrow another route’s context', () => {
    const go = { id: 'go/shared', label: 'Go', provider: 'opencode Go', contextWindowTokens: 64000 }
    for (const contextWindowTokens of [undefined, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = { id: 'zen/shared', label: 'Zen', provider: 'opencode Zen', contextWindowTokens }
      registerDynamicModelLabels([invalid])
      expect(contextWindowForModel('shared')).toBe(200000)
      registerDynamicModelLabels([go, invalid])
      expect(contextWindowForModel('shared')).toBe(200000)
      registerDynamicModelLabels([go, { ...invalid, id: 'shared' }])
      expect(contextWindowForModel('shared')).toBe(200000)
    }
  })

  test('vendor ids and mismatched provider prefixes are not wire aliases', () => {
    registerDynamicModelLabels([
      { id: 'openai/gpt-7', provider: 'OpenRouter', label: 'GPT', contextWindowTokens: 64000 },
      { id: 'go/example', provider: 'opencode Zen', label: 'Example', contextWindowTokens: 32000 },
    ])
    expect(contextWindowForModel('gpt-7')).toBe(200000)
    expect(contextWindowForModel('example')).toBe(200000)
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

  test('a slow refresh keeps the models another provider cached meanwhile', async () => {
    process.env['ZEN_API_KEY'] = 'fake'
    process.env['OPENROUTER_API_KEY'] = 'fake'
    const go = heldFetch(['kimi-k3'])
    const openRouter = heldFetch(['meta-llama/llama-3.3-70b-instruct'])

    const slow = refreshModelCatalog({ fetchImpl: go.fetchImpl, providers: ['opencode Go'] })
    openRouter.release()
    await refreshModelCatalog({ fetchImpl: openRouter.fetchImpl, providers: ['OpenRouter'] })
    expect(Object.keys(loadModelCache()?.providers ?? {})).toEqual(['OpenRouter'])
    go.release()
    const { catalog } = await slow

    expect(Object.keys(loadModelCache()?.providers ?? {}).sort()).toEqual(['OpenRouter', 'opencode Go'])
    expect(catalog.some((m) => m.id === 'meta-llama/llama-3.3-70b-instruct')).toBe(true)
    // The discovered id reaches OpenRouter from both the picker and the sign-in default.
    expect(resolveSignInDefaultModel('openrouter')).toBe('meta-llama/llama-3.3-70b-instruct')
    expect(createProvider('meta-llama/llama-3.3-70b-instruct').providerName).toBe('openrouter')
  })

  test('the refresh that started last wins for one provider, whichever finishes first', async () => {
    process.env['XAI_API_KEY'] = 'fake'
    const cached = (): string[] | undefined => loadModelCache()?.providers['xAI']?.models.map((m) => m.id)

    for (const finishFirst of ['newer', 'older'] as const) {
      const older = heldFetch([`grok-old-${finishFirst}`])
      const newer = heldFetch([`grok-new-${finishFirst}`])
      const runs = {
        older: refreshModelCatalog({ fetchImpl: older.fetchImpl, providers: ['xAI'] }),
        newer: refreshModelCatalog({ fetchImpl: newer.fetchImpl, providers: ['xAI'] }),
      }
      const holds = { older, newer }
      const finishLast = finishFirst === 'newer' ? 'older' : 'newer'
      holds[finishFirst].release()
      await runs[finishFirst]
      holds[finishLast].release()
      const last = await runs[finishLast]

      expect(cached()).toEqual([`grok-new-${finishFirst}`])
      expect(last.catalog.filter((m) => m.provider === 'xAI').map((m) => m.id)).toEqual([`grok-new-${finishFirst}`])
    }
  })

  test('a cache entry stamped in the future does not block refreshes', async () => {
    process.env['XAI_API_KEY'] = 'fake'
    const future = Date.now() + 86_400_000
    saveModelCache({
      version: 1,
      updatedAt: future,
      providers: { xAI: { fetchedAt: future, models: [{ id: 'grok-4', label: 'Grok 4', provider: 'xAI' }] } },
    })
    const live = heldFetch(['grok-5'])
    live.release()
    await refreshModelCatalog({ fetchImpl: live.fetchImpl, providers: ['xAI'] })
    expect(loadModelCache()?.providers['xAI']?.models.map((m) => m.id)).toEqual(['grok-5'])
  })

  test('a cache stamped in the future is stale, so the default refresh replaces it', async () => {
    process.env['XAI_API_KEY'] = 'fake'
    const future = Date.now() + 86_400_000
    saveModelCache({
      version: 1,
      updatedAt: future,
      providers: { xAI: { fetchedAt: future, models: [{ id: 'grok-4', label: 'Grok 4', provider: 'xAI' }] } },
    })
    const live = heldFetch(['grok-5'])
    live.release()

    expect((await refreshModelCatalog({ fetchImpl: live.fetchImpl })).fromCache).toBe(false)
    expect(loadModelCache()?.providers['xAI']?.models.map((m) => m.id)).toEqual(['grok-5'])
    expect(loadModelCache()!.updatedAt).toBeLessThanOrEqual(Date.now())
  })

  test('ids an older cache filed under the wrong provider are never offered', () => {
    const entry = (provider: string, ids: string[]): CachedProviderModels => ({
      fetchedAt: Date.now(),
      models: ids.map((id) => ({ id, label: id, provider })),
    })
    saveModelCache({
      version: 1,
      updatedAt: Date.now(),
      providers: {
        OpenRouter: entry('OpenRouter', ['go/example', 'acme+labs/chat', 'codex/example']),
        OpenAI: entry('OpenAI', ['openai/gpt-7', 'codex/example']),
        xAI: entry('xAI', ['zen/foo']),
      },
    })
    const ids = (provider: string): string[] =>
      getModelCatalog()
        .filter((m) => m.provider === provider)
        .map((m) => m.id)

    expect(ids('OpenRouter')).toEqual(['acme+labs/chat'])
    expect(ids('OpenAI')).toEqual(['codex/example'])
    expect(resolveSignInDefaultModel('openrouter')).toBe('acme+labs/chat')
    expect(profileFor('codex/example').provider).toBe('openai')
    // Nothing usable is left, so the curated rows and default stand in.
    expect(ids('xAI')).toEqual(MODEL_CATALOG.filter((m) => m.provider === 'xAI').map((m) => m.id))
    expect(profileFor(resolveSignInDefaultModel('xai')!).provider).toBe('xai')
  })

  test('a discovered id that is also a shorthand still reaches the provider that listed it', async () => {
    const cases = [
      { section: 'OpenAI', env: 'OPENAI_API_KEY', id: 'gpt-oss', route: 'openai', shorthand: 'openai/gpt-oss-120b' },
      {
        section: 'Google',
        env: 'GEMINI_API_KEY',
        id: 'gemini-pro',
        route: 'gemini',
        shorthand: 'antigravity/gemini-3.1-pro-low',
      },
      {
        section: 'DashScope',
        env: 'DASHSCOPE_API_KEY',
        id: 'qwen',
        route: 'dashscope',
        shorthand: 'qwen/qwen3.6-35b-a3b',
      },
    ] as const
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          data: [{ id: 'gpt-oss' }, { id: 'gpt-7' }, { id: 'qwen' }, { id: 'qwen-7' }],
          models: [{ name: 'models/gemini-pro' }, { name: 'models/gemini-7-pro' }],
        }),
      )) as unknown as typeof fetch

    for (const { env, id, shorthand } of cases) {
      expect(resolveModelAlias(id)).toBe(shorthand)
      process.env[env] = 'fake'
    }
    const { catalog } = await refreshModelCatalog({ fetchImpl, providers: cases.map((c) => c.section) })

    const expectRoutes = (): void => {
      for (const { section, id, route } of cases) {
        const offered = catalog.filter((m) => m.provider === section)
        expect(offered.map((m) => m.id)).toContain(id)
        expect(offered).toHaveLength(2)
        for (const m of offered) expect(profileFor(resolveModelAlias(m.id)).provider).toBe(route)
        expect(resolveModelAlias(id.toUpperCase())).toBe(id)
        expect(resolveModelAlias(id, { [id]: 'mine' })).toBe('mine')
      }
    }
    expectRoutes()
    // A new process has only the cache on disk; a failed save leaves only the catalog in memory.
    registerDynamicModelLabels([])
    expectRoutes()
    registerDynamicModelLabels(catalog)
    rmSync(modelCachePath())
    expectRoutes()

    registerDynamicModelLabels([])
    for (const { id, shorthand } of cases) expect(resolveModelAlias(id)).toBe(shorthand)
  })

  test('a refresh waits for the lock another process holds, then merges what it saved', async () => {
    process.env['XAI_API_KEY'] = 'fake'
    const lock = `${modelCachePath()}.lock`
    saveModelCache({ version: 1, updatedAt: 0, providers: {} })
    writeFileSync(lock, 'other process')
    const live = heldFetch(['grok-5'])
    live.release()
    const refresh = refreshModelCatalog({ fetchImpl: live.fetchImpl, providers: ['xAI'] })
    await Bun.sleep(100)
    expect(loadModelCache()?.providers).toEqual({})

    saveModelCache({
      version: 1,
      updatedAt: Date.now(),
      providers: { Local: { fetchedAt: Date.now(), models: [{ id: 'ollama/a', label: 'a', provider: 'Local' }] } },
    })
    rmSync(lock)
    await refresh
    expect(Object.keys(loadModelCache()?.providers ?? {}).sort()).toEqual(['Local', 'xAI'])
    expect(existsSync(lock)).toBe(false)
  })

  test('a lock left by a crashed process is cleared, even one stamped in the future', async () => {
    process.env['XAI_API_KEY'] = 'fake'
    const lock = `${modelCachePath()}.lock`
    for (const offsetSeconds of [-60, 86_400]) {
      saveModelCache({ version: 1, updatedAt: 0, providers: {} })
      writeFileSync(lock, 'crashed process')
      const stamp = Date.now() / 1000 + offsetSeconds
      utimesSync(lock, stamp, stamp)
      const live = heldFetch(['grok-5'])
      live.release()
      const began = performance.now()
      await refreshModelCatalog({ fetchImpl: live.fetchImpl, providers: ['xAI'] })
      expect(performance.now() - began).toBeLessThan(2_000)
      expect(Object.keys(loadModelCache()?.providers ?? {})).toEqual(['xAI'])
      expect(existsSync(lock)).toBe(false)
    }
  })

  test('recovering a stale lock never displaces the live lock that replaced it', async () => {
    process.env['XAI_API_KEY'] = 'fake'
    const lock = `${modelCachePath()}.lock`
    const old = Date.now() / 1000 - 60
    saveModelCache({ version: 1, updatedAt: 0, providers: {} })
    writeFileSync(lock, 'crashed process')
    utimesSync(lock, old, old)

    // Another process recovers the lock right after this one first sees it stale.
    const realStat = fs.statSync
    let checks = 0
    const stat = spyOn(fs, 'statSync').mockImplementation(((path: fs.PathLike) => {
      const seen = realStat(path)
      if (path === lock && ++checks === 1) {
        rmSync(lock)
        writeFileSync(lock, 'replacement owner')
      }
      return seen
    }) as typeof fs.statSync)
    const unlink = spyOn(fs, 'unlinkSync')
    const rename = spyOn(fs, 'renameSync')
    try {
      const live = heldFetch(['grok-5'])
      live.release()
      const refresh = refreshModelCatalog({ fetchImpl: live.fetchImpl, providers: ['xAI'] })
      await Bun.sleep(100)
      expect(checks).toBeGreaterThan(1)
      expect(readFileSync(lock, 'utf8')).toBe('replacement owner')
      expect([...unlink.mock.calls, ...rename.mock.calls].some(([path]) => path === lock)).toBe(false)
      expect(loadModelCache()?.providers).toEqual({})

      rmSync(lock)
      await refresh
      expect(Object.keys(loadModelCache()?.providers ?? {})).toEqual(['xAI'])
      expect(existsSync(`${lock}.evict`)).toBe(false)
    } finally {
      for (const spy of [stat, unlink, rename]) spy.mockRestore()
    }
  })

  test('a stale lock is left to the process evicting it, unless that one crashed too', async () => {
    process.env['XAI_API_KEY'] = 'fake'
    const lock = `${modelCachePath()}.lock`
    const guard = `${lock}.evict`
    const old = Date.now() / 1000 - 60
    saveModelCache({ version: 1, updatedAt: 0, providers: {} })
    writeFileSync(lock, 'crashed process')
    utimesSync(lock, old, old)
    writeFileSync(guard, '')
    const live = heldFetch(['grok-5'])
    live.release()
    const refresh = refreshModelCatalog({ fetchImpl: live.fetchImpl, providers: ['xAI'] })
    await Bun.sleep(100)
    expect(readFileSync(lock, 'utf8')).toBe('crashed process')
    expect(existsSync(guard)).toBe(true)

    utimesSync(guard, old, old)
    await refresh
    expect(Object.keys(loadModelCache()?.providers ?? {})).toEqual(['xAI'])
    expect([lock, guard, `${guard}.evict`].some((path) => existsSync(path))).toBe(false)
  })

  test('a refresh does not replace an entry another process stamped in the same millisecond', async () => {
    process.env['XAI_API_KEY'] = 'fake'
    const instant = Date.now() + 1_000
    const clock = spyOn(Date, 'now').mockReturnValue(instant)
    try {
      saveModelCache({
        version: 1,
        updatedAt: instant,
        providers: { xAI: { fetchedAt: instant, models: [{ id: 'grok-first', label: 'First', provider: 'xAI' }] } },
      })
      const live = heldFetch(['grok-second'])
      live.release()
      await refreshModelCatalog({ fetchImpl: live.fetchImpl, providers: ['xAI'] })
      expect(loadModelCache()?.providers['xAI']?.models.map((m) => m.id)).toEqual(['grok-first'])
    } finally {
      clock.mockRestore()
    }
  })

  test('processes that save at the same moment all keep their entries, even after a crash', async () => {
    const providers = ['Anthropic', 'OpenAI', 'Google', 'xAI', 'OpenRouter', 'DashScope', 'opencode Go', 'opencode Zen']
    const ids = ['claude-7', 'gpt-7', 'grok-7', 'qwen-7', 'acme/chat']
    const env: Record<string, string | undefined> = { ...process.env }
    for (const k of ['ANTHROPIC', 'OPENAI', 'GEMINI', 'XAI', 'OPENROUTER', 'DASHSCOPE']) env[`${k}_API_KEY`] = 'fake'
    const script = `
      const { refreshModelCatalog } = await import(${JSON.stringify(join(import.meta.dir, '../src/model-catalog-cache.ts'))})
      const body = JSON.stringify({
        data: ${JSON.stringify(ids.map((id) => ({ id })))},
        models: [{ name: 'models/gemini-7' }],
      })
      console.log('ready')
      for await (const line of console) {
        const at = Number(line)
        const fetchImpl = async () => {
          while (Date.now() < at) {}
          return new Response(body)
        }
        await refreshModelCatalog({ fetchImpl, providers: [process.argv.at(-1)] })
        break
      }
      process.exit(0)
    `
    const children = providers.map((provider) =>
      Bun.spawn([process.execPath, '-e', script, provider], {
        env,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'inherit',
      }),
    )
    await Promise.all(children.map((child) => child.stdout.getReader().read()))
    // They also all find the lock of a crashed process, so they compete to recover it.
    const lock = `${modelCachePath()}.lock`
    saveModelCache({ version: 1, updatedAt: 0, providers: {} })
    writeFileSync(lock, 'crashed process')
    utimesSync(lock, Date.now() / 1000 - 60, Date.now() / 1000 - 60)
    const at = Date.now() + 200
    for (const child of children) {
      child.stdin.write(`${at}\n`)
      child.stdin.end()
    }
    expect(await Promise.all(children.map((child) => child.exited))).toEqual(providers.map(() => 0))
    expect(Object.keys(loadModelCache()?.providers ?? {}).sort()).toEqual([...providers].sort())
  }, 20_000)
})
