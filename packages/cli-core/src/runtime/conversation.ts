import { randomUUID } from 'node:crypto'
import { RuntimeBudget, exhaustionReason } from './budget'
import type { DoneReason, RuntimeEvent } from './events'
import { LoopDetector } from './loop-detector'
import { capturePrefixShape } from './optimization'
import { buildManifest, createActiveTrace, recordManifestSignals, type ActiveTrace } from './run-trace'
import {
  createRunState,
  isVerifiableRun,
  restoreRunState,
  resultMutatesWorkspace,
  transitionRunState,
} from './run-state'
import { emitTraceSpec as emitTraceSpecFromManifest } from './trace-to-spec'
import type { ChatMessage, ProviderRequest, ProviderToolSchema } from './provider'
import { expireContextHandles, type ContextDescriptor } from './context-store'
import { formatUntrustedReference } from './system-prompt'
import type { ToolDispatchHost } from './tool-dispatch'
import { runTurn, type TurnResult } from './provider-turn'
import { contextManifest, RlmSession, untrustedReferenceSeed } from './rlm-session'
import { startParallelReads, type ParallelBatch } from './parallel-reads'
import { runToolStep } from './tool-step'
import { appendCompactionNote, compactionNotesPath, renderCompactionNote } from './compaction-notes'
import { maybeCompact, runCompletionGate } from './completion-step'
import type { ConversationConfig, ConversationDeps, Emit, RunInput, RuntimeHost } from './conversation-types'

export type { ConversationConfig, ConversationDeps, RunInput, RuntimeHost }

const UNVERIFIED_EDIT_NUDGE =
  'You edited files without running a verification command afterward. Run a quick check (tests, script, or git status) to verify your changes before finishing.'

export class ConversationRuntime {
  private finalMessages: ChatMessage[] = []
  // Per-run trace state; set at loop start so emit() can append every event.
  // A runtime never runs concurrently with itself, so one slot suffices.
  private trace: ActiveTrace | null = null
  private lastTraceIdValue: string | null = null
  private pendingSteering: string[] = []
  private readonly rlm = new RlmSession()
  private activeBudget: RuntimeBudget | null = null

  constructor(
    private readonly config: ConversationConfig,
    private readonly deps: ConversationDeps,
  ) {}

  run(input: RunInput): AsyncIterable<RuntimeEvent> {
    return this.runWithContextLifecycle(input)
  }

  private async *runWithContextLifecycle(input: RunInput): AsyncIterable<RuntimeEvent> {
    try {
      yield* this.loop(input)
    } finally {
      await this.rlm.close(this.deps)
      this.activeBudget = null
    }
  }

  /**
   * Queue an instruction for a running loop (mid-run steering). It joins the
   * conversation as a user message at the next step boundary — before the
   * next provider call — so the model sees it without the run being aborted.
   * Safe to call from outside the consuming iterator (e.g. a host steering a
   * backgrounded sub-agent).
   */
  steer(instruction: string): void {
    this.pendingSteering.push(instruction)
  }

  /**
   * Returns the final message list after `run()` has completed iterating.
   * Callers should treat this as read-only and use it to seed the next turn
   * so assistant and tool messages persist across turns.
   */
  getFinalMessages(): ChatMessage[] {
    return this.finalMessages
  }

  /**
   * Trace id of the most recent run (the run's directory name under
   * `.orchentra/traces/`). Hosts spawning this runtime — the agent tool in
   * particular — use it to link the child trace from the parent manifest.
   */
  get lastTraceId(): string | null {
    return this.lastTraceIdValue
  }

  private async *loop(input: RunInput): AsyncIterable<RuntimeEvent> {
    // `budget.model` is optional and usually unset, so the run's own model has
    // to be threaded in or the dollar cap has nothing to price against. This
    // was previously masked by a Sonnet fallback inside the pricing lookup,
    // which quietly billed every model at Sonnet's rate.
    const budget =
      this.deps.budget ??
      new RuntimeBudget({ ...this.config.budget, model: this.config.budget.model ?? this.config.model })
    this.activeBudget = budget
    budget.beginTurn()
    const loopDetector = new LoopDetector(this.config.loopDetection)
    const messages: ChatMessage[] = (input.priorMessages ?? []).map((message) =>
      (this.config.executionProfile ?? 'direct') === 'rlm'
        ? { ...message, content: expireContextHandles(message.content) }
        : message,
    )
    this.finalMessages = messages
    const { provider, tools, systemPrompt } = this.deps
    const advertisedTools =
      (this.config.executionProfile ?? 'direct') === 'rlm'
        ? (JSON.parse(JSON.stringify(tools.list())) as ProviderToolSchema[]).sort((a, b) =>
            a.name.localeCompare(b.name),
          )
        : null

    const emit: Emit = (event) => this.emit(event)
    const done = (
      reason: DoneReason,
      steps = budget.currentSteps,
      usage = budget.currentUsage,
    ): AsyncIterable<RuntimeEvent> => emit({ kind: 'done', reason, steps, usage })

    const traceId = this.newId()
    this.lastTraceIdValue = traceId
    this.trace = createActiveTrace(this.host(), traceId, input, { tools, systemPrompt }, advertisedTools)
    yield* this.emit({ kind: 'run_identity', traceId, model: this.config.model, startedAt: this.trace.startedAt })
    if ((this.config.executionProfile ?? 'direct') === 'rlm') {
      this.rlm.open(this.toolHost(), (config, deps) => new ConversationRuntime(config, deps), {
        traceId,
        budget,
        tools,
        advertisedTools,
      })
    }
    const completionPolicy = input.completionPolicy
    let runState =
      restoreRunState(input.runState) ?? createRunState(input.userMessage, completionPolicy?.obligations, this.now())
    // A host may restore a pre-M4 state then supply the policy on resume.
    if (completionPolicy && !isVerifiableRun(runState)) {
      runState = createRunState(runState.goal, completionPolicy.obligations, this.now())
    }
    if (input.forceCompaction) {
      // Explicit compaction belongs to the runtime too: the same boundary is
      // persisted, emitted, session-recorded, and included in the manifest.
      // Keep the current user message outside the dropped history, matching
      // the command's existing "compact before the next turn" semantics.
      const compaction = await maybeCompact(this.host(), messages, true)
      if (compaction) {
        messages.splice(0, messages.length, ...compaction.messages)
        const persistNote = this.deps.persistCompactionNote ?? appendCompactionNote
        await persistNote(
          compactionNotesPath(this.config.cwd, this.config.sessionId),
          renderCompactionNote(this.now(), compaction),
        )
        yield* this.emit({
          kind: 'compacted',
          droppedMessageCount: compaction.droppedCount,
          tokensSaved: compaction.tokensSaved,
          summary: compaction.summary,
        })
        yield* this.emit({
          kind: 'context_invalidated',
          reason: 'forced_compaction',
          region: 'messages',
          messagesAffected: compaction.droppedCount,
          stablePrefixChanged: false,
        })
      }
    }

    // Seeding stays inline: awaiting a helper would add a microtask boundary before the user
    // message is read, in which a queued caller could mutate the run input.
    const { contextStore } = this.rlm
    if (contextStore) {
      const descriptors: ContextDescriptor[] = []
      const untrustedReference = systemPrompt.untrustedReference
      if (untrustedReference.trim()) {
        descriptors.push(await contextStore.store(untrustedReferenceSeed(untrustedReference)))
      }
      for (const seed of input.contextItems ?? []) descriptors.push(await contextStore.store(seed))
      for (const descriptor of descriptors) {
        await this.appendInternalEvent({
          kind: 'context_access',
          operationId: `seed:${descriptor.handle}`,
          operation: 'store',
          handle: descriptor.handle,
        })
      }
      if (descriptors.length > 0) messages.push({ role: 'user', content: contextManifest(descriptors) })
    } else {
      const reference = formatUntrustedReference(systemPrompt.untrustedReference)
      if (reference) messages.push({ role: 'user', content: reference })
    }
    messages.push({ role: 'user', content: input.userMessage })

    // Trace-only record of the run's input: consumers render the user message
    // themselves, so it is appended to the trace without entering the event
    // stream — reconstruction needs it, UIs must not see it twice.
    await this.trace.sink.append({ kind: 'user_message', content: input.userMessage })
    // Keep the user message as the first trace record for backwards-compatible
    // transcript reconstruction; RunState follows as the durable checkpoint.
    yield* this.emit({ kind: 'run_state', state: runState })

    // Minimal runs without the completion gate, so an edit that no shell command
    // followed earns one reminder per turn before the run may finish.
    let unverifiedEdit = false
    let nudged = false

    while (true) {
      if (this.deps.signal?.aborted) {
        yield* done('aborted')
        return
      }

      const pre = budget.snapshot()
      if (pre.exhausted) {
        yield* done(exhaustionReason(pre.exhaustedBy), pre.steps, pre.usage)
        return
      }

      // Steering instructions land at the step boundary: ahead of compaction
      // (so they are budgeted like any other history) and ahead of the next
      // provider call (so the model acts on them this step). Emitted as
      // user_message events for transcript fidelity.
      for (const instruction of this.pendingSteering.splice(0)) {
        messages.push({ role: 'user', content: instruction })
        yield* this.emit({ kind: 'user_message', content: instruction })
      }

      const compaction = await maybeCompact(this.host(), messages, false)
      if (compaction) {
        messages.splice(0, messages.length, ...compaction.messages)
        // Durable artifact: the summary the model will act on also lands on
        // disk, so dropped history stays auditable after the run.
        const persistNote = this.deps.persistCompactionNote ?? appendCompactionNote
        await persistNote(
          compactionNotesPath(this.config.cwd, this.config.sessionId),
          renderCompactionNote(this.now(), compaction),
        )
        yield* this.emit({
          kind: 'compacted',
          droppedMessageCount: compaction.droppedCount,
          tokensSaved: compaction.tokensSaved,
          summary: compaction.summary,
        })
      }

      if (compaction)
        yield* this.emit({
          kind: 'context_invalidated',
          reason: 'threshold_compaction',
          region: 'messages',
          messagesAffected: compaction.droppedCount,
          stablePrefixChanged: false,
        })
      runState = transitionRunState(runState, 'PLAN', this.now())
      yield* this.emit({ kind: 'run_state', state: runState })
      budget.tickStep()
      const stepSpanId = this.newId()
      yield* this.emit({
        kind: 'span_start',
        spanId: stepSpanId,
        name: 'step',
        startedAt: this.now(),
        attributes: { step: budget.currentSteps },
      })

      const request: ProviderRequest = {
        systemStatic: systemPrompt.static,
        systemDynamic: systemPrompt.dynamic,
        messages,
        tools: advertisedTools ?? tools.list(),
        model: this.config.model,
        maxOutputTokens: this.config.maxOutputTokens,
        effort: this.config.effort,
        thinkingTokenBudget: this.config.thinkingTokenBudget,
        signal: this.deps.signal,
      }
      // Provider boundary: the last point where the cacheable prefix is still
      // ours. Hashing it here covers every provider, not just the one that
      // marks a cache breakpoint on the wire.
      this.trace?.optimization.observePrefix(
        budget.currentSteps,
        capturePrefixShape(request.systemStatic, request.tools),
      )

      const modelSpanId = this.newId()
      yield* this.emit({
        kind: 'span_start',
        spanId: modelSpanId,
        parentSpanId: stepSpanId,
        name: 'model_call',
        startedAt: this.now(),
        attributes: { model: this.config.model },
      })
      // Forward events through the trace while retaining the generator's final turn result.
      const turnEvents: AsyncIterator<RuntimeEvent, TurnResult, void> = runTurn(
        this.host(),
        this.rlm,
        provider.stream(request),
        budget,
      )
      let next = await turnEvents.next()
      try {
        while (!next.done) {
          yield* this.emit(next.value)
          next = await turnEvents.next()
        }
      } finally {
        if (!next.done) await turnEvents.return?.()
      }
      const turn = next.value
      yield* this.emit({
        kind: 'span_end',
        spanId: modelSpanId,
        endedAt: this.now(),
        status: turn.error ? 'error' : 'ok',
        attributes: { stop_reason: turn.stopReason, tool_calls: turn.toolCalls.length },
      })

      if (this.deps.signal?.aborted) {
        yield* this.emit({
          kind: 'span_end',
          spanId: stepSpanId,
          endedAt: this.now(),
          status: 'error',
        })
        yield* done('aborted')
        return
      }

      const warning = budget.consumeCostWarning()
      if (warning) {
        yield* this.emit({
          kind: 'cost_warning',
          costUsd: warning.costUsd,
          thresholdUsd: warning.thresholdUsd,
          limitUsd: this.config.budget.maxCostUsd,
        })
      }

      if (turn.error) {
        yield* this.emit({
          kind: 'span_end',
          spanId: stepSpanId,
          endedAt: this.now(),
          status: 'error',
        })
        yield* done('error')
        return
      }

      if (turn.text.length > 0 || turn.toolCalls.length > 0) {
        messages.push({
          role: 'assistant',
          content: turn.text,
          toolCalls: turn.toolCalls.length > 0 ? turn.toolCalls : undefined,
          thinking: turn.thinking.length > 0 ? turn.thinking : undefined,
        })
      }

      if (turn.toolCalls.length === 0 || turn.stopReason === 'end_turn') {
        yield* this.emit({
          kind: 'span_end',
          spanId: stepSpanId,
          endedAt: this.now(),
          status: 'ok',
        })
        const post = budget.snapshot()
        if (post.exhausted) {
          yield* done(exhaustionReason(post.exhaustedBy))
          return
        }
        if (completionPolicy && isVerifiableRun(runState)) {
          // A child that is still running can still edit files, so the gate
          // cannot judge the workspace yet. Each job's timeout bounds the wait.
          await this.rlm.programEnvironment?.settle()
          runState = this.rlm.recordDetachedEffects(this.host(), runState)
        }
        const gate =
          completionPolicy && isVerifiableRun(runState)
            ? await runCompletionGate(
                this.host(),
                { trace: this.trace, lastTraceId: this.lastTraceIdValue },
                completionPolicy,
                runState,
              )
            : null
        if (gate) {
          runState = gate.state
          for (const event of gate.events) yield* this.emit(event)
          if (gate.retry) {
            messages.push({ role: 'user', content: gate.retry })
            continue
          }
          if (gate.doneReason !== 'stop') {
            yield* done(gate.doneReason)
            return
          }
        }
        // The reminder needs two more steps, one to check and one to answer:
        // with fewer it would turn a finished run into step exhaustion.
        if (
          this.config.executionProfile === 'minimal' &&
          !completionPolicy &&
          unverifiedEdit &&
          !nudged &&
          turn.stopReason === 'end_turn' &&
          turn.toolCalls.length === 0 &&
          budget.remainingSteps > 2
        ) {
          nudged = true
          messages.push({ role: 'user', content: UNVERIFIED_EDIT_NUDGE })
          // Trace-only, like the run's input: transcripts need it, UIs do not.
          await this.trace.sink.append({ kind: 'user_message', content: UNVERIFIED_EDIT_NUDGE })
          continue
        }
        // A turn that ran out of output budget did not finish its answer. It
        // never reaches DONE, and it is reported as truncation rather than as a
        // clean stop, so a caller can tell an empty answer from a wrong one.
        if (turn.stopReason === 'max_tokens') {
          yield* done('max_output_tokens')
          return
        }
        runState = transitionRunState(runState, 'DONE', this.now())
        yield* this.emit({ kind: 'run_state', state: runState })
        yield* done('stop')
        return
      }

      // A looping call ends the run, so nothing from it onwards may start early.
      const checks = turn.toolCalls.map((call) => loopDetector.record(call))
      const loopIndex = checks.findIndex((check) => check.looping)
      const runnable = loopIndex < 0 ? turn.toolCalls : turn.toolCalls.slice(0, loopIndex)
      let batch: ParallelBatch | undefined

      try {
        for (let callIndex = 0; callIndex < turn.toolCalls.length; callIndex++) {
          const call = turn.toolCalls[callIndex]!
          if (runState.state !== 'EXECUTE') {
            runState = transitionRunState(runState, 'EXECUTE', this.now())
            yield* this.emit({ kind: 'run_state', state: runState })
          }
          const check = checks[callIndex]!
          if (check.looping) {
            // Break the loop: seal history with error results for this and any
            // remaining calls (a dangling tool_use without a tool result would
            // fail the next provider request), then end the run.
            for (const skipped of turn.toolCalls.slice(callIndex)) {
              const content = `loop detected: ${skipped.name} not executed — this call's signature repeated ${check.count}x recently; run stopped`
              messages.push({ role: 'tool', content, toolCallId: skipped.id })
              yield* this.emit({ kind: 'tool_result', result: { id: skipped.id, content, isError: true } })
            }
            yield* this.emit({
              kind: 'loop_detected',
              toolName: call.name,
              signature: check.signature,
              count: check.count,
            })
            yield* this.emit({
              kind: 'span_end',
              spanId: stepSpanId,
              endedAt: this.now(),
              status: 'error',
              attributes: { loop_signature: check.signature, tool: call.name },
            })
            yield* done('loop_detected')
            return
          }
          if (!batch?.started.length) {
            batch = await startParallelReads(this.toolHost(), runnable.slice(callIndex), budget)
          }
          const step = yield* runToolStep(this.toolHost(), this.rlm, emit, {
            call,
            started: batch?.started.shift(),
            stepSpanId,
            messages,
            budget,
            runState,
          })
          runState = step.runState
          // A refused or blocked command returns an error with no data: it never ran.
          if (
            (call.name === 'bash' || call.name === 'pty') &&
            (!step.result.isError || step.result.data !== undefined)
          ) {
            unverifiedEdit = false
          } else if (resultMutatesWorkspace(step.result)) {
            unverifiedEdit = true
          }
        }
      } finally {
        await batch?.close()
      }

      yield* this.emit({
        kind: 'span_end',
        spanId: stepSpanId,
        endedAt: this.now(),
        status: 'ok',
      })
    }
  }

  private host(): RuntimeHost {
    return {
      config: this.config,
      deps: this.deps,
      now: () => this.now(),
      newId: () => this.newId(),
      appendInternalEvent: (event) => this.appendInternalEvent(event),
    }
  }

  private toolHost(): ToolDispatchHost {
    return {
      ...this.host(),
      contextStore: () => this.rlm.contextStore,
      programEnvironment: () => this.rlm.programEnvironment,
      speculativeTools: () => this.rlm.speculativeTools,
      speculativeBinding: () => this.rlm.speculativeBinding,
      setSpeculativeBinding: (binding) => {
        this.rlm.speculativeBinding = binding
      },
    }
  }

  private now(): string {
    return this.deps.clock ? this.deps.clock() : new Date().toISOString()
  }

  private newId(): string {
    return this.deps.idGen ? this.deps.idGen() : randomUUID()
  }

  private async appendInternalEvent(event: RuntimeEvent): Promise<void> {
    if (this.trace) {
      recordManifestSignals(this.trace, event)
      this.trace.eventCounts[event.kind] = (this.trace.eventCounts[event.kind] ?? 0) + 1
      await this.trace.sink.append(event)
    }
    if (this.deps.onEvent) await this.deps.onEvent(event)
  }

  private async *emit(event: RuntimeEvent): AsyncIterable<RuntimeEvent> {
    // Async RLM jobs are run-scoped. Settle them while the parent trace is
    // still open so cancellation/completion transitions cannot disappear
    // after its manifest has already sealed.
    if (event.kind === 'done') {
      await this.rlm.speculativeTools?.close()
      await this.rlm.modelJobs?.close()
    }
    if (this.trace) {
      if (event.kind === 'done') {
        const snapshot = { kind: 'transcript_snapshot' as const, messages: this.finalMessages }
        this.trace.eventCounts[snapshot.kind] = (this.trace.eventCounts[snapshot.kind] ?? 0) + 1
        await this.trace.sink.append(snapshot)
      }
      recordManifestSignals(this.trace, event)
      this.trace.eventCounts[event.kind] = (this.trace.eventCounts[event.kind] ?? 0) + 1
      await this.trace.sink.append(event)
      if (event.kind === 'done') {
        await this.trace.sink.finalize(
          buildManifest(this.host(), this.trace, event.reason, event.steps, event.usage, {
            programEnvironment: this.rlm.programEnvironment,
            activeBudget: this.activeBudget,
          }),
        )
        if (this.trace.pendingEmission) {
          const emitSpec = this.deps.emitTraceSpec ?? emitTraceSpecFromManifest
          await emitSpec({
            cwd: this.config.cwd,
            traceId: this.trace.traceId,
            state: this.trace.pendingEmission.state,
            decision: this.trace.pendingEmission.decision,
          })
        }
        this.trace = null
      }
    }
    if (this.deps.onEvent) await this.deps.onEvent(event)
    yield event
  }
}
