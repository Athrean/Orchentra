import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { userPaths } from '@orchentra/cli-core'
import {
  discoverModels,
  type DiscoveredModel,
  type DiscoverModelsOptions,
  type ProviderDiscoveryResult,
} from '@orchentra/cli-api'
import {
  MODEL_CATALOG,
  MODEL_SECTIONS,
  SIGN_IN_DEFAULT_MODEL,
  registerDynamicModelLabels,
  type ModelOption,
} from './model-catalog'

export interface CachedProviderModels {
  readonly fetchedAt: number
  readonly models: readonly DiscoveredModel[]
}

export interface ModelCacheFile {
  readonly version: 1
  readonly updatedAt: number
  readonly providers: Record<string, CachedProviderModels>
}

export interface RefreshModelCatalogOptions extends DiscoverModelsOptions {
  /** Force a live probe even when the on-disk cache is still fresh. */
  readonly force?: boolean
  /** Cache TTL in milliseconds (default 6 hours). */
  readonly ttlMs?: number
  /** Override home directory (tests). */
  readonly home?: string
}

export interface RefreshModelCatalogResult {
  readonly catalog: readonly ModelOption[]
  readonly results: readonly ProviderDiscoveryResult[]
  readonly fromCache: boolean
}

export const DEFAULT_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const FILE_MODE = 0o600
const DIR_MODE = 0o700

export function modelCachePath(home?: string): string {
  return join(userPaths({ home }).cache, 'models.json')
}

export function loadModelCache(home?: string): ModelCacheFile | null {
  const path = modelCachePath(home)
  if (!existsSync(path)) return null
  try {
    const raw = readFileSync(path, 'utf8')
    if (!raw.trim()) return null
    const parsed = JSON.parse(raw) as Partial<ModelCacheFile>
    if (parsed.version !== 1 || !parsed.providers || typeof parsed.providers !== 'object') return null
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
      providers: parsed.providers,
    }
  } catch {
    return null
  }
}

export function saveModelCache(cache: ModelCacheFile, home?: string): void {
  const path = modelCachePath(home)
  const dir = dirname(path)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, JSON.stringify(cache, null, 2) + '\n', { mode: FILE_MODE })
  try {
    renameSync(tmp, path)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    throw err
  }
  try {
    chmodSync(path, FILE_MODE)
  } catch {
    /* ignore — best effort on non-POSIX */
  }
}

export function isModelCacheStale(
  cache: ModelCacheFile | null,
  ttlMs: number = DEFAULT_CACHE_TTL_MS,
  now: number = Date.now(),
): boolean {
  if (!cache) return true
  if (Object.keys(cache.providers).length === 0) return true
  return now - cache.updatedAt > ttlMs
}

/**
 * Merge live-discovered provider models over the built-in fallback catalog.
 * Any provider with live models replaces its static section so retired models
 * disappear and newly released ones appear immediately; unauthenticated
 * providers keep their curated fallback rows.
 */
export function mergeCatalog(fallback: readonly ModelOption[], cache: ModelCacheFile | null): readonly ModelOption[] {
  if (!cache || Object.keys(cache.providers).length === 0) return fallback

  const fallbackById = new Map(fallback.map((m) => [m.id, m]))
  const fallbackBySection = new Map<string, ModelOption[]>()
  for (const m of fallback) {
    const list = fallbackBySection.get(m.provider) ?? []
    list.push(m)
    fallbackBySection.set(m.provider, list)
  }

  const out: ModelOption[] = []
  const handled = new Set<string>()

  const appendLive = (models: readonly DiscoveredModel[]): void => {
    for (const m of models) {
      const fb = fallbackById.get(m.id)
      out.push({
        id: m.id,
        label: m.label,
        provider: m.provider,
        ...((m.hint ?? fb?.hint) ? { hint: m.hint ?? fb?.hint } : {}),
        ...((m.tag ?? fb?.tag) ? { tag: m.tag ?? fb?.tag } : {}),
      })
    }
  }

  for (const section of MODEL_SECTIONS) {
    handled.add(section)
    const live = cache.providers[section]?.models
    if (live && live.length > 0) {
      appendLive(live)
    } else {
      for (const fb of fallbackBySection.get(section) ?? []) out.push(fb)
    }
  }

  // Extra discovered sections not in the static fallback (e.g. Local Ollama, DashScope).
  for (const [section, entry] of Object.entries(cache.providers)) {
    if (handled.has(section) || !entry?.models?.length) continue
    appendLive(entry.models)
  }

  return out
}

/**
 * Refresh the on-disk model cache from all authenticated providers.
 * Skips network I/O when the cache is fresh (unless `force` is true) or when
 * `ORCHENTRA_OFFLINE=1` is set.
 */
export async function refreshModelCatalog(
  options: RefreshModelCatalogOptions = {},
): Promise<RefreshModelCatalogResult> {
  const existing = loadModelCache(options.home)
  const ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS

  if (process.env['ORCHENTRA_OFFLINE'] === '1') {
    return { catalog: mergeCatalog(MODEL_CATALOG, existing), results: [], fromCache: true }
  }

  if (!options.force && !options.providers && !isModelCacheStale(existing, ttlMs)) {
    return { catalog: mergeCatalog(MODEL_CATALOG, existing), results: [], fromCache: true }
  }

  const results = await discoverModels({
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    localTimeoutMs: options.localTimeoutMs,
    providers: options.providers,
    signal: options.signal,
  })

  const now = Date.now()
  const nextProviders: Record<string, CachedProviderModels> = { ...(existing?.providers ?? {}) }
  let changed = false

  for (const res of results) {
    if (res.ok && res.models.length > 0) {
      nextProviders[res.provider] = { fetchedAt: now, models: res.models }
      changed = true
    }
  }

  const nextCache: ModelCacheFile = {
    version: 1,
    updatedAt: changed ? now : (existing?.updatedAt ?? now),
    providers: nextProviders,
  }

  if (changed) {
    try {
      saveModelCache(nextCache, options.home)
    } catch {
      // Cache persistence is best-effort — never block returning live models.
    }
  }

  const merged = mergeCatalog(MODEL_CATALOG, changed ? nextCache : existing)
  registerDynamicModelLabels(merged)

  return {
    catalog: merged,
    results,
    fromCache: false,
  }
}

/**
 * Synchronous catalog read: merges the on-disk discovery cache over the static
 * fallback so startup and `/model` render immediately with zero network wait.
 */
export function getModelCatalog(home?: string): readonly ModelOption[] {
  const cache = loadModelCache(home)
  const merged = mergeCatalog(MODEL_CATALOG, cache)
  if (cache && Object.keys(cache.providers).length > 0) {
    registerDynamicModelLabels(merged)
  }
  return merged
}

const LOGIN_PROVIDER_TO_SECTION: Readonly<Record<string, string>> = {
  anthropic: 'Anthropic',
  'anthropic-console': 'Anthropic',
  codex: 'OpenAI',
  openai: 'OpenAI',
  antigravity: 'Antigravity',
  gemini: 'Google',
  zen: 'opencode Go',
  xai: 'xAI',
  openrouter: 'OpenRouter',
  dashscope: 'DashScope',
}

export function loginProviderToSection(provider: string): string | undefined {
  return LOGIN_PROVIDER_TO_SECTION[provider]
}

/**
 * Pick the best default model for a provider after sign-in: prefers live
 * discovered models from the cache (newest Sonnet for Anthropic, newest Flash
 * for Antigravity, newest first for others) and falls back to the curated map.
 */
export function resolveSignInDefaultModel(provider: string, home?: string): string | undefined {
  const section = LOGIN_PROVIDER_TO_SECTION[provider]
  const live = section ? loadModelCache(home)?.providers[section]?.models : undefined
  if (live && live.length > 0) {
    if (section === 'Anthropic') {
      const sonnet = live.find((m) => /^claude-sonnet-/i.test(m.id))
      if (sonnet) return sonnet.id
    }
    if (section === 'Antigravity') {
      const flash = live.find((m) => /^antigravity\/gemini-.*flash/i.test(m.id))
      if (flash) return flash.id
    }
    if (section === 'Google') {
      const pro = live.find((m) => /^gemini-.*pro/i.test(m.id))
      if (pro) return pro.id
    }
    return live[0]!.id
  }
  return SIGN_IN_DEFAULT_MODEL[provider]
}

const DYNAMIC_ALIAS_RULES: Readonly<Record<string, { section: string; match: RegExp }>> = {
  sonnet: { section: 'Anthropic', match: /^claude-sonnet-/i },
  opus: { section: 'Anthropic', match: /^claude-opus-/i },
  haiku: { section: 'Anthropic', match: /^claude-haiku-/i },
  fable: { section: 'Anthropic', match: /^claude-fable-/i },
  grok: { section: 'xAI', match: /^grok-/i },
  gemini: { section: 'Antigravity', match: /^antigravity\/gemini-.*flash/i },
  'gemini-pro': { section: 'Antigravity', match: /^antigravity\/gemini-.*pro/i },
  go: { section: 'opencode Go', match: /^go\//i },
  zen: { section: 'opencode Zen', match: /^zen\/.*-free$/i },
}

/**
 * Resolve a built-in family alias (e.g. `sonnet`, `opus`, `grok`, `go`)
 * against live-discovered models when cached, returning undefined so the caller
 * falls back to its static default when no cache entry exists.
 */
export function resolveLiveModelAlias(alias: string, home?: string): string | undefined {
  const rule = DYNAMIC_ALIAS_RULES[alias.toLowerCase()]
  if (!rule) return undefined
  const live = loadModelCache(home)?.providers[rule.section]?.models
  if (!live || live.length === 0) return undefined
  return live.find((m) => rule.match.test(m.id))?.id
}
