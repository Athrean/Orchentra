import { compact, compactWithSummary, shouldCompact } from './compaction'
import type { CompletionPolicy } from './completion-policy'
import type { RuntimeHost } from './conversation-types'
import type { DoneReason, RuntimeEvent } from './events'
import type { ChatMessage } from './provider'
import { quarantineRun } from './quarantine'
import { incrementRetry, recordGateDecision, transitionRunState, type RunState } from './run-state'
import type { ActiveTrace } from './run-trace'
import { traceSpecPath } from './trace-to-spec'

/**
 * ASSERT → GATE portion of the harness diagram. A failed assertion/gate
 * injects concrete feedback for at most two re-plans. A partial pass^k is a
 * flake: CompletionPolicy retries transient partial replays first, then the
 * remaining partial pass is terminally quarantined.
 */
export async function runCompletionGate(
  host: RuntimeHost,
  { trace, lastTraceId }: { trace: ActiveTrace | null; lastTraceId: string | null },
  policy: CompletionPolicy,
  state: RunState,
): Promise<{ state: RunState; events: RuntimeEvent[]; retry?: string; doneReason: DoneReason }> {
  const events: RuntimeEvent[] = []
  let next = transitionRunState(state, 'OBSERVE', host.now())
  events.push({ kind: 'run_state', state: next })
  next = transitionRunState(next, 'ASSERT', host.now())
  events.push({ kind: 'run_state', state: next })
  next = transitionRunState(next, 'GATE', host.now())
  events.push({ kind: 'run_state', state: next })

  let decision = await policy.decide(next, host.now())
  const passes = decision.trials.filter((trial) => trial.passed).length
  if (decision.outcome === 'gate_failed' && passes > 0 && passes < policy.k) {
    decision = {
      ...decision,
      outcome: 'quarantined',
      summary: `${passes}/${policy.k} replay trials passed; quarantined as flaky`,
    }
  }
  next = recordGateDecision(next, decision)
  events.push({ kind: 'gate_decision', decision })

  if (decision.outcome === 'pass') {
    next = transitionRunState(next, 'EMIT', host.now())
    events.push({ kind: 'run_state', state: next })
    // A custom sink may not have a filesystem manifest. It can opt in with
    // its own emitter; otherwise preserve the successful gate without
    // fabricating an artifact that was never written.
    if (!host.deps.traceSink || host.deps.emitTraceSpec) {
      const traceId = trace?.traceId ?? lastTraceId ?? host.config.sessionId
      const emittedPath = traceSpecPath(host.config.cwd, traceId)
      if (trace) trace.pendingEmission = { state: next, decision }
      next = {
        ...next,
        artifacts: [...next.artifacts, { uri: emittedPath, kind: 'file', action: 'created' }],
        updatedAt: host.now(),
      }
    }
    events.push({ kind: 'run_state', state: next })
    return { state: next, events, doneReason: 'stop' }
  }

  if (decision.outcome === 'quarantined') {
    next = transitionRunState(next, 'QUARANTINE', host.now())
    const quarantined = await quarantineRun(host.config.cwd, next, decision)
    next = {
      ...next,
      artifacts: [...next.artifacts, { uri: quarantined.path, kind: 'file', action: 'created' }],
      updatedAt: host.now(),
    }
    events.push({ kind: 'run_state', state: next })
    return { state: next, events, doneReason: 'quarantined' }
  }

  const retryKind = decision.outcome === 'assert_failed' ? 'assertion' : 'gate'
  next = incrementRetry(next, retryKind, host.now())
  const retries = retryKind === 'assertion' ? next.retryCounters.assertion : next.retryCounters.gate
  if (retries <= policy.maxRetries) {
    next = transitionRunState(next, 'PLAN', host.now())
    events.push({ kind: 'run_state', state: next })
    return {
      state: next,
      events,
      retry: `Completion ${retryKind} failed (${decision.summary}). Re-plan, execute missing verification, then assert again. Retry ${retries}/${policy.maxRetries}.`,
      doneReason: 'gate_failed',
    }
  }
  return { state: next, events, doneReason: 'gate_failed' }
}

export async function maybeCompact(
  { config, deps }: RuntimeHost,
  messages: ChatMessage[],
  forced: boolean,
): Promise<CompactedOutput | null> {
  const { contextWindowTokens, compactionThreshold, keepRecentOnCompact } = config
  if (!forced) {
    const needs = shouldCompact(messages, contextWindowTokens, compactionThreshold, config.estimator)
    if (!needs) return null
  }
  const input = {
    messages,
    contextWindowTokens,
    thresholdRatio: compactionThreshold,
    keepRecent: keepRecentOnCompact,
    estimator: config.estimator,
  }
  // A queued explicit compaction preserves its deterministic, no-extra-call
  // behavior. Threshold compaction may use the injected bounded summarizer.
  const r =
    !forced && deps.compactionSummarizer ? await compactWithSummary(input, deps.compactionSummarizer) : compact(input)
  if (!r.compacted) return null
  return r
}

interface CompactedOutput {
  messages: ChatMessage[]
  summary: string
  tokensSaved: number
  droppedCount: number
}
