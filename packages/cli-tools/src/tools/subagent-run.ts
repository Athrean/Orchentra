import {
  type ChatMessage,
  type DoneReason,
  type GateDecisionRecord,
  type Provider,
  type RunState,
  type RuntimeEvent,
  type ToolContext,
  type UsageTotals,
  CompletionPolicy,
  ConversationRuntime,
  RuntimeBudget,
  buildSystemPrompt,
  emptyUsage,
  totalTokens,
} from '@orchentra/cli-core'
import { isRateLimitError } from '@orchentra/cli-api'
import type { SubagentRole } from './subagent-roles'

export const MAX_ITERATIONS_PER_SUBAGENT = 10
const SUBAGENT_MAX_OUTPUT_TOKENS = 4096

export interface SubagentRunOutcome {
  text: string
  isError: boolean
  rateLimited?: boolean
  doneReason?: DoneReason
  toolCalls?: number
  /** Trace id of the child run, linking its trace dir from the parent manifest. */
  traceId?: string
  /** Completion-gate decision when the child ran under a CompletionPolicy. */
  gate?: GateDecisionRecord
  /** This child and all of its descendants' provider spend, fed into the parent budget live. */
  usage: UsageTotals
  /** Per-model estimated cost, or undefined when any participating model has no published pricing. */
  costUsd: number | undefined
}

export interface SubagentRunOptions {
  completionPolicy?: CompletionPolicy
  /** Restored conversation for a resumed child; `prompt` becomes the continuation message. */
  priorMessages?: ChatMessage[]
  /** Restored durable state for a resumed child. */
  runState?: RunState
  resume?: boolean
  /** Hands out the live runtime before the run starts, e.g. for mid-run steering. */
  onRuntime?: (runtime: ConversationRuntime) => void
  /** Observes every runtime event, e.g. for transcript persistence. */
  onEvent?: (event: RuntimeEvent) => void
  /** External cancel: aborting it stops the run cleanly (doneReason 'aborted'). */
  signal?: AbortSignal
}

export async function runSubagent(
  prompt: string,
  model: string,
  ctx: ToolContext,
  role: SubagentRole,
  options: SubagentRunOptions = {},
): Promise<SubagentRunOutcome> {
  // The runtime reports stream failures as message strings, so wrap the
  // provider to keep the thrown error's type for rate-limit classification.
  let thrown: unknown
  const provider: Provider = {
    stream(request) {
      const source = ctx.provider!
      return (async function* () {
        try {
          yield* source.stream(request)
        } catch (err) {
          thrown = err
          throw err
        }
      })()
    },
  }

  let usage = emptyUsage()
  let costUsd: number | undefined
  try {
    const abort = new AbortController()
    const childBudget = new RuntimeBudget({
      maxSteps: MAX_ITERATIONS_PER_SUBAGENT,
      maxTokens: 200_000,
      model,
    })
    // Let an external caller (agent_control interrupt) cancel the run: link its
    // signal into the same controller the budget-exhaustion path already uses.
    if (options.signal) {
      if (options.signal.aborted) abort.abort()
      else options.signal.addEventListener('abort', () => abort.abort(), { once: true })
    }
    const runtime = new ConversationRuntime(
      {
        model,
        maxOutputTokens: SUBAGENT_MAX_OUTPUT_TOKENS,
        contextWindowTokens: model === ctx.model ? (ctx.contextWindowTokens ?? 200_000) : 200_000,
        compactionThreshold: 0.8,
        keepRecentOnCompact: 6,
        toolOutputBudgetChars: ctx.toolOutputBudgetChars,
        budget: { maxSteps: MAX_ITERATIONS_PER_SUBAGENT, maxTokens: 200_000, model },
        sessionId: ctx.sessionId,
        cwd: ctx.cwd,
        providerName: ctx.providerName,
        harnessVersion: ctx.harnessVersion,
      },
      {
        provider,
        tools: ctx.tools!,
        systemPrompt: buildSystemPrompt({
          staticParts: [
            role.focus,
            ctx.spinePrompt ?? '',
            'Complete the delegated scope only. Do not push or perform destructive git operations.',
          ],
          dynamicParts: [],
        }),
        sharedState: ctx.sharedState,
        askUser: ctx.askUser,
        permissionMode: ctx.permissionMode,
        ...ctx.childPermissions,
        spinePrompt: ctx.spinePrompt,
        workspaceRoots: ctx.workspaceRoots,
        subagentDepth: ctx.subagentDepth,
        quirks: ctx.quirks,
        // Only when the host injected one (tests route sub-agents to a no-op
        // sink). Unset in production so each sub-agent builds its own on-disk
        // trace dir and lastTraceId links back into the parent manifest.
        ...(ctx.traceSink ? { traceSink: ctx.traceSink } : {}),
        budget: childBudget,
        signal: abort.signal,
      },
    )
    options.onRuntime?.(runtime)

    let buf = ''
    let resultText = ''
    let toolCallsDone = 0
    let doneReason: DoneReason = 'stop'
    let errorMessage = ''
    let gate: GateDecisionRecord | undefined
    let chargedByModel = new Map<string, UsageTotals>()
    const syncParentUsage = (): void => {
      const currentByModel = childBudget.currentUsageByModel
      for (const [usageModel, current] of Array.from(currentByModel)) {
        const delta = usageDifference(current, chargedByModel.get(usageModel) ?? emptyUsage())
        if (totalTokens(delta) > 0) ctx.budget?.addUsage(delta, usageModel)
      }
      chargedByModel = new Map(currentByModel)
      usage = childBudget.currentUsage
      costUsd = childBudget.snapshot().costUsd
      // Do not relabel a provider failure as an abort. This preserves the
      // rate-limit classification used by the sub-agent pool.
      if (!errorMessage && ctx.budget?.snapshot().exhausted) abort.abort()
    }

    for await (const ev of runtime.run({
      userMessage: prompt,
      completionPolicy: options.completionPolicy,
      priorMessages: options.priorMessages,
      runState: options.runState,
      resume: options.resume,
    })) {
      options.onEvent?.(ev)
      if (ev.kind === 'text') {
        buf += ev.delta
      } else if (ev.kind === 'tool_result') {
        toolCallsDone++
        buf = ''
      } else if (ev.kind === 'gate_decision') {
        gate = ev.decision
      } else if (ev.kind === 'usage') {
        // Synchronize the child's per-model ledger, including spend from
        // nested descendants, without charging any entry twice.
        syncParentUsage()
      } else if (ev.kind === 'error') {
        errorMessage = ev.message
      } else if (ev.kind === 'done') {
        doneReason = ev.reason
        syncParentUsage()
      }
    }
    syncParentUsage()
    if (buf) resultText = buf
    const traceId = runtime.lastTraceId ?? undefined

    if (doneReason === 'error') {
      return {
        text: `agent error: ${errorMessage || 'provider stream failed'}`,
        isError: true,
        rateLimited: isRateLimitError(thrown),
        doneReason,
        toolCalls: toolCallsDone,
        traceId,
        usage,
        costUsd,
      }
    }
    if (doneReason === 'loop_detected') {
      return {
        text: resultText || `Sub-agent stopped: repeated tool-call loop detected after ${toolCallsDone} tool call(s).`,
        isError: true,
        doneReason,
        toolCalls: toolCallsDone,
        traceId,
        usage,
        costUsd,
      }
    }
    if (doneReason === 'aborted') {
      return {
        text: resultText || `Sub-agent stopped: parent budget exhausted after ${toolCallsDone} tool call(s).`,
        isError: false,
        doneReason,
        toolCalls: toolCallsDone,
        traceId,
        usage,
        costUsd,
      }
    }
    if (doneReason === 'gate_failed' || doneReason === 'quarantined') {
      return {
        text: resultText || `Sub-agent failed its completion gate: ${gate?.summary ?? doneReason}`,
        isError: true,
        doneReason,
        toolCalls: toolCallsDone,
        traceId,
        gate,
        usage,
        costUsd,
      }
    }
    return {
      text: resultText || `Sub-agent completed (${toolCallsDone} tool call(s)).`,
      isError: false,
      doneReason,
      toolCalls: toolCallsDone,
      traceId,
      gate,
      usage,
      costUsd,
    }
  } catch (e) {
    return {
      text: `agent error: ${(e as Error).message}`,
      isError: true,
      rateLimited: isRateLimitError(e),
      doneReason: 'error',
      toolCalls: 0,
      usage,
      costUsd,
    }
  }
}

function usageDifference(current: UsageTotals, previous: UsageTotals): UsageTotals {
  return {
    inputTokens: Math.max(0, current.inputTokens - previous.inputTokens),
    outputTokens: Math.max(0, current.outputTokens - previous.outputTokens),
    cacheReadTokens: Math.max(0, current.cacheReadTokens - previous.cacheReadTokens),
    cacheCreationTokens: Math.max(0, current.cacheCreationTokens - previous.cacheCreationTokens),
  }
}
