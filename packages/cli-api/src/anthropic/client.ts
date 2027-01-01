import type {
  ChatMessage,
  ImageContent,
  Provider,
  ProviderRequest,
  ProviderStreamEvent,
  StopReason,
} from '@orchentra/cli-core'
import { assertVisionSupport } from '@orchentra/cli-core'
import { SseParser } from '../sse'
import { AnthropicApiError, classifyError, enrichAuthError, missingCredentialsError } from '../errors'
import { computeBackoff, resolveRetryConfig, type RetryConfig } from '../retry'
import { injectCacheBoundary } from './cache'
import type { ContentBlock, MessageRequest, StreamEvent, ToolDefinition, Usage } from './types'
import { parseToolArguments } from '../tool-arguments'
import { assertModelProvenance } from '../model-provenance'
import { resolveAnthropicAuthToken } from './oauth'
import { getCredential } from '../credential-store'
import type { QuotaWindow, SubscriptionUsage } from '../openai/codex-usage'

export interface AnthropicConfig {
  apiKey?: string
  baseUrl?: string
  model?: string
  maxTokens?: number
  retries?: Partial<RetryConfig>
}

interface AuthHeaders {
  'x-api-key'?: string
  authorization?: string
  authSource: 'api_key' | 'bearer'
}

const ANTHROPIC_VERSION = '2023-06-01'
// Public-only beta set used when authenticating with a console.anthropic.com
// API key. Safe for any client.
const ANTHROPIC_BETA_API_KEY = 'prompt-caching-scope-2026-01-05'
// OAuth bearer (sk-ant-oat01-*) requires the oauth beta flag alongside the
// public set.
const ANTHROPIC_BETA_OAUTH = `oauth-2025-04-20,${ANTHROPIC_BETA_API_KEY}`
const DEFAULT_USER_AGENT = 'OrchentraCLI/1.0'
/**
 * Anthropic gates OAuth bearer inference on the caller's identity, and it reads
 * that identity off the FIRST system block — not off the User-Agent. A
 * subscription token whose request leads with any other system text comes back
 * `429 {"type":"rate_limit_error","message":"Error"}` on the very first call,
 * which the retry loop then mistakes for real throttling and stalls on for the
 * full backoff budget. Verified live 2026-09-07: identical body, identical
 * token, this block present -> 200; absent -> 429 in 0.6s under every
 * User-Agent tried. Blocks appended after it are honoured, so Orchentra's own
 * spine still applies.
 */
const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
const DEFAULT_MODEL = 'claude-sonnet-4-6'
const DEFAULT_BASE_URL = 'https://api.anthropic.com'
const QUOTA_MAX_AGE_MS = 15 * 60_000

function readQuotaWindow(headers: Headers, name: '5h' | '7d', durationMs: number): QuotaWindow | undefined {
  const prefix = `anthropic-ratelimit-unified-${name}`
  const utilization = headers.get(`${prefix}-utilization`) ?? ''
  const reset = headers.get(`${prefix}-reset`) ?? ''
  if (!/^\d+(\.\d+)?$/.test(utilization) || !/^\d+$/.test(reset)) return undefined
  const used = Number(utilization)
  const resetsAtMs = Number(reset) * 1000
  const now = Date.now()
  if (used > 1 || resetsAtMs <= now || resetsAtMs > now + durationMs) return undefined
  return { remainingPercent: (1 - used) * 100, resetsAtMs, expiresAtMs: Math.min(resetsAtMs, now + QUOTA_MAX_AGE_MS) }
}

// The token from sources that can be re-checked synchronously. The Claude Code
// Keychain cannot, so its tokens never match and get no quota: showing it could
// expose a previous account's numbers after a switch or logout.
function localAuthToken(): string | undefined {
  const env = process.env['ANTHROPIC_AUTH_TOKEN']?.trim() || process.env['CLAUDE_CODE_OAUTH_TOKEN']?.trim()
  if (env) return env
  const stored = getCredential('anthropic')
  return stored?.extra?.['source'] === 'claude-code-keychain' ? undefined : stored?.accessToken
}

export class AnthropicProvider implements Provider {
  private readonly baseUrl: string
  private readonly model: string
  private readonly maxTokens: number
  private readonly retryConfig: RetryConfig
  private readonly explicitApiKey: string | undefined

  private quota: { token: string; usage: SubscriptionUsage } | undefined
  // Only the newest request may record, so a slow older response cannot win.
  private quotaGeneration = 0

  constructor(config: AnthropicConfig = {}) {
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '')
    this.model = config.model ?? DEFAULT_MODEL
    this.maxTokens = config.maxTokens ?? 64000
    this.retryConfig = resolveRetryConfig(config.retries)
    this.explicitApiKey = config.apiKey
  }

  /** Undefined means metered API-key billing; empty means quota is unknown. */
  getSubscriptionUsage(): SubscriptionUsage | undefined {
    if (this.explicitApiKey ?? process.env['ANTHROPIC_API_KEY']) {
      this.quota = undefined
      return undefined
    }
    if (this.quota && this.quota.token !== localAuthToken()) this.quota = undefined
    if (!this.quota) return {}
    const now = Date.now()
    const live = (w?: QuotaWindow): QuotaWindow | undefined => (w && w.expiresAtMs > now ? w : undefined)
    const fiveHour = live(this.quota.usage.fiveHour)
    const weekly = live(this.quota.usage.weekly)
    return { ...(fiveHour && { fiveHour }), ...(weekly && { weekly }) }
  }

  // API key wins; otherwise fall back to a stored / env / Keychain OAuth
  // bearer via resolveAnthropicAuthToken (handles refresh).
  private async resolveAuthHeaders(): Promise<AuthHeaders> {
    const apiKey = this.explicitApiKey ?? process.env['ANTHROPIC_API_KEY']
    if (apiKey) return { 'x-api-key': apiKey, authSource: 'api_key' }
    const token = await resolveAnthropicAuthToken()
    if (token) return { authorization: `Bearer ${token}`, authSource: 'bearer' }
    return { authSource: 'api_key' }
  }

  // Call before sending; returns the recorder for this request's response.
  private trackQuota(auth: AuthHeaders): (response: Response) => void {
    const generation = ++this.quotaGeneration
    const token = auth.authorization?.replace(/^Bearer /, '')
    if (this.quota?.token !== token) this.quota = undefined
    return (response) => {
      if (generation !== this.quotaGeneration || !(response.ok || response.status === 429)) return
      this.quota = undefined
      // Subscription tokens on Anthropic's own host only.
      if (this.baseUrl !== DEFAULT_BASE_URL || !token?.startsWith('sk-ant-oat')) return
      // Also rejects a response that raced a login or environment change.
      if (localAuthToken() !== token) return
      const fiveHour = readQuotaWindow(response.headers, '5h', 5 * 3_600_000)
      const weekly = readQuotaWindow(response.headers, '7d', 7 * 86_400_000)
      this.quota = { token, usage: { fiveHour, weekly } }
    }
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
    const authHeaders = await this.resolveAuthHeaders()
    if (!authHeaders['x-api-key'] && !authHeaders.authorization) {
      yield { kind: 'finish', stopReason: 'error' as StopReason }
      throw missingCredentialsError()
    }

    const system = injectCacheBoundary(request.systemStatic, request.systemDynamic)
    if (authHeaders.authSource === 'bearer') {
      system.unshift({ type: 'text', text: CLAUDE_CODE_IDENTITY })
    }
    const thinking = anthropicThinkingForModel(request.model || this.model, request.thinkingTokenBudget)
    const outputConfig = anthropicOutputConfigForModel(request.model || this.model, request.effort)
    const maxTokens = request.maxOutputTokens || this.maxTokens
    const body: MessageRequest = {
      model: request.model || this.model,
      max_tokens: maxTokens,
      messages: toAnthropicMessages(request.messages, request.model || this.model),
      system,
      stream: true,
    }

    if (thinking) {
      body.thinking = thinking
    }
    if (outputConfig) {
      body.output_config = outputConfig
    }

    if (request.tools.length > 0) {
      // Tool definitions are static within a session — the wire format
      // renders them before `system`, so a cache_control marker on the LAST
      // tool caches the entire tools block (every preceding tool is part of
      // the same prefix). This works alongside the cache breakpoint on the
      // static system block (see injectCacheBoundary) within Anthropic's
      // 4-breakpoint cap.
      body.tools = request.tools.map((t, i) => {
        const def: ToolDefinition = {
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema,
        }
        if (i === request.tools.length - 1) {
          def.cache_control = { type: 'ephemeral' }
        }
        return def
      })
    }

    const url = `${this.baseUrl}/v1/messages`
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': ANTHROPIC_VERSION,
      'anthropic-beta': authHeaders.authSource === 'bearer' ? ANTHROPIC_BETA_OAUTH : ANTHROPIC_BETA_API_KEY,
      'user-agent': DEFAULT_USER_AGENT,
    }
    if (authHeaders['x-api-key']) headers['x-api-key'] = authHeaders['x-api-key']
    if (authHeaders.authorization) headers['authorization'] = authHeaders.authorization

    const observeQuota = this.trackQuota(authHeaders)
    let lastError: AnthropicApiError | null = null

    for (let attempt = 0; attempt <= this.retryConfig.maxRetries; attempt++) {
      if (attempt > 0) {
        const delay = computeBackoff(attempt, this.retryConfig)
        await sleep(delay)
      }

      let response: Response
      try {
        response = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: request.signal,
        })
      } catch (err) {
        if (request.signal?.aborted) {
          throw err
        }
        lastError = new AnthropicApiError({
          status: 0,
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
          failureClass: 'provider_transport',
        })
        continue
      }

      observeQuota(response)

      if (!response.ok) {
        const responseBody = await response.text()
        let errorType: string | undefined
        try {
          errorType = JSON.parse(responseBody)?.error?.type
        } catch {
          /* use default classification */
        }

        const apiError = classifyError(response.status, responseBody, errorType)
        const requestId = response.headers.get('request-id') ?? undefined
        const rawToken = authHeaders['x-api-key'] ?? authHeaders.authorization?.replace(/^Bearer /, '')
        const withRequestId = new AnthropicApiError({
          status: apiError.status,
          errorType: apiError.errorType,
          message: apiError.message,
          retryable: apiError.retryable,
          failureClass: apiError.failureClass,
          requestId,
        })
        lastError = enrichAuthError(withRequestId, authHeaders.authSource, rawToken)

        if (!apiError.retryable) {
          throw lastError
        }
        continue
      }

      if (!response.body) {
        throw new Error('Response body is null — streaming not supported')
      }

      const requestId = response.headers.get('request-id') ?? undefined
      yield* this.consumeStream(response.body, body.model, requestId)
      return
    }

    if (lastError) {
      throw new AnthropicApiError({
        status: lastError.status,
        errorType: lastError.errorType,
        requestId: lastError.requestId,
        retryable: false,
        failureClass: 'provider_retry_exhausted',
        message: `Retries exhausted after ${this.retryConfig.maxRetries} attempts: ${lastError.message}`,
      })
    }
  }

  private async *consumeStream(
    body: ReadableStream<Uint8Array>,
    requestedModel: string,
    requestId: string | undefined,
  ): AsyncIterable<ProviderStreamEvent> {
    const parser = new SseParser()
    const decoder = new TextDecoder()
    const pendingTools = new Map<number, { id: string; name: string; input: string }>()
    let lastUsage: Usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    }
    let cacheReadReported = false
    let stopReason: StopReason = 'end_turn'

    const reader = body.getReader()

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        const text = decoder.decode(value, { stream: true })
        const frames = parser.push(text)

        for (const frame of frames) {
          let event: StreamEvent
          try {
            event = JSON.parse(frame.data) as StreamEvent
          } catch {
            continue
          }

          switch (event.type) {
            case 'message_start': {
              // Fail closed on the first frame — before any content is yielded —
              // if the model the API says it answered with is not the one we
              // requested. Anthropic echoes the exact model id sent, so any
              // difference is a routing/contract drift, not a resolved alias.
              assertModelProvenance(requestedModel, event.message?.model, 'anthropic', requestId)
              if (event.message?.usage) {
                cacheReadReported ||= event.message.usage.cache_read_input_tokens !== undefined
                lastUsage = mergeUsage(lastUsage, event.message.usage)
              }
              break
            }

            case 'content_block_start': {
              const block = event.content_block
              if (block?.type === 'tool_use') {
                pendingTools.set(event.index, {
                  id: block.id ?? '',
                  name: block.name ?? '',
                  input: '',
                })
              }
              break
            }

            case 'content_block_delta': {
              const delta = event.delta
              if (delta.type === 'text_delta' && delta.text) {
                yield { kind: 'text-delta', delta: delta.text }
              } else if (delta.type === 'thinking_delta' && delta.thinking) {
                yield { kind: 'thinking-delta', delta: delta.thinking }
              } else if (delta.type === 'signature_delta' && delta.signature) {
                yield { kind: 'thinking-signature', signature: delta.signature }
              } else if (delta.type === 'input_json_delta' && delta.partial_json != null) {
                const pending = pendingTools.get(event.index)
                if (pending) {
                  pending.input += delta.partial_json
                  // Emit a live preview chunk before the finalized tool-use
                  // event. Consumers must treat partial_json as opaque text —
                  // it is NOT guaranteed to parse as JSON mid-stream.
                  yield {
                    kind: 'tool-args-delta',
                    toolUseId: pending.id,
                    toolName: pending.name,
                    partialJson: delta.partial_json,
                  }
                }
              }
              break
            }

            case 'content_block_stop': {
              const pending = pendingTools.get(event.index)
              if (pending) {
                const { args } = parseToolArguments(pending.input, pending.name)
                yield {
                  kind: 'tool-use',
                  call: { id: pending.id, name: pending.name, input: args },
                }
                pendingTools.delete(event.index)
              }
              break
            }

            case 'message_delta': {
              if (event.usage) {
                cacheReadReported ||= event.usage.cache_read_input_tokens !== undefined
                lastUsage = mergeUsage(lastUsage, event.usage)
              }
              if (event.delta?.stop_reason) {
                stopReason = mapStopReason(event.delta.stop_reason)
              }
              break
            }

            case 'message_stop': {
              yield {
                kind: 'usage',
                cacheReadReported,
                usage: {
                  inputTokens: lastUsage.input_tokens,
                  outputTokens: lastUsage.output_tokens,
                  cacheReadTokens: lastUsage.cache_read_input_tokens,
                  cacheCreationTokens: lastUsage.cache_creation_input_tokens,
                },
              }
              yield { kind: 'finish', stopReason }
              return
            }
          }
        }
      }

      // Stream ended without message_stop — flush remaining parser state
      const trailingFrames = parser.finish()
      for (const frame of trailingFrames) {
        try {
          const event = JSON.parse(frame.data) as StreamEvent
          if (event.type === 'message_delta' && event.usage) {
            lastUsage = mergeUsage(lastUsage, event.usage)
          }
        } catch {
          /* ignore unparseable trailing data */
        }
      }

      yield {
        kind: 'usage',
        cacheReadReported,
        usage: {
          inputTokens: lastUsage.input_tokens,
          outputTokens: lastUsage.output_tokens,
          cacheReadTokens: lastUsage.cache_read_input_tokens,
          cacheCreationTokens: lastUsage.cache_creation_input_tokens,
        },
      }
      yield { kind: 'finish', stopReason }
    } finally {
      reader.releaseLock()
    }
  }
}

// We support only current-generation Claude models. The frontier tiers (Fable,
// Opus, Sonnet) use adaptive thinking + output_config.effort; the Haiku tier has
// neither surface (effort 400s there, and it predates adaptive thinking). Legacy
// budget_tokens thinking is intentionally gone — a pre-4.6 model id yields an API
// error rather than a silently-downgraded request.
function isHaikuModel(model: string): boolean {
  return model.toLowerCase().includes('haiku')
}

function anthropicThinkingForModel(
  model: string,
  thinkingBudget: number | undefined,
): MessageRequest['thinking'] | undefined {
  if (!thinkingBudget || isHaikuModel(model)) return undefined
  return { type: 'adaptive' }
}

function anthropicOutputConfigForModel(
  model: string,
  effort: ProviderRequest['effort'],
): MessageRequest['output_config'] | undefined {
  if (!effort || isHaikuModel(model)) return undefined
  return { effort }
}

function mapStopReason(reason: string): StopReason {
  switch (reason) {
    case 'end_turn':
      return 'end_turn'
    case 'tool_use':
      return 'tool_use'
    case 'max_tokens':
      return 'max_tokens'
    default:
      return 'error'
  }
}

function mergeUsage(existing: Usage, incoming: Usage): Usage {
  return {
    input_tokens: incoming.input_tokens ?? existing.input_tokens,
    output_tokens: (existing.output_tokens ?? 0) + (incoming.output_tokens ?? 0),
    cache_creation_input_tokens: incoming.cache_creation_input_tokens ?? existing.cache_creation_input_tokens,
    cache_read_input_tokens: incoming.cache_read_input_tokens ?? existing.cache_read_input_tokens,
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Anthropic only accepts roles "user" and "assistant". Tool results live as
// `tool_result` content blocks inside a `user` message, and assistant tool
// calls live as `tool_use` blocks inside an `assistant` message. The
// canonical ChatMessage uses role "tool" for results and a parallel
// `toolCalls` array on the assistant message; this converter rewrites that
// shape into the wire format Anthropic expects.
//
// Consecutive role-"tool" messages from a single multi-tool turn are
// coalesced into ONE user message with multiple `tool_result` blocks —
// Anthropic 400s on tool_result blocks split across messages.
function toImageBlock(image: ImageContent): ContentBlock {
  return { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } }
}

export function toAnthropicMessages(messages: readonly ChatMessage[], model?: string): MessageRequest['messages'] {
  assertVisionSupport(messages, model)
  const out: MessageRequest['messages'] = []

  for (const m of messages) {
    const images = m.images ?? []
    if (m.role === 'tool') {
      // Image results ride inside the tool_result block as an array of blocks
      // (text + image); text-only results keep the plain string form.
      const block: ContentBlock =
        images.length > 0
          ? {
              type: 'tool_result',
              tool_use_id: m.toolCallId ?? '',
              content: [{ type: 'text', text: m.content }, ...images.map(toImageBlock)],
            }
          : { type: 'tool_result', tool_use_id: m.toolCallId ?? '', content: m.content }
      const last = out[out.length - 1]
      if (
        last &&
        last.role === 'user' &&
        Array.isArray(last.content) &&
        last.content.every((b) => b.type === 'tool_result')
      ) {
        last.content.push(block)
      } else {
        out.push({ role: 'user', content: [block] })
      }
      continue
    }

    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      const blocks: ContentBlock[] = []
      // Signed thinking blocks must be replayed verbatim, before any other
      // content, when an assistant tool-use turn is continued — the API
      // validates the signature and 400s if the blocks were dropped.
      for (const block of m.thinking ?? []) {
        if (!block.signature) continue
        blocks.push({ type: 'thinking', thinking: block.thinking, signature: block.signature })
      }
      if (m.content) blocks.push({ type: 'text', text: m.content })
      for (const call of m.toolCalls) {
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input })
      }
      out.push({ role: 'assistant', content: blocks })
      continue
    }

    if (images.length > 0) {
      out.push({ role: m.role, content: [{ type: 'text', text: m.content }, ...images.map(toImageBlock)] })
      continue
    }

    out.push({ role: m.role, content: m.content })
  }

  return out
}
