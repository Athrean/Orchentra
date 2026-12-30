import type { Provider, ProviderRequest, ProviderStreamEvent, StopReason } from '@orchentra/cli-core'
import { emptyUsage } from '@orchentra/cli-core'
import { buildResponsesPayload, reasoningItem } from '../responses/client'
import { SseParser } from '../sse'
import { parseToolArguments } from '../tool-arguments'
import { ModelProvenanceError } from '../model-provenance'
import { readCodexUsage, type QuotaWindow, type SubscriptionUsage } from './codex-usage'
import { currentCodexAccountId, resolveCodexBackendAuth } from './codex-oauth'

// The private ChatGPT backend the official Codex CLI talks to for Plus/Pro
// subscriptions (openai/codex → codex-rs/core/src/client.rs). It speaks the
// OpenAI *Responses* API — NOT chat/completions — and authenticates with the
// ChatGPT OAuth access token plus the `chatgpt-account-id` header. Personal
// ChatGPT plans cannot mint a platform API key, so this is the only path that
// lets a ChatGPT subscription drive models (the exact analogue of using a
// Claude Pro/Max OAuth bearer against api.anthropic.com).
//
// NOTE: this endpoint is undocumented and Codex-client-specific. We present as
// the Codex CLI (same OAuth client id + `originator`) because that is the
// client the subscription is licensed for; using it from elsewhere may violate
// OpenAI's terms. Enabled only when the user explicitly signs in this way.
export const CODEX_BACKEND_URL = 'https://chatgpt.com/backend-api/codex/responses'
const ORIGINATOR = 'codex_cli_rs'
const USER_AGENT = 'codex_cli_rs/0.0.0 (Orchentra)'
const OPENAI_BETA = 'responses=experimental'

export interface CodexBackendConfig {
  /** Override the backend URL (tests / self-host). */
  readonly baseUrl?: string
}

export class CodexBackendProvider implements Provider {
  private readonly url: string
  // One id per provider: the backend only reuses its prompt cache while the key stays the same.
  private readonly sessionId = randomId()

  constructor(config: CodexBackendConfig = {}) {
    this.url = config.baseUrl ?? CODEX_BACKEND_URL
  }

  // Quota snapshots are tracked per model: one provider instance is shared
  // across models, and a request for one model must not disturb another
  // model's windows. `generations` marks the latest request per model so
  // observations arriving from a superseded request are rejected as stale.
  private readonly generations = new Map<string, number>()
  private readonly snapshots = new Map<string, { account: string; usage: SubscriptionUsage }>()
  // In-flight stream count per model. A generation may only be evicted once
  // no stream for its model is running — deleting it earlier would let a
  // later stream reuse generation 1 and collide with the in-flight
  // request's stale-observation check.
  private readonly activeStreams = new Map<string, number>()

  // Drop expired quota windows so the per-model maps cannot grow without
  // bound over a long multi-model session. Runs on read, on record, and
  // when a stream finishes.
  private pruneExpired(now = Date.now()): void {
    const live = (window: QuotaWindow | undefined): QuotaWindow | undefined =>
      window && window.expiresAtMs > now ? window : undefined
    this.snapshots.forEach((snapshot, model) => {
      const fiveHour = live(snapshot.usage.fiveHour)
      const weekly = live(snapshot.usage.weekly)
      if (!fiveHour && !weekly) {
        this.snapshots.delete(model)
      } else if (fiveHour !== snapshot.usage.fiveHour || weekly !== snapshot.usage.weekly) {
        this.snapshots.set(model, { account: snapshot.account, usage: { fiveHour, weekly } })
      }
    })
    this.generations.forEach((_generation, model) => {
      if (!this.activeStreams.has(model) && !this.snapshots.has(model)) this.generations.delete(model)
    })
  }

  getSubscriptionUsage(model: string): SubscriptionUsage {
    this.pruneExpired()
    const snapshot = this.snapshots.get(model)
    if (!snapshot) return {}
    if (snapshot.account !== currentCodexAccountId()) {
      this.snapshots.delete(model)
      if (!this.activeStreams.has(model)) this.generations.delete(model)
      return {}
    }
    const { fiveHour, weekly } = snapshot.usage
    const now = Date.now()
    return {
      fiveHour: fiveHour && fiveHour.expiresAtMs > now ? fiveHour : undefined,
      weekly: weekly && weekly.expiresAtMs > now ? weekly : undefined,
    }
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
    const model = request.model
    this.activeStreams.set(model, (this.activeStreams.get(model) ?? 0) + 1)
    try {
      yield* this.streamRequest(request)
    } finally {
      const remaining = (this.activeStreams.get(model) ?? 1) - 1
      if (remaining > 0) this.activeStreams.set(model, remaining)
      else this.activeStreams.delete(model)
      this.pruneExpired()
    }
  }

  private async *streamRequest(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
    const model = request.model
    const generation = (this.generations.get(model) ?? 0) + 1
    this.generations.set(model, generation)
    // Reset only this model's snapshot: when the new response reports no quota
    // data, the previous request's windows must not linger. Other models keep
    // theirs.
    this.snapshots.delete(model)
    const auth = await resolveCodexBackendAuth()
    if (!auth) {
      yield { kind: 'finish', stopReason: 'error' as StopReason }
      throw new Error(
        'Not signed in to the ChatGPT backend. Run `orchentra login openai` and sign in with your ChatGPT Plus/Pro account.',
      )
    }

    const encryptedSource = `codex-chatgpt:${this.url}`
    const body = buildResponsesPayload(request, this.sessionId, 'codex', encryptedSource)

    // Auth-expiry retry: fire once; on 401 force-refresh the token and retry.
    let account = auth.accountId
    let response = await this.post(body, auth.accessToken, auth.accountId, request.signal)
    if (response.status === 401) {
      const refreshed = await resolveCodexBackendAuth({ forceRefresh: true })
      if (refreshed && refreshed.accessToken !== auth.accessToken) {
        account = refreshed.accountId
        response = await this.post(body, refreshed.accessToken, refreshed.accountId, request.signal)
      }
    }

    const observe = (usage: SubscriptionUsage): void => {
      const observedAccount = account
      // Reject stale observations (a newer request for this model superseded
      // this one) and data observed under a different account than the current
      // login.
      if (!observedAccount?.trim() || this.generations.get(model) !== generation) return
      if (observedAccount !== currentCodexAccountId()) return
      // Evict expired entries (including this model's prior windows) before
      // recording, so merges below only combine live windows.
      this.pruneExpired()
      // Headers and SSE events can each carry only one of the two quota
      // windows. Merge into this response's snapshot so a partial update never
      // wipes the window an earlier observation reported. The snapshot was
      // reset when this request started, so any previous entry belongs to this
      // same response.
      const previous = this.snapshots.get(model)
      const prior = previous?.account === observedAccount ? previous.usage : undefined
      const fiveHour = usage.fiveHour ?? prior?.fiveHour
      const weekly = usage.weekly ?? prior?.weekly
      if (!fiveHour && !weekly) {
        this.snapshots.delete(model)
        return
      }
      this.snapshots.set(model, {
        account: observedAccount,
        usage: { fiveHour, weekly },
      })
    }
    if (response.ok || response.status === 429) observe(readCodexUsage(response.headers))
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      yield { kind: 'finish', stopReason: 'error' as StopReason }
      throw new Error(describeBackendError(response.status, text))
    }
    if (!response.body) {
      yield { kind: 'finish', stopReason: 'error' as StopReason }
      throw new Error('ChatGPT backend returned no response body')
    }

    yield* consumeResponsesStream(response.body, request.model, encryptedSource, observe)
  }

  private post(
    body: Record<string, unknown>,
    accessToken: string,
    accountId: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      Authorization: `Bearer ${accessToken}`,
      'OpenAI-Beta': OPENAI_BETA,
      originator: ORIGINATOR,
      session_id: this.sessionId,
      'User-Agent': USER_AGENT,
    }
    if (accountId) headers['chatgpt-account-id'] = accountId
    return fetch(this.url, { method: 'POST', headers, body: JSON.stringify(body), signal })
  }
}

// ── Stream consumption ──────────────────────────────────────────────────────

async function* consumeResponsesStream(
  body: ReadableStream<Uint8Array>,
  requestedModel: string,
  encryptedSource: string,
  observe: (usage: SubscriptionUsage) => void,
): AsyncIterable<ProviderStreamEvent> {
  const parser = new SseParser()
  const decoder = new TextDecoder()
  const reader = body.getReader()
  // Pending function calls keyed by the Responses item id, so streamed
  // argument deltas can be attached to the right call.
  const pending = new Map<string, { callId: string; name: string; args: string }>()
  let streamedThinking = false
  let sawToolCall = false
  let provenanceChecked = false

  try {
    while (true) {
      const { done, value } = await reader.read()
      const frames = done ? parser.finish() : parser.push(decoder.decode(value, { stream: true }))
      for (const frame of frames) {
        const event = safeParse(frame.data, frame.event)
        if (!event) continue

        if (event.type === 'codex.rate_limits' && event.rate_limits && typeof event.rate_limits === 'object') {
          observe(readCodexUsage(event.rate_limits as Record<string, unknown>))
        }
        switch (event.type) {
          case 'response.created':
          case 'response.completed':
          case 'response.incomplete':
          case 'response.in_progress': {
            const model = readString((event.response as Record<string, unknown> | undefined)?.model)
            if (!provenanceChecked && model) {
              assertBackendProvenance(requestedModel, model)
              provenanceChecked = true
            }
            if (event.type === 'response.completed' || event.type === 'response.incomplete') {
              const resp = event.response as Record<string, unknown> | undefined
              const usage = readUsage(resp?.usage) ?? { usage: emptyUsage(), cacheReadReported: false }
              yield { kind: 'usage', ...usage }
              let stopReason: StopReason = sawToolCall ? 'tool_use' : 'end_turn'
              if (
                readString((resp?.incomplete_details as Record<string, unknown> | undefined)?.reason) ===
                'max_output_tokens'
              ) {
                stopReason = 'max_tokens'
              }
              yield { kind: 'finish', stopReason }
              return
            }
            break
          }

          case 'response.output_text.delta': {
            const delta = readString(event.delta)
            if (delta) yield { kind: 'text-delta', delta }
            break
          }

          case 'response.reasoning_summary_text.delta':
          case 'response.reasoning_text.delta': {
            const delta = readString(event.delta)
            if (delta) {
              streamedThinking = true
              yield { kind: 'thinking-delta', delta }
            }
            break
          }

          case 'response.output_item.added': {
            const item = event.item as Record<string, unknown> | undefined
            if (item?.type === 'function_call') {
              const id = readString(item.id) ?? readString(item.call_id) ?? randomId()
              pending.set(id, {
                callId: readString(item.call_id) ?? id,
                name: readString(item.name) ?? '',
                args: readString(item.arguments) ?? '',
              })
            }
            break
          }

          case 'response.function_call_arguments.delta': {
            const id = readString(event.item_id)
            const delta = readString(event.delta)
            if (id && delta != null) {
              const p = pending.get(id)
              if (p) {
                p.args += delta
                yield { kind: 'tool-args-delta', toolUseId: p.callId, toolName: p.name, partialJson: delta }
              }
            }
            break
          }

          case 'response.output_item.done': {
            const item = event.item as Record<string, unknown> | undefined
            if (item?.type === 'reasoning') {
              const reasoning = reasoningItem(item, streamedThinking, encryptedSource)
              streamedThinking = false
              if (reasoning) yield reasoning
            } else if (item?.type === 'function_call') {
              const id = readString(item.id) ?? ''
              const p = pending.get(id)
              const callId = readString(item.call_id) ?? p?.callId ?? id
              const name = readString(item.name) ?? p?.name ?? ''
              const rawArgs = readString(item.arguments) ?? p?.args ?? ''
              const { args } = parseToolArguments(rawArgs, name)
              sawToolCall = true
              yield { kind: 'tool-use', call: { id: callId, name, input: args } }
              pending.delete(id)
            }
            break
          }

          case 'response.failed':
          case 'error': {
            const resp = event.response as Record<string, unknown> | undefined
            const err = (resp?.error ?? event.error) as Record<string, unknown> | undefined
            const message =
              readString(err?.message) ?? readString(event.message) ?? 'ChatGPT backend reported a stream error'
            yield { kind: 'finish', stopReason: 'error' as StopReason }
            throw new Error(`ChatGPT backend: ${message}`)
          }
        }
      }
      if (done) break
    }

    yield { kind: 'finish', stopReason: 'error' }
    throw new Error('ChatGPT backend: stream ended before response.completed')
  } finally {
    reader.releaseLock()
  }
}

/**
 * Fail closed unless the backend answers as the SAME model id — the only
 * tolerated difference is a resolved dated snapshot of that exact id
 * (`gpt-5.5` → `gpt-5.5-2026-01-01`). A different id (`gpt-5.5` → `gpt-5.4`,
 * or `gpt-4o`) is a silent substitution and throws. Note: only a trailing
 * `-YYYY-MM-DD` is stripped, so `gpt-5.4` never accepts `gpt-5.4-mini` and
 * `gpt-5.5` never accepts `gpt-5`.
 */
function assertBackendProvenance(requested: string, actual: string): void {
  if (actual === requested) return
  if (actual.replace(/-\d{4}-\d{2}-\d{2}$/, '') === requested) return
  throw new ModelProvenanceError(requested, actual, 'openai-chatgpt')
}

interface StreamUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
}

function readUsage(raw: unknown): { usage: StreamUsage; cacheReadReported: boolean } | null {
  if (!raw || typeof raw !== 'object') return null
  const u = raw as Record<string, unknown>
  const details = u.input_tokens_details as Record<string, unknown> | undefined
  const cached = readNumber(details?.cached_tokens)
  const cacheReadTokens = cached ?? 0
  return {
    cacheReadReported: cached !== undefined,
    usage: {
      // Cached input is reported inside `input_tokens`; Orchentra stores disjoint categories.
      inputTokens: Math.max(0, (readNumber(u.input_tokens) ?? 0) - cacheReadTokens),
      outputTokens: readNumber(u.output_tokens) ?? 0,
      cacheReadTokens,
      cacheCreationTokens: 0,
    },
  }
}

interface ResponsesEvent {
  type?: string
  rate_limits?: unknown
  delta?: unknown
  item?: unknown
  item_id?: unknown
  response?: unknown
  error?: unknown
  message?: unknown
}

function safeParse(text: string, name?: string): ResponsesEvent | null {
  try {
    const parsed = JSON.parse(text) as ResponsesEvent
    if (name === 'codex.rate_limits' && parsed && typeof parsed === 'object' && !parsed.type) parsed.type = name
    return parsed && typeof parsed.type === 'string' ? parsed : null
  } catch {
    return null
  }
}

function readString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

function readNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

// Turn a backend error response into a readable message. Known shapes
// (usage limit, auth) get an actionable sentence; anything else falls back to
// the status + a redacted body so no stray token reaches a log or the UI.
function describeBackendError(status: number, text: string): string {
  const err = parseErrorBody(text)
  if (status === 429 || err?.type === 'usage_limit_reached') {
    const plan = err?.plan_type ? `ChatGPT ${err.plan_type}` : 'ChatGPT'
    const resetsIn =
      typeof err?.resets_in_seconds === 'number' ? ` — resets in ${formatDuration(err.resets_in_seconds)}` : ''
    const resetsAt =
      typeof err?.resets_at === 'number' ? ` (at ${new Date(err.resets_at * 1000).toLocaleString()})` : ''
    return (
      `${plan} usage limit reached${resetsIn}${resetsAt}. ` +
      'Your ChatGPT subscription quota for Codex is used up — wait for the reset, or use an API key ' +
      '(`orchentra login openai --api-key sk-...`).'
    )
  }
  if (status === 401 || status === 403) {
    return 'ChatGPT sign-in was rejected (401/403). Run `orchentra login openai` to sign in again.'
  }
  if (err?.message && /not supported when using Codex with a ChatGPT account|not supported/i.test(err.message)) {
    // A ChatGPT account only exposes a subset of models via the Codex backend.
    return `${err.message} On a ChatGPT plan use \`/model gpt-5.5\` (the current Codex model).`
  }
  if (err?.message) return `ChatGPT backend error (${status}): ${err.message}`
  return `ChatGPT backend error: ${status} ${redactToken(text)}`
}

interface BackendError {
  type?: string
  message?: string
  plan_type?: string
  resets_at?: number
  resets_in_seconds?: number
}

function parseErrorBody(text: string): BackendError | null {
  try {
    const json = JSON.parse(text) as { error?: BackendError | string; detail?: string }
    // Two shapes seen from the backend: {error:{...}} (usage limit) and
    // {detail:"..."} (unsupported model). Normalize both to a message.
    if (json.error && typeof json.error === 'object') return json.error
    if (typeof json.error === 'string') return { message: json.error }
    if (typeof json.detail === 'string') return { message: json.detail }
    return null
  } catch {
    return null
  }
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`
  const mins = Math.round(seconds / 60)
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`
}

// Never let a stray token in an error body reach a log or the UI.
function redactToken(text: string): string {
  return text.replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[redacted]').slice(0, 300)
}

function randomId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `sess_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
}
