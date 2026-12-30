// OpenAI Responses API client. Several gateway-hosted families (GPT, Grok,
// Muse Spark) are served only at `/v1/responses`, which is a different wire
// protocol from `/v1/chat/completions`: input items instead of messages,
// `output` items instead of choices, and typed SSE events instead of deltas.
// Sending a chat/completions body to those models fails opaquely, so they get
// their own converter rather than a coerced one.

import { assertVisionSupport } from '@orchentra/cli-core'
import type {
  ChatMessage,
  EffortTier,
  Provider,
  ProviderRequest,
  ProviderStreamEvent,
  StopReason,
  UsageTotals,
} from '@orchentra/cli-core'
import { assertModelProvenance } from '../model-provenance'
import { resolveOpenAiApiKeyFromCodex } from '../openai/codex-oauth'
import { parseToolArguments } from '../tool-arguments'
import { SseParser } from '../sse'
import { newSessionId } from '../session-id'
import { isRetryableStatus } from '../errors'
import { getCredential, type ProviderKey } from '../credential-store'
import { fetchWithRetry, resolveRetryConfig, type RetryConfig } from '../retry'

export interface ResponsesConfig {
  readonly providerName: string
  readonly apiKeyEnv: string
  readonly baseUrlEnv: string
  readonly defaultBaseUrl: string
  /** Routing prefix stripped before the model id goes on the wire. */
  readonly modelPrefix?: string
  /**
   * Header carrying a per-conversation routing id. The Zen gateway rejects a
   * request without one ("Request is missing x-opencode-session and cannot be
   * routed efficiently"), and the id is what gives a conversation cache
   * affinity, so it is generated once per provider instance, not per request.
   */
  readonly sessionHeader?: string
  /** Retry budget override; env and defaults fill in what is not set here. */
  readonly retries?: Partial<RetryConfig>
  /**
   * Credential-store entry to fall back on when the env var is unset, so a key
   * saved by `orchentra login` works without exporting anything.
   */
  readonly credentialKey?: ProviderKey
}

export const OPENAI_RESPONSES_CONFIG: ResponsesConfig = {
  providerName: 'OpenAI',
  apiKeyEnv: 'OPENAI_API_KEY',
  baseUrlEnv: 'OPENAI_BASE_URL',
  defaultBaseUrl: 'https://api.openai.com/v1',
  credentialKey: 'openai',
}

function responsesSource(config: ResponsesConfig, baseUrl = config.defaultBaseUrl): string {
  return `${config.providerName}:${baseUrl}`
}

interface ResponsesUsage {
  input_tokens?: number
  output_tokens?: number
  input_tokens_details?: { cached_tokens?: number }
}

interface ResponsesItem {
  type?: string
  id?: string
  encrypted_content?: string
  summary?: unknown
  name?: string
  call_id?: string
  arguments?: string
}

interface ResponsesEvent {
  type?: string
  delta?: string
  item?: ResponsesItem
  item_id?: string
  message?: string
  error?: { message?: string }
  response?: {
    model?: string
    status?: string
    usage?: ResponsesUsage
    incomplete_details?: { reason?: string }
    error?: { message?: string }
  }
}

export class ResponsesProvider implements Provider {
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly encryptedSource: string
  private readonly sessionId = newSessionId()

  constructor(
    private readonly config: ResponsesConfig,
    apiKey?: string,
    baseUrl?: string,
  ) {
    const stored = config.credentialKey ? getCredential(config.credentialKey) : null
    this.apiKey =
      apiKey ||
      process.env[config.apiKeyEnv]?.trim() ||
      stored?.apiKey ||
      (config.credentialKey === 'openai' ? (resolveOpenAiApiKeyFromCodex() ?? '') : '')
    this.baseUrl = (baseUrl || process.env[config.baseUrlEnv]?.trim() || config.defaultBaseUrl).replace(/\/$/, '')
    this.encryptedSource = responsesSource(config, this.baseUrl)
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
    const wireModel = this.stripPrefix(request.model)
    const encryptedSource = this.config.modelPrefix
      ? `${this.encryptedSource}#${wireModel.split('-')[0]?.toLowerCase() ?? ''}`
      : this.encryptedSource
    const body = buildResponsesBody({ ...request, model: wireModel }, this.sessionId, encryptedSource)
    const response = await fetchWithRetry(
      () =>
        fetch(`${this.baseUrl}/responses`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
            ...(this.config.sessionHeader ? { [this.config.sessionHeader]: this.sessionId } : {}),
          },
          body: JSON.stringify(body),
          signal: request.signal,
        }),
      isRetryableStatus,
      { config: resolveRetryConfig(this.config.retries), ...(request.signal ? { signal: request.signal } : {}) },
    )

    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '')
      yield { kind: 'finish', stopReason: 'error' as StopReason }
      throw new Error(`${this.config.providerName} API error: ${response.status} ${text}`)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const parser = new SseParser()
    // A function call's name arrives on `output_item.added` while its arguments
    // stream separately, so the id → name map is what lets an argument delta be
    // attributed before the item completes.
    const pending = new Map<string, { name: string; callId: string; args: string }>()
    let verified = false
    let streamedThinking = false
    let sawToolCall = false
    let stopReason: StopReason = 'end_turn'

    while (true) {
      const { done, value } = await reader.read()
      const frames = done ? parser.finish() : parser.push(decoder.decode(value, { stream: true }))
      for (const frame of frames) {
        const event = safeParse(frame.data)
        if (!event) continue
        if (event.type === 'error' || event.type === 'response.failed') {
          if (event.response?.usage) yield { kind: 'usage', ...convertUsage(event.response.usage) }
          const message =
            event.response?.error?.message ??
            event.error?.message ??
            event.message ??
            `${this.config.providerName} stream failed`
          yield { kind: 'finish', stopReason: 'error' }
          throw new Error(`${this.config.providerName} API error: ${message}`)
        }
        if (!verified && event.response?.model) {
          // OpenAI can resolve the exact requested alias to a dated snapshot.
          const actual = event.response.model
          if (this.config.credentialKey !== 'openai' || actual.replace(/-\d{4}-\d{2}-\d{2}$/, '') !== wireModel) {
            assertModelProvenance(wireModel, actual, this.config.providerName)
          }
          verified = true
        }

        switch (event.type) {
          case 'response.output_text.delta':
            if (event.delta) yield { kind: 'text-delta', delta: event.delta }
            break

          case 'response.reasoning_summary_text.delta':
          case 'response.reasoning_text.delta':
            if (event.delta) {
              streamedThinking = true
              yield { kind: 'thinking-delta', delta: event.delta }
            }
            break

          case 'response.output_item.added': {
            const id = event.item?.id ?? event.item_id
            if (event.item?.type === 'function_call' && id) {
              pending.set(id, {
                name: event.item.name ?? '',
                callId: event.item.call_id ?? id,
                args: event.item.arguments ?? '',
              })
            }
            break
          }

          case 'response.function_call_arguments.delta': {
            const entry = event.item_id ? pending.get(event.item_id) : undefined
            if (entry && event.delta) {
              entry.args += event.delta
              yield {
                kind: 'tool-args-delta',
                toolUseId: entry.callId,
                toolName: entry.name,
                partialJson: event.delta,
              }
            }
            break
          }

          case 'response.output_item.done': {
            if (event.item?.type === 'reasoning') {
              const reasoning = reasoningItem(event.item, streamedThinking, encryptedSource)
              streamedThinking = false
              if (reasoning) yield reasoning
              break
            }
            if (event.item?.type !== 'function_call') break
            const id = event.item.id ?? event.item_id
            const entry = id ? pending.get(id) : undefined
            const callId = event.item.call_id ?? entry?.callId ?? id ?? ''
            const name = event.item.name ?? entry?.name ?? ''
            const { args } = parseToolArguments(event.item.arguments ?? entry?.args, name)
            if (id) pending.delete(id)
            sawToolCall = true
            yield { kind: 'tool-use', call: { id: callId, name, input: args } }
            break
          }

          case 'response.completed':
          case 'response.incomplete': {
            const usage = event.response?.usage
            if (usage) yield { kind: 'usage', ...convertUsage(usage) }
            if (event.response?.incomplete_details?.reason === 'max_output_tokens') stopReason = 'max_tokens'
            else if (sawToolCall) stopReason = 'tool_use'
            yield { kind: 'finish', stopReason }
            return
          }
        }
      }
      if (done) break
    }

    yield { kind: 'finish', stopReason: 'error' }
    throw new Error(`${this.config.providerName} API error: stream ended before response.completed`)
  }

  private stripPrefix(model: string): string {
    const prefix = this.config.modelPrefix
    return prefix && model.startsWith(prefix) ? model.slice(prefix.length) : model
  }
}

/** Cached input is reported inside `input_tokens`; Orchentra stores disjoint categories. */
function convertUsage(usage: ResponsesUsage): { usage: UsageTotals; cacheReadReported: boolean } {
  const cacheReadTokens = usage.input_tokens_details?.cached_tokens ?? 0
  return {
    cacheReadReported: usage.input_tokens_details?.cached_tokens !== undefined,
    usage: {
      inputTokens: Math.max(0, (usage.input_tokens ?? 0) - cacheReadTokens),
      outputTokens: usage.output_tokens ?? 0,
      cacheReadTokens,
      cacheCreationTokens: 0,
    },
  }
}

export function buildResponsesBody(
  request: ProviderRequest,
  sessionId?: string,
  encryptedSource?: string,
): Record<string, unknown> {
  return buildResponsesPayload(request, sessionId, 'api', encryptedSource)
}

/** The ChatGPT backend shares the Responses protocol but has stricter request options. */
export function buildResponsesPayload(
  request: ProviderRequest,
  sessionId: string | undefined,
  target: 'api' | 'codex',
  encryptedSource: string | undefined,
): Record<string, unknown> {
  assertVisionSupport(request.messages, request.model)
  const instructions = [request.systemStatic, request.systemDynamic].filter((part) => part.trim()).join('\n\n')
  const input = request.messages.flatMap((message) => toInputItems(message, target, encryptedSource))
  const body: Record<string, unknown> = {
    model: request.model,
    input,
    stream: true,
    store: false,
  }
  if (target === 'api') body.max_output_tokens = request.maxOutputTokens
  if (sessionId) body.prompt_cache_key = sessionId
  if (instructions) body.instructions = instructions
  if (request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      ...(target === 'codex' ? { strict: false } : {}),
    }))
    if (target === 'codex') body.tool_choice = 'auto'
    body.parallel_tool_calls = true
  }
  if (request.effort) body.reasoning = { effort: mapEffort(request.effort, request.model), summary: 'auto' }
  if (request.effort || input.some((item) => item.type === 'reasoning')) {
    body.include = ['reasoning.encrypted_content']
  }
  return body
}

/** Responses input is a flat item list: reasoning precedes the assistant's text and calls. */
function toInputItems(
  message: ChatMessage,
  target: 'api' | 'codex',
  encryptedSource: string | undefined,
): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = []
  if (message.role !== 'assistant') {
    const images = (message.images ?? []).map((image) => ({
      type: 'input_image',
      image_url: `data:${image.mediaType};base64,${image.data}`,
    }))
    if (message.role === 'tool') {
      items.push({ type: 'function_call_output', call_id: message.toolCallId ?? '', output: message.content })
      if (images.length) items.push({ role: 'user', content: images })
    } else if (images.length || target === 'codex') {
      const text = message.content ? [{ type: 'input_text', text: message.content }] : []
      items.push({ ...(target === 'codex' ? { type: 'message' } : {}), role: 'user', content: [...text, ...images] })
    } else if (message.content.trim()) {
      items.push({ role: 'user', content: message.content })
    }
    return items
  }

  for (const block of message.thinking ?? []) {
    if (!block.encryptedContent) continue
    // Only the standalone builder accepts untagged history. Providers always supply their source.
    const matchesSource =
      encryptedSource === undefined
        ? block.encryptedSource === undefined || block.encryptedSource === responsesSource(OPENAI_RESPONSES_CONFIG)
        : block.encryptedSource === encryptedSource
    if (!matchesSource) continue
    items.push({
      type: 'reasoning',
      ...(block.id ? { id: block.id } : {}),
      encrypted_content: block.encryptedContent,
      summary: block.thinking ? [{ type: 'summary_text', text: block.thinking }] : [],
    })
  }
  if (message.content.trim()) {
    items.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: message.content }] })
  }
  for (const call of message.toolCalls ?? []) {
    items.push({
      type: 'function_call',
      call_id: call.id,
      name: call.name,
      arguments: typeof call.input === 'string' ? call.input : JSON.stringify(call.input ?? {}),
    })
  }
  return items
}

function mapEffort(effort: EffortTier, model: string): EffortTier {
  if (effort !== 'max' && effort !== 'xhigh') return effort
  return /^(?:gpt-(?:5\.(?:[2-9]|\d{2})|[6-9])|codex)/i.test(model) ? 'xhigh' : 'high'
}

export function reasoningItem(
  item: { id?: unknown; encrypted_content?: unknown; summary?: unknown },
  streamedThinking: boolean,
  encryptedSource: string,
): Extract<ProviderStreamEvent, { kind: 'reasoning-item' }> | undefined {
  if (typeof item.encrypted_content !== 'string' || !item.encrypted_content) return
  const summary =
    !streamedThinking && Array.isArray(item.summary)
      ? item.summary
          .filter((part) => typeof part?.text === 'string')
          .map((part) => part.text)
          .join('\n')
      : undefined
  return {
    kind: 'reasoning-item',
    ...(typeof item.id === 'string' ? { id: item.id } : {}),
    encryptedContent: item.encrypted_content,
    encryptedSource,
    ...(summary ? { summary } : {}),
  }
}

function safeParse(data: string): ResponsesEvent | null {
  if (!data || data === '[DONE]') return null
  try {
    return JSON.parse(data) as ResponsesEvent
  } catch {
    return null
  }
}
