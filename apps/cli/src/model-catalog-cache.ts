import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { userPaths } from '@orchentra/cli-core'
import {
  discoverModels,
  routesToSection,
  type DiscoveredModel,
  type DiscoverModelsOptions,
  type ProviderDiscoveryResult,
} from '@orchentra/cli-api'
import {
  MODEL_CATALOG,
  MODEL_SECTIONS,
  SIGN_IN_DEFAULT_MODEL,
  dynamicModelIds,
  registerDynamicModelLabels,
  type ModelOption,
} from './model-catalog'

export interface CachedProviderModels {
  /** When the refresh that produced these models started. */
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
/** The lock is held for one synchronous read and write, so an older one was left by a crash. */
const LOCK_STALE_MS = 5_000
/** Longer than LOCK_STALE_MS, so a refresh that meets a crashed lock still gets to save. */
const LOCK_WAIT_MS = 6_000
const LOCK_RETRY_MS = 10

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

/** Age is absolute: after the clock moves back, a crashed lock can be stamped in the future. */
function isLockStale(lock: Stats): boolean {
  return Math.abs(Date.now() - lock.mtimeMs) > LOCK_STALE_MS
}

/**
 * Remove `lockPath` if a crash left it behind. Every owner creates a new file,
 * and only the holder of the `.evict` guard may remove a stale one, so the file
 * checked under the guard cannot be swapped for a live lock before the unlink.
 */
function evictStaleLock(lockPath: string): void {
  const guard = `${lockPath}.evict`
  try {
    const seen = statSync(lockPath)
    if (!isLockStale(seen)) return
    try {
      writeFileSync(guard, '', { flag: 'wx', mode: FILE_MODE })
    } catch {
      // Another process is evicting. If it crashed, its guard is a stale lock too.
      evictStaleLock(guard)
      return
    }
    try {
      const current = statSync(lockPath)
      if (current.ino === seen.ino && isLockStale(current)) unlinkSync(lockPath)
    } finally {
      rmSync(guard, { force: true })
    }
  } catch {
    /* released or evicted by another process */
  }
}

/**
 * Take the cross-process lock that guards the cache's read-merge-write.
 * Resolves to its release function, or null when the lock is unavailable.
 */
async function lockModelCache(home?: string): Promise<(() => void) | null> {
  const lockPath = `${modelCachePath(home)}.lock`
  const token = randomUUID()
  const deadline = performance.now() + LOCK_WAIT_MS
  try {
    mkdirSync(dirname(lockPath), { recursive: true, mode: DIR_MODE })
    while (performance.now() < deadline) {
      try {
        writeFileSync(lockPath, token, { flag: 'wx', mode: FILE_MODE })
        return () => {
          try {
            // Once stale, the lock belongs to the evictors: removing it here could hit a replacement.
            if (!isLockStale(statSync(lockPath)) && readFileSync(lockPath, 'utf8') === token) unlinkSync(lockPath)
          } catch {
            /* already cleared */
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      }
      evictStaleLock(lockPath)
      await sleep(LOCK_RETRY_MS)
    }
  } catch {
    /* unwritable cache directory */
  }
  return null
}

export function isModelCacheStale(
  cache: ModelCacheFile | null,
  ttlMs: number = DEFAULT_CACHE_TTL_MS,
  now: number = Date.now(),
): boolean {
  if (!cache) return true
  if (Object.keys(cache.providers).length === 0) return true
  // A time in the future means the clock moved back, so the real age is unknown.
  return cache.updatedAt > now || now - cache.updatedAt > ttlMs
}

/** A section's cached models, minus any id that would route to another provider when selected. */
function liveModels(cache: ModelCacheFile | null, section: string): readonly DiscoveredModel[] {
  return (cache?.providers[section]?.models ?? []).filter((m) => routesToSection(m.id, section))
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
        ...(m.contextWindowTokens ? { contextWindowTokens: m.contextWindowTokens } : {}),
        ...((m.hint ?? fb?.hint) ? { hint: m.hint ?? fb?.hint } : {}),
        ...((m.tag ?? fb?.tag) ? { tag: m.tag ?? fb?.tag } : {}),
      })
    }
  }

  for (const section of MODEL_SECTIONS) {
    handled.add(section)
    const live = liveModels(cache, section)
    if (live.length > 0) {
      appendLive(live)
    } else {
      for (const fb of fallbackBySection.get(section) ?? []) out.push(fb)
    }
  }

  // Extra discovered sections not in the static fallback (e.g. Local Ollama, DashScope).
  for (const section of Object.keys(cache.providers)) {
    if (!handled.has(section)) appendLive(liveModels(cache, section))
  }

  return out
}

let lastRefreshStart = 0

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
    const catalog = mergeCatalog(MODEL_CATALOG, existing)
    registerDynamicModelLabels(catalog)
    return { catalog, results: [], fromCache: true }
  }

  if (!options.force && !options.providers && !isModelCacheStale(existing, ttlMs)) {
    const catalog = mergeCatalog(MODEL_CATALOG, existing)
    registerDynamicModelLabels(catalog)
    return { catalog, results: [], fromCache: true }
  }

  // Strictly increasing, so two refreshes started in the same millisecond still have an order.
  const startedAt = Math.max(Date.now(), lastRefreshStart + 1)
  lastRefreshStart = startedAt

  const results = await discoverModels({
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    localTimeoutMs: options.localTimeoutMs,
    providers: options.providers,
    signal: options.signal,
  })

  const live = results.filter((res) => res.ok && res.models.length > 0)
  const unlock = live.length > 0 ? await lockModelCache(options.home) : null
  let latest: ModelCacheFile | null
  let nextCache: ModelCacheFile
  let changed = false
  try {
    // Other refreshes may have saved while this one waited, so merge into what is on disk now.
    latest = loadModelCache(options.home)
    const now = Math.max(Date.now(), lastRefreshStart)
    const nextProviders: Record<string, CachedProviderModels> = { ...(latest?.providers ?? {}) }

    for (const res of live) {
      // Keep the entry of a refresh that started later, or of another process that started in the same
      // millisecond and saved first. A time in the future means the clock moved back: replace it.
      const cachedAt = latest?.providers[res.provider]?.fetchedAt ?? 0
      if (cachedAt >= startedAt && cachedAt <= now) continue
      nextProviders[res.provider] = { fetchedAt: startedAt, models: res.models }
      changed = true
    }

    nextCache = { version: 1, updatedAt: Date.now(), providers: nextProviders }
    // Without the lock a save could drop another process's models, so skip it.
    if (changed && unlock) {
      try {
        saveModelCache(nextCache, options.home)
      } catch {
        // Cache persistence is best-effort — never block returning live models.
      }
    }
  } finally {
    unlock?.()
  }

  const merged = mergeCatalog(MODEL_CATALOG, changed ? nextCache : latest)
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
  const live = section ? liveModels(loadModelCache(home), section) : []
  if (live.length > 0) {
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

/** The offered model whose id is `input`, preferring an exact match over one that differs in case. */
export function findCatalogModelId(input: string, home?: string): string | undefined {
  const ids = [...dynamicModelIds(), ...mergeCatalog(MODEL_CATALOG, loadModelCache(home)).map((m) => m.id)]
  const lower = input.toLowerCase()
  return ids.find((id) => id === input) ?? ids.find((id) => id.toLowerCase() === lower)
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
  return liveModels(loadModelCache(home), rule.section).find((m) => rule.match.test(m.id))?.id
}
