import { profileFor, type ProviderName } from '@orchentra/cli-core'
import { getCredential, resolveApiKey } from '../credential-store'
import { resolveAnthropicAuthToken } from '../anthropic/oauth'
import { isCodexBackendLogin, resolveCodexBackendAuth, resolveOpenAiApiKeyFromCodex } from '../openai/codex-oauth'
import { ANTIGRAVITY_ENDPOINT, ANTIGRAVITY_USER_AGENT, resolveAntigravityAccessToken } from '../gemini/antigravity'
import { CODE_ASSIST_ENDPOINT } from '../gemini/code-assist'
import { resolveGeminiAccessToken } from '../gemini/oauth'
import {
  DASHSCOPE_CONFIG,
  LOCAL_CONFIG,
  OPENAI_CONFIG,
  OPENROUTER_CONFIG,
  XAI_CONFIG,
  ZEN_CONFIG,
  ZEN_GO_CONFIG,
} from '../openai-compat/client'

export interface DiscoveredModel {
  readonly id: string
  readonly label: string
  readonly contextWindowTokens?: number
  /** Picker section heading and billing account (e.g. 'Anthropic', 'OpenAI', 'Antigravity'). */
  readonly provider: string
  readonly hint?: string
  readonly tag?: string
  /** Epoch ms if the backend reported a creation timestamp, used for newest-first sorting. */
  readonly createdAt?: number
}

/** Only explicit per-model metadata is suitable for sizing a conversation. */
function contextLimit(model: unknown): { contextWindowTokens?: number } {
  if (!model || typeof model !== 'object') return {}
  const meta = model as Record<string, unknown>
  const value = meta.context_window ?? meta.context_length ?? meta.inputTokenLimit ?? meta.max_input_tokens
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? { contextWindowTokens: value } : {}
}

export interface ProviderDiscoveryResult {
  readonly provider: string
  readonly models: readonly DiscoveredModel[]
  /** True when the provider had credentials and its models endpoint returned 200. */
  readonly ok: boolean
  readonly error?: string
}

export interface DiscoverModelsOptions {
  /** Custom fetch implementation for tests. Defaults to global fetch. */
  readonly fetchImpl?: typeof fetch
  /** Per-provider request timeout in ms (default 5000). */
  readonly timeoutMs?: number
  /** Local Ollama probe timeout in ms (default 800). */
  readonly localTimeoutMs?: number
  /** Restrict discovery to specific provider section names (e.g. ['Anthropic']). */
  readonly providers?: readonly string[]
  /** Optional AbortSignal to cancel all in-flight probes. */
  readonly signal?: AbortSignal
}

const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_LOCAL_TIMEOUT_MS = 800
const ANTHROPIC_VERSION = '2023-06-01'
const ANTHROPIC_OAUTH_BETA = 'oauth-2025-04-20'
// Codex gates returned models by minimum client_version (0.1.0 returns []).
// Use a high semver so live discovery never drops newly gated models.
const CODEX_MODELS_URL = 'https://chatgpt.com/backend-api/codex/models?client_version=99.0.0'
const CODEX_ORIGINATOR = 'codex_cli_rs'
const CODEX_USER_AGENT = 'codex_cli_rs/0.0.0 (Orchentra)'
const GEMINI_DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
const OPENROUTER_MAX_MODELS = 40

/** The route each picker section's models must resolve to when selected. */
const SECTION_ROUTES: ReadonlyMap<string, ProviderName> = new Map([
  ['Anthropic', 'anthropic'],
  ['OpenAI', 'openai'],
  ['Antigravity', 'antigravity'],
  ['opencode Go', 'zen-go'],
  ['opencode Zen', 'zen'],
  ['Google', 'gemini'],
  ['xAI', 'xai'],
  ['OpenRouter', 'openrouter'],
  ['DashScope', 'dashscope'],
  ['Local', 'local'],
])

/**
 * Whether selecting `modelId` reaches the provider that listed it. Only the id
 * survives selection, so an id that routes elsewhere must not be offered.
 */
export function routesToSection(modelId: string, section: string): boolean {
  return profileFor(modelId).provider === SECTION_ROUTES.get(section)
}

/**
 * Query every authenticated provider's live models endpoint in parallel.
 * Unauthenticated or unreachable providers return `{ ok: false, models: [] }`
 * rather than throwing, so one failing backend never blocks the rest.
 */
export async function discoverModels(options: DiscoverModelsOptions = {}): Promise<ProviderDiscoveryResult[]> {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const localTimeoutMs = options.localTimeoutMs ?? DEFAULT_LOCAL_TIMEOUT_MS
  const filter = options.providers ? new Set(options.providers) : null

  const probes: Array<{ provider: string; run: () => Promise<ProviderDiscoveryResult> }> = [
    { provider: 'Anthropic', run: () => discoverAnthropic(fetchImpl, timeoutMs, options.signal) },
    { provider: 'OpenAI', run: () => discoverOpenAi(fetchImpl, timeoutMs, options.signal) },
    { provider: 'Antigravity', run: () => discoverAntigravity(fetchImpl, timeoutMs, options.signal) },
    { provider: 'opencode Go', run: () => discoverOpencodeGo(fetchImpl, timeoutMs, options.signal) },
    { provider: 'opencode Zen', run: () => discoverOpencodeZen(fetchImpl, timeoutMs, options.signal) },
    { provider: 'Google', run: () => discoverGemini(fetchImpl, timeoutMs, options.signal) },
    { provider: 'xAI', run: () => discoverXai(fetchImpl, timeoutMs, options.signal) },
    { provider: 'OpenRouter', run: () => discoverOpenRouter(fetchImpl, timeoutMs, options.signal) },
    { provider: 'DashScope', run: () => discoverDashScope(fetchImpl, timeoutMs, options.signal) },
    { provider: 'Local', run: () => discoverLocal(fetchImpl, localTimeoutMs, options.signal) },
  ]

  const active = filter ? probes.filter((p) => filter.has(p.provider)) : probes
  const settled = await Promise.allSettled(active.map((p) => p.run()))
  return settled.map((res, i) => {
    const provider = active[i]!.provider
    if (res.status === 'fulfilled') {
      return { ...res.value, models: res.value.models.filter((m) => routesToSection(m.id, provider)) }
    }
    const message = res.reason instanceof Error ? res.reason.message : String(res.reason)
    return { provider, models: [], ok: false, error: message }
  })
}

// ── Per-provider probes ─────────────────────────────────────────────────────

async function discoverAnthropic(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProviderDiscoveryResult> {
  const apiKey = process.env['ANTHROPIC_API_KEY'] ?? getCredential('anthropic')?.apiKey
  const headers: Record<string, string> = {
    'anthropic-version': ANTHROPIC_VERSION,
    'user-agent': 'OrchentraCLI/1.0',
  }
  if (apiKey) {
    headers['x-api-key'] = apiKey
  } else {
    const token = await resolveAnthropicAuthToken({ print: () => {} })
    if (!token) return { provider: 'Anthropic', models: [], ok: false }
    headers['authorization'] = `Bearer ${token}`
    headers['anthropic-beta'] = ANTHROPIC_OAUTH_BETA
  }

  const json = (await fetchJson(
    fetchImpl,
    'https://api.anthropic.com/v1/models?limit=100',
    { headers },
    timeoutMs,
    signal,
  )) as {
    data?: Array<{ id?: string; display_name?: string; created_at?: string }>
  }

  const models: DiscoveredModel[] = []
  for (const item of json.data ?? []) {
    if (!item.id || !/^claude-/i.test(item.id)) continue
    const createdAt = item.created_at ? Date.parse(item.created_at) : undefined
    models.push({
      ...contextLimit(item),
      id: item.id,
      label: item.display_name?.trim() || formatModelLabel(item.id),
      provider: 'Anthropic',
      ...(createdAt && Number.isFinite(createdAt) ? { createdAt } : {}),
    })
  }
  models.sort(byNewestThenId)
  return { provider: 'Anthropic', models: dedupeById(models), ok: true }
}

async function discoverOpenAi(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProviderDiscoveryResult> {
  // ChatGPT Plus/Pro subscription (Codex backend) when no explicit API key overrides it.
  if (!process.env['OPENAI_API_KEY'] && isCodexBackendLogin()) {
    const auth = await resolveCodexBackendAuth()
    if (!auth) return { provider: 'OpenAI', models: [], ok: false }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${auth.accessToken}`,
      originator: CODEX_ORIGINATOR,
      'User-Agent': CODEX_USER_AGENT,
      Accept: 'application/json',
    }
    if (auth.accountId) headers['chatgpt-account-id'] = auth.accountId
    const json = (await fetchJson(fetchImpl, CODEX_MODELS_URL, { headers }, timeoutMs, signal)) as {
      models?: Array<{
        slug?: string
        id?: string
        display_name?: string
        description?: string
        visibility?: string
        supported_in_api?: boolean
      }>
      data?: Array<{ id?: string; display_name?: string; created?: number }>
    }

    const models: DiscoveredModel[] = []
    if (Array.isArray(json.models)) {
      for (const item of json.models) {
        const id = item.slug ?? item.id
        if (!id) continue
        if (item.visibility === 'hide' || item.supported_in_api === false) continue
        models.push({
          ...contextLimit(item),
          id,
          label: item.display_name?.trim() || formatModelLabel(id),
          provider: 'OpenAI',
          ...(item.description ? { hint: truncateHint(item.description) } : {}),
        })
      }
    } else if (Array.isArray(json.data)) {
      for (const item of json.data) {
        if (!item.id) continue
        models.push({
          ...contextLimit(item),
          id: item.id,
          label: item.display_name?.trim() || formatModelLabel(item.id),
          provider: 'OpenAI',
          ...(typeof item.created === 'number' ? { createdAt: item.created * 1000 } : {}),
        })
      }
    }
    return { provider: 'OpenAI', models: dedupeById(models), ok: true }
  }

  const apiKey = resolveApiKey('openai', [OPENAI_CONFIG.apiKeyEnv])?.apiKey ?? resolveOpenAiApiKeyFromCodex()
  if (!apiKey) return { provider: 'OpenAI', models: [], ok: false }

  const baseUrl = (process.env[OPENAI_CONFIG.baseUrlEnv] ?? OPENAI_CONFIG.defaultBaseUrl).replace(/\/$/, '')
  const json = (await fetchJson(
    fetchImpl,
    `${baseUrl}/models`,
    { headers: { Authorization: `Bearer ${apiKey}` } },
    timeoutMs,
    signal,
  )) as { data?: Array<{ id?: string; created?: number }> }

  const models: DiscoveredModel[] = []
  for (const item of json.data ?? []) {
    if (!item.id || !isOpenAiChatModel(item.id)) continue
    models.push({
      ...contextLimit(item),
      id: item.id,
      label: formatModelLabel(item.id),
      provider: 'OpenAI',
      ...(typeof item.created === 'number' ? { createdAt: item.created * 1000 } : {}),
    })
  }
  models.sort(byNewestThenId)
  return { provider: 'OpenAI', models: dedupeById(models), ok: true }
}

async function discoverAntigravity(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProviderDiscoveryResult> {
  const token = await resolveAntigravityAccessToken()
  if (!token) return { provider: 'Antigravity', models: [], ok: false }

  const baseUrl = (process.env['CODE_ASSIST_ENDPOINT'] ?? ANTIGRAVITY_ENDPOINT).replace(/\/$/, '')
  const userAgent = process.env['CODE_ASSIST_USER_AGENT'] ?? ANTIGRAVITY_USER_AGENT
  const cachedProject = getCredential('antigravity')?.extra?.['code_assist_project']

  const json = (await fetchJson(
    fetchImpl,
    `${baseUrl}/v1internal:fetchAvailableModels`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': userAgent,
      },
      body: JSON.stringify(cachedProject ? { project: cachedProject } : {}),
    },
    timeoutMs,
    signal,
  )) as {
    imageGenerationModelIds?: string[]
    deprecatedModelIds?: Record<string, unknown>
    agentModelSorts?: Array<{ groups?: Array<{ modelIds?: string[] }> }>
    models?:
      | Record<string, { displayName?: string; isInternal?: boolean; recommended?: boolean }>
      | Array<{ id?: string; name?: string; displayName?: string; isInternal?: boolean }>
  }

  const excluded = new Set<string>([
    ...(json.imageGenerationModelIds ?? []),
    ...Object.keys(json.deprecatedModelIds ?? {}),
  ])
  const sortRank = new Map<string, number>()
  for (const sort of json.agentModelSorts ?? []) {
    for (const group of sort.groups ?? []) {
      for (const id of group.modelIds ?? []) {
        if (!sortRank.has(id)) sortRank.set(id, sortRank.size)
      }
    }
  }
  const skipAntigravity = (rawId: string, isInternal?: boolean): boolean =>
    !rawId || Boolean(isInternal) || excluded.has(rawId) || /^tab[_-]/i.test(rawId) || isNonChatModel(rawId)

  const models: DiscoveredModel[] = []
  if (Array.isArray(json.models)) {
    for (const item of json.models) {
      const rawId = (item.id ?? item.name ?? '').replace(/^models\//, '')
      if (skipAntigravity(rawId, item.isInternal)) continue
      models.push({
        ...contextLimit(item),
        id: `antigravity/${rawId}`,
        label: item.displayName?.trim() || formatModelLabel(rawId),
        provider: 'Antigravity',
      })
    }
  } else if (json.models && typeof json.models === 'object') {
    for (const [rawId, meta] of Object.entries(json.models)) {
      if (skipAntigravity(rawId, meta?.isInternal)) continue
      models.push({
        ...contextLimit(meta),
        id: `antigravity/${rawId}`,
        label: meta?.displayName?.trim() || formatModelLabel(rawId),
        provider: 'Antigravity',
        ...(meta?.recommended ? { hint: 'recommended' } : {}),
      })
    }
  }
  // Honor agentModelSorts first, then recommended + highest version, so
  // dedupeByLabel keeps canonical ids over tiered/legacy aliases.
  models.sort((a, b) => {
    const rawA = a.id.replace(/^antigravity\//, '')
    const rawB = b.id.replace(/^antigravity\//, '')
    const rankA = sortRank.get(rawA) ?? Number.MAX_SAFE_INTEGER
    const rankB = sortRank.get(rawB) ?? Number.MAX_SAFE_INTEGER
    if (rankA !== rankB) return rankA - rankB
    const recDiff = Number(b.hint === 'recommended') - Number(a.hint === 'recommended')
    return recDiff !== 0 ? recDiff : byVersionDescThenId(a, b)
  })
  return { provider: 'Antigravity', models: dedupeByLabel(dedupeById(models)), ok: true }
}

async function discoverOpencodeGo(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProviderDiscoveryResult> {
  const baseUrl = (process.env[ZEN_GO_CONFIG.baseUrlEnv] ?? ZEN_GO_CONFIG.defaultBaseUrl).replace(/\/$/, '')
  const json = (await fetchJson(fetchImpl, `${baseUrl}/models`, {}, timeoutMs, signal)) as {
    data?: Array<{ id?: string; name?: string; created?: number }>
  }

  const models: DiscoveredModel[] = []
  for (const item of json.data ?? []) {
    if (!item.id) continue
    models.push({
      ...contextLimit(item),
      id: `go/${item.id}`,
      label: item.name?.trim() || formatModelLabel(item.id),
      provider: 'opencode Go',
      ...(typeof item.created === 'number' ? { createdAt: item.created * 1000 } : {}),
    })
  }
  return { provider: 'opencode Go', models: dedupeById(models), ok: true }
}

async function discoverOpencodeZen(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProviderDiscoveryResult> {
  const baseUrl = (process.env[ZEN_CONFIG.baseUrlEnv] ?? ZEN_CONFIG.defaultBaseUrl).replace(/\/$/, '')
  const json = (await fetchJson(fetchImpl, `${baseUrl}/models`, {}, timeoutMs, signal)) as {
    data?: Array<{ id?: string; name?: string; created?: number }>
  }

  const models: DiscoveredModel[] = []
  for (const item of json.data ?? []) {
    if (!item.id) continue
    const isFree = /-free$/i.test(item.id)
    models.push({
      ...contextLimit(item),
      id: `zen/${item.id}`,
      label: item.name?.trim() || formatModelLabel(item.id.replace(/-free$/i, '')),
      provider: 'opencode Zen',
      ...(isFree ? { tag: 'Free' } : {}),
      ...(typeof item.created === 'number' ? { createdAt: item.created * 1000 } : {}),
    })
  }
  return { provider: 'opencode Zen', models: dedupeById(models), ok: true }
}

async function discoverGemini(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProviderDiscoveryResult> {
  const apiKey = process.env['GEMINI_API_KEY'] ?? process.env['GOOGLE_API_KEY'] ?? getCredential('gemini')?.apiKey
  if (apiKey) {
    const baseUrl = (process.env['GEMINI_BASE_URL'] ?? GEMINI_DEFAULT_BASE_URL).replace(/\/$/, '')
    const json = (await fetchJson(
      fetchImpl,
      `${baseUrl}/models?key=${encodeURIComponent(apiKey)}&pageSize=100`,
      {},
      timeoutMs,
      signal,
    )) as {
      models?: Array<{
        name?: string
        displayName?: string
        supportedGenerationMethods?: string[]
      }>
    }

    const models: DiscoveredModel[] = []
    for (const item of json.models ?? []) {
      const id = (item.name ?? '').replace(/^models\//, '')
      if (!id || !/^gemini-/i.test(id) || isNonChatModel(id)) continue
      if (item.supportedGenerationMethods && !item.supportedGenerationMethods.includes('generateContent')) {
        continue
      }
      models.push({
        ...contextLimit(item),
        id,
        label: item.displayName?.trim() || formatModelLabel(id),
        provider: 'Google',
      })
    }
    models.sort(byVersionDescThenId)
    return { provider: 'Google', models: dedupeById(models), ok: true }
  }

  const token = await resolveGeminiAccessToken()
  if (!token) return { provider: 'Google', models: [], ok: false }

  const baseUrl = (process.env['CODE_ASSIST_ENDPOINT'] ?? CODE_ASSIST_ENDPOINT).replace(/\/$/, '')
  const cachedProject = getCredential('gemini')?.extra?.['code_assist_project']
  const json = (await fetchJson(
    fetchImpl,
    `${baseUrl}/v1internal:fetchAvailableModels`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'OrchentraCLI/1.0',
      },
      body: JSON.stringify(cachedProject ? { project: cachedProject } : {}),
    },
    timeoutMs,
    signal,
  )) as { models?: Record<string, { displayName?: string; isInternal?: boolean }> }

  const models: DiscoveredModel[] = []
  for (const [rawId, meta] of Object.entries(json.models ?? {})) {
    if (!rawId || meta?.isInternal || isNonChatModel(rawId)) continue
    models.push({
      ...contextLimit(meta),
      id: rawId,
      label: meta?.displayName?.trim() || formatModelLabel(rawId),
      provider: 'Google',
    })
  }
  return { provider: 'Google', models: dedupeById(models), ok: true }
}

async function discoverXai(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProviderDiscoveryResult> {
  const apiKey = resolveApiKey('xai', [XAI_CONFIG.apiKeyEnv])?.apiKey
  if (!apiKey) return { provider: 'xAI', models: [], ok: false }

  const baseUrl = (process.env[XAI_CONFIG.baseUrlEnv] ?? XAI_CONFIG.defaultBaseUrl).replace(/\/$/, '')
  const json = (await fetchJson(
    fetchImpl,
    `${baseUrl}/models`,
    { headers: { Authorization: `Bearer ${apiKey}` } },
    timeoutMs,
    signal,
  )) as { data?: Array<{ id?: string; created?: number }> }

  const models: DiscoveredModel[] = []
  for (const item of json.data ?? []) {
    if (!item.id || !/^grok/i.test(item.id) || isNonChatModel(item.id)) continue
    models.push({
      ...contextLimit(item),
      id: item.id,
      label: formatModelLabel(item.id),
      provider: 'xAI',
      ...(typeof item.created === 'number' ? { createdAt: item.created * 1000 } : {}),
    })
  }
  models.sort(byNewestThenId)
  return { provider: 'xAI', models: dedupeById(models), ok: true }
}

async function discoverOpenRouter(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProviderDiscoveryResult> {
  const apiKey = resolveApiKey('openrouter', [OPENROUTER_CONFIG.apiKeyEnv])?.apiKey
  if (!apiKey) return { provider: 'OpenRouter', models: [], ok: false }

  const baseUrl = (process.env[OPENROUTER_CONFIG.baseUrlEnv] ?? OPENROUTER_CONFIG.defaultBaseUrl).replace(/\/$/, '')
  const json = (await fetchJson(
    fetchImpl,
    `${baseUrl}/models`,
    { headers: { Authorization: `Bearer ${apiKey}` } },
    timeoutMs,
    signal,
  )) as { data?: Array<{ id?: string; name?: string; created?: number }> }

  const models: DiscoveredModel[] = []
  for (const item of json.data ?? []) {
    if (!item.id || !item.id.includes('/') || isNonChatModel(item.id)) continue
    models.push({
      ...contextLimit(item),
      id: item.id,
      label: item.name?.trim() || formatModelLabel(item.id),
      provider: 'OpenRouter',
      ...(typeof item.created === 'number' ? { createdAt: item.created * 1000 } : {}),
    })
  }
  models.sort(byNewestThenId)
  return { provider: 'OpenRouter', models: dedupeById(models).slice(0, OPENROUTER_MAX_MODELS), ok: true }
}

async function discoverDashScope(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProviderDiscoveryResult> {
  const apiKey = resolveApiKey('dashscope', [DASHSCOPE_CONFIG.apiKeyEnv])?.apiKey
  if (!apiKey) return { provider: 'DashScope', models: [], ok: false }

  const baseUrl = (process.env[DASHSCOPE_CONFIG.baseUrlEnv] ?? DASHSCOPE_CONFIG.defaultBaseUrl).replace(/\/$/, '')
  const json = (await fetchJson(
    fetchImpl,
    `${baseUrl}/models`,
    { headers: { Authorization: `Bearer ${apiKey}` } },
    timeoutMs,
    signal,
  )) as { data?: Array<{ id?: string; created?: number }> }

  const models: DiscoveredModel[] = []
  for (const item of json.data ?? []) {
    if (!item.id || !/^qwen/i.test(item.id) || isNonChatModel(item.id)) continue
    models.push({
      ...contextLimit(item),
      id: item.id,
      label: formatModelLabel(item.id),
      provider: 'DashScope',
      ...(typeof item.created === 'number' ? { createdAt: item.created * 1000 } : {}),
    })
  }
  models.sort(byNewestThenId)
  return { provider: 'DashScope', models: dedupeById(models), ok: true }
}

async function discoverLocal(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProviderDiscoveryResult> {
  const baseUrl = (process.env[LOCAL_CONFIG.baseUrlEnv] ?? LOCAL_CONFIG.defaultBaseUrl).replace(/\/$/, '')
  const apiKey = process.env[LOCAL_CONFIG.apiKeyEnv]
  const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
  const json = (await fetchJson(fetchImpl, `${baseUrl}/models`, { headers }, timeoutMs, signal)) as {
    data?: Array<{ id?: string; created?: number }>
  }

  const models: DiscoveredModel[] = []
  for (const item of json.data ?? []) {
    if (!item.id || isNonChatModel(item.id)) continue
    models.push({
      ...contextLimit(item),
      id: `ollama/${item.id}`,
      label: item.id,
      provider: 'Local',
      ...(typeof item.created === 'number' ? { createdAt: item.created * 1000 } : {}),
    })
  }
  return { provider: 'Local', models: dedupeById(models), ok: models.length > 0 }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onOuterAbort = (): void => controller.abort()
  if (outerSignal) {
    if (outerSignal.aborted) controller.abort()
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true })
  }
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`)
    }
    return await res.json()
  } finally {
    clearTimeout(timer)
    if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort)
  }
}

const NON_CHAT_PATTERN =
  /(embed|embedding|whisper|tts|dall-e|moderation|realtime|transcribe|audio|image|imagen|veo|lyria|sora|video|babbage|davinci|aqa|robotics|rerank|speech)/i

function isNonChatModel(id: string): boolean {
  return NON_CHAT_PATTERN.test(id)
}

function isOpenAiChatModel(id: string): boolean {
  if (isNonChatModel(id)) return false
  return /^(gpt-|o\d|codex)/i.test(id)
}

function formatModelLabel(rawId: string): string {
  const bare = rawId.includes('/') ? rawId.slice(rawId.indexOf('/') + 1) : rawId
  return bare
    .replace(/^claude-/i, '')
    .split('-')
    .map((part) => (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ')
}

function truncateHint(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > 40 ? `${oneLine.slice(0, 39)}…` : oneLine
}

function byNewestThenId(a: DiscoveredModel, b: DiscoveredModel): number {
  const diff = (b.createdAt ?? 0) - (a.createdAt ?? 0)
  if (diff !== 0) return diff
  return byVersionDescThenId(a, b)
}

function byVersionDescThenId(a: DiscoveredModel, b: DiscoveredModel): number {
  const va = extractVersion(a.id)
  const vb = extractVersion(b.id)
  if (vb !== va) return vb - va
  return a.id.localeCompare(b.id)
}

function extractVersion(id: string): number {
  const m = id.match(/(\d+)(?:[.-](\d+))?/)
  if (!m) return 0
  const major = Number(m[1] ?? 0)
  const minor = Number(m[2] ?? 0)
  return major * 100 + minor
}

function dedupeById(models: readonly DiscoveredModel[]): DiscoveredModel[] {
  const seen = new Set<string>()
  const out: DiscoveredModel[] = []
  for (const m of models) {
    if (seen.has(m.id)) continue
    seen.add(m.id)
    out.push(m)
  }
  return out
}

function dedupeByLabel(models: readonly DiscoveredModel[]): DiscoveredModel[] {
  const seen = new Set<string>()
  const out: DiscoveredModel[] = []
  for (const m of models) {
    const key = m.label.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(m)
  }
  return out
}
