import type { RuntimeBudget } from './budget'
import type { RuntimeHost } from './conversation-types'
import { addUsage, emptyUsage, type RuntimeEvent, type ToolCall, type UsageTotals } from './events'
import type { ProviderStreamEvent, ThinkingBlock } from './provider'
import type { RlmSession } from './rlm-session'

export interface TurnResult {
  text: string
  toolCalls: ToolCall[]
  thinking: ThinkingBlock[]
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'error'
  error: boolean
}

/** Yields the turn's events as they stream in and returns what the turn produced. */
export async function* runTurn(
  { config, deps }: Pick<RuntimeHost, 'config' | 'deps'>,
  run: Pick<RlmSession, 'speculativeTools'>,
  stream: AsyncIterable<ProviderStreamEvent>,
  budget: RuntimeBudget,
): AsyncGenerator<RuntimeEvent, TurnResult, void> {
  let text = ''
  const toolCalls: ToolCall[] = []
  const thinking: ThinkingBlock[] = []
  let currentThinking = ''
  let usage: UsageTotals = emptyUsage()
  let cacheReadReported = true
  let stopReason: TurnResult['stopReason'] = 'end_turn'
  let error = false
  let providerError: Extract<RuntimeEvent, { kind: 'error' }> | undefined
  let firstStreamedToolId: string | undefined

  try {
    for await (const ev of stream) {
      if (ev.kind === 'text-delta') {
        text += ev.delta
        yield { kind: 'text', delta: ev.delta }
      } else if (ev.kind === 'thinking-delta') {
        currentThinking += ev.delta
        yield { kind: 'reasoning', delta: ev.delta }
      } else if (ev.kind === 'thinking-signature') {
        // The signature closes the current thinking block; both must be
        // replayed verbatim on the next request of a tool-use continuation.
        thinking.push({ thinking: currentThinking, signature: ev.signature })
        currentThinking = ''
      } else if (ev.kind === 'reasoning-item') {
        thinking.push({
          thinking: currentThinking || ev.summary || '',
          ...(ev.id ? { id: ev.id } : {}),
          encryptedContent: ev.encryptedContent,
          ...(ev.encryptedSource !== undefined ? { encryptedSource: ev.encryptedSource } : {}),
        })
        currentThinking = ''
      } else if (ev.kind === 'tool-use') {
        firstStreamedToolId ??= ev.call.id
        toolCalls.push(ev.call)
        yield { kind: 'tool_use', call: ev.call }
      } else if (ev.kind === 'tool-args-delta') {
        firstStreamedToolId ??= ev.toolUseId
        if (ev.toolUseId === firstStreamedToolId) {
          run.speculativeTools?.observe(ev.toolUseId, ev.toolName, ev.partialJson)
        }
        yield {
          kind: 'tool_args_delta',
          toolUseId: ev.toolUseId,
          toolName: ev.toolName,
          partialJson: ev.partialJson,
        }
      } else if (ev.kind === 'usage') {
        usage = addUsage(usage, ev.usage)
        if (
          ev.usage.inputTokens + ev.usage.cacheReadTokens + ev.usage.cacheCreationTokens > 0 &&
          ev.cacheReadReported !== true
        )
          cacheReadReported = false
      } else if (ev.kind === 'finish') {
        stopReason = ev.stopReason
        if (ev.stopReason === 'error') error = true
      }
    }
  } catch (err) {
    error = true
    if (!deps.signal?.aborted) {
      deps.quirks?.record(config.model, 'provider_error')
      providerError = {
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
        retryable: false,
      }
    }
  }

  if (currentThinking) {
    thinking.push({ thinking: currentThinking })
  }

  // A read predicted after a write in the same provider batch could be
  // stale. Only the first finalized call can reuse streaming-time work.
  await run.speculativeTools?.retainOnly(error ? undefined : toolCalls[0]?.id)
  budget.addUsage(usage, config.model)
  const usageEvent: RuntimeEvent = {
    kind: 'usage',
    step: budget.currentSteps,
    turn: usage,
    cumulative: budget.currentUsage,
    cacheReadReported,
  }
  if (providerError) yield providerError
  yield usageEvent
  return { text, toolCalls, thinking, stopReason, error }
}
