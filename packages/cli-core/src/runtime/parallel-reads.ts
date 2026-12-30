import {
  canEffectsRunConcurrently,
  inferToolEffects,
  isEffectParallelCommutative,
  type CapabilityEffect,
} from '../permissions/effects'
import type { RuntimeBudget } from './budget'
import type { ToolCall } from './events'
import { ProgramOperationScheduler } from './program-scheduler'
import { allowedWithoutPrompt, runProviderTool, type ToolDispatchHost } from './tool-dispatch'
import { isParallelSafe, normalizeToolScheduling } from './tools'

/** A call that is already running while its events wait for their turn in call order. */
export interface StartedToolCall {
  /** When the batch was launched, so a span includes any wait for a free slot. */
  readonly startedAt: string
  readonly outcome: Promise<Awaited<ReturnType<typeof runProviderTool>> & { endedAt: string }>
}

export interface ParallelBatch {
  /** In call order; the caller takes them off the front. */
  readonly started: StartedToolCall[]
  /** Drops the calls still queued and waits for the running ones. */
  close(): Promise<void>
}

/**
 * Starts the read-only calls at the head of `calls` together and returns them in
 * call order. The first call that is not provably safe to overlap ends the batch.
 * Returns nothing when fewer than two calls qualify, leaving them to run serially.
 * The caller must `close` the batch however it stops consuming it.
 */
export async function startParallelReads(
  host: ToolDispatchHost,
  calls: readonly ToolCall[],
  budget: RuntimeBudget,
): Promise<ParallelBatch | undefined> {
  const batch: ToolCall[] = []
  let previousEffects: ReadonlySet<CapabilityEffect> | undefined
  for (const call of calls) {
    const nextEffects = parallelEffects(host, call)
    if (!nextEffects) break
    if (previousEffects && !canEffectsRunConcurrently(previousEffects, nextEffects)) break
    if (!(await allowedWithoutPrompt(host, call, budget))) break
    previousEffects = nextEffects
    batch.push(call)
  }
  if (batch.length < 2) return undefined

  const scheduler = new ProgramOperationScheduler()
  const startedAt = host.now()
  let stopped = false
  const run = async (call: ToolCall): Promise<Awaited<StartedToolCall['outcome']>> => {
    // Only reachable once nothing will read this result.
    if (stopped) {
      return { payload: { id: call.id, content: 'not started', isError: true }, endedAt: host.now() }
    }
    try {
      return { ...(await runProviderTool(host, call, budget)), endedAt: host.now() }
    } catch (err) {
      // Set before the slot frees up, so the next queued call sees it.
      stopped = true
      throw err
    }
  }
  return {
    started: batch.map((call) => ({
      startedAt,
      outcome: scheduler.schedule({ parallelSafe: true, resourceClass: 'filesystem' }, () => run(call)),
    })),
    close: () => {
      stopped = true
      return scheduler.close()
    },
  }
}

function parallelEffects(host: ToolDispatchHost, call: ToolCall): ReadonlySet<CapabilityEffect> | undefined {
  const scheduling = normalizeToolScheduling(host.deps.tools.scheduling?.(call.name))
  // Context reads are in-memory, and they append trace events while they run.
  if (!isParallelSafe(scheduling) || scheduling.resourceClass === 'context') return undefined
  // Registry facts cannot override a built-in barrier or a mutating command.
  const effects = inferToolEffects(call, scheduling)
  if (!isEffectParallelCommutative(effects)) return undefined
  // Hooks are arbitrary commands that may rely on running one call at a time.
  if (host.deps.hookRunner?.allowsSpeculativeTool(call.name) === false) return undefined
  return effects
}
