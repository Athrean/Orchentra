import { contextWindowForModel } from './model-catalog'
import { skillPolicy } from './commands/skill-policy'
import { randomUUID } from 'node:crypto'
import { basename, dirname, resolve } from 'node:path'
import type {
  PermissionRuleConfig,
  CompactedEvent,
  ConversationConfig,
  ConversationDeps,
  DoneReason,
  HookRunner,
  LifecycleHookEvent,
  MemoryFeatureConfig,
  ProviderRequest,
  ProviderStreamEvent,
  LlmSummarizer,
  RuntimeEvent,
  SessionControl,
  SessionForkResult,
  SessionResumeResult,
  RewindResult,
  RewindPreview,
  SystemPrompt,
  UndoFileEditsResult,
  UsageTotals,
  RunState,
  ExecutionProfile,
  ContextSeed,
  PermissionDeps,
} from '@orchentra/cli-core'
import {
  UsageTracker,
  compact,
  recordCompaction,
  emptyUsage,
  addUsage,
  buildSystemPrompt,
  ConversationRuntime,
  RuntimeBudget,
  rewindBoundary,
  countUserTurns,
  prepareMemoryContext,
  captureMemoryFromTurn,
  activeProfileMode,
  executionProfilePrompt,
  agentSystemPrompt,
  profileFor,
  spinePrompt,
  terseModePrompt,
  PatternStore,
  embedText,
  childPermissionDeps,
  createEnforcer,
  replaySession,
  SessionWriter,
  QuirkCounters,
  CompletionPolicy,
} from '@orchentra/cli-core'
import { SubagentReplayExecutor, resolveSubagentRole, restrictRegistry } from '@orchentra/cli-tools'
import { renderDoneLine, renderErrorLine, renderMemorySaved } from './renderer'
import { CLI_VERSION } from './version'
import { isProviderAuthError, friendlyAuthErrorMessage } from '@orchentra/cli-api'
import { thinkingTokenBudgetForEffort } from './provider-factory'
import {
  FileUndoLog,
  defaultVerificationObligations,
  hydrateSessionRecords,
  renderResumeInstruction,
  restoreLatestRunState,
} from './live-cli-history'
import { formatThrown, printEvent } from './live-cli-interaction'
import { LiveCliSession } from './live-cli-session'
import type { LiveCliSessionDeps, ModelResolver, RuntimeEventSink } from './live-cli-session'

/**
 * Per-turn output cap. Reasoning models spend this budget before emitting any
 * answer, so a large input can consume the whole cap and return empty text —
 * raise it via `maxOutputTokens` in config when running such a model.
 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096

// Each tool step counts the full cached context again, unlike the context window limit.
const DEFAULT_TURN_MAX_STEPS = 100
const DEFAULT_TURN_MAX_TOKENS = 8_000_000

/** Outcome of a single turn: `ok` only when the runtime finished with a clean stop. */
export interface TurnRunResult {
  readonly ok: boolean
  readonly reason: DoneReason
}

export interface TurnRunOptions {
  readonly permissionOverlay?: PermissionRuleConfig
  /** One-shot/autonomous path: completion needs executable evidence and a gate decision. */
  readonly verify?: boolean
  /** Explicit policy wins over the default one-shot policy. */
  readonly completionPolicy?: CompletionPolicy
  /** Continue a persisted autonomous objective after `/resume`. */
  readonly resume?: boolean
  /** Context objects seeded into the run's store before the first model call. */
  readonly contextItems?: readonly ContextSeed[]
}

export type { ModelResolver, RuntimeEventSink }
export type {
  AskToolUserOverride,
  AskUserOverride,
  NotifyDenyOverride,
  NotifyPolicyOverride,
} from './live-cli-interaction'
export type { PromptChoice as ToolPromptChoice } from '@orchentra/cli-core'

interface LiveCliDeps extends LiveCliSessionDeps {
  resolveNestedModel?: ModelResolver
  memoryConfig?: MemoryFeatureConfig
  hookRunner?: HookRunner
  executionProfile?: ExecutionProfile
  speculativeToolCalls?: boolean
  modelFunctionLimits?: ConversationDeps['modelFunctionLimits']
  maxOutputTokens?: number
}

export class LiveCli extends LiveCliSession implements SessionControl {
  /** Run-wide per-model deviation counters, surfaced in each trace manifest. */
  private readonly quirks = new QuirkCounters()
  private readonly resolveNestedModel?: ModelResolver
  private readonly memoryConfig: MemoryFeatureConfig | null
  private readonly hookRunner: HookRunner | null
  /** True once the SessionStart lifecycle hook has fired (once per process). */
  private sessionStartFired = false
  /** Live `agent` tool_use ids, so a matching tool_result fires SubagentStop. */
  private readonly subagentCallIds = new Set<string>()

  private session: SessionWriter | null = null
  private runtime: ConversationRuntime | null = null
  /** One budget per invocation: dollar spend accumulates across turns and sub-agent calls. */
  private runBudget: RuntimeBudget | null = null
  private forceCompactFlag = false
  private changingSession = false
  private readonly enforcer = createEnforcer()
  /** The current turn's rules and hooks, for reviewer replays that run outside the main runtime. */
  private childPermissions: PermissionDeps = {}
  private readonly executionProfile: ExecutionProfile
  private readonly speculativeToolCalls: boolean
  private readonly modelFunctionLimits?: ConversationDeps['modelFunctionLimits']
  private readonly maxOutputTokens: number
  private readonly turnLimits = {
    maxSteps: this.budgetConfig?.maxSteps ?? DEFAULT_TURN_MAX_STEPS,
    maxTokens: this.budgetConfig?.maxTokens ?? DEFAULT_TURN_MAX_TOKENS,
  }
  /** Last emitted autonomous checkpoint; session events restore this after interruption. */
  private runState: RunState | null = null
  private readonly fileUndo = new FileUndoLog()

  constructor(deps: LiveCliDeps) {
    super(deps)
    this.maxOutputTokens = deps.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
    this.resolveNestedModel = deps.resolveNestedModel
    this.memoryConfig = deps.memoryConfig ?? null
    this.hookRunner = deps.hookRunner ?? null
    this.executionProfile = deps.executionProfile ?? 'direct'
    this.speculativeToolCalls = deps.speculativeToolCalls ?? false
    this.modelFunctionLimits = deps.modelFunctionLimits
  }

  clearHistory(): void {
    this.assertIdle()
    this.forceCompactFlag = false
    this.messages = []
    this.runState = null
    this.fileUndo.clear()
  }

  async startNewSession(): Promise<void> {
    this.clearHistory()
    this.runtime = null
    // A fresh session drops conversation-scoped state so the footer's cost /
    // context readouts and the injected goal start from zero — mirroring the
    // tracker reset that resumeSession already performs. User preferences
    // (model, permission mode, effort, terse mode) intentionally survive.
    this.tracker = new UsageTracker()
    this.goal = null
    this.runState = null
    // Per-conversation scratch state resets too. Background tasks (taskStore)
    // and the user-toggled plan mode deliberately survive, matching how
    // preferences and running work outlive /clear in Claude Code.
    this.sharedState.todos = []
    this.sharedState.agentCounter = 0
    const current = this.session
    if (!current) {
      this.sessionId = randomUUID()
      return
    }
    const rootDir = dirname(current.path)
    await current.close()
    const id = randomUUID()
    const next = await SessionWriter.open({
      rootDir,
      id,
      meta: { cwd: this.cwd, model: this.model },
    })
    this.sessionId = id
    this.session = next
  }

  async resumeSession(path: string): Promise<SessionResumeResult> {
    this.assertIdle()
    this.changingSession = true
    try {
      return await this.restoreSession(resolve(path))
    } finally {
      this.changingSession = false
    }
  }

  private assertIdle(): void {
    if (this.isRunning() || this.changingSession)
      throw new Error('Wait for the active turn or session operation to finish.')
  }

  private async restoreSession(targetPath: string): Promise<SessionResumeResult> {
    const records = await replaySession(targetPath)
    const hydrated = hydrateSessionRecords(records, this.terseMode)
    const runState = restoreLatestRunState(records)
    if (!hydrated.messages.length && !runState) throw new Error('Session has no recoverable history.')
    const meta = records[records.length - 1]?.meta
    const nextCwd = meta?.cwd ?? this.cwd
    this.checkWorkspaceChange(nextCwd)
    const resolved = this.resolveModel(meta?.model ?? this.model)
    const nextId = basename(targetPath, '.jsonl')
    // Keep the current writer and context usable until the target is ready.
    const next = await SessionWriter.open({
      rootDir: dirname(targetPath),
      id: nextId,
      meta: { cwd: nextCwd, model: resolved.model },
    })
    await this.session?.close()
    this.session = next
    this.cwd = nextCwd
    this.applyModel(resolved)
    this.sessionId = nextId
    this.messages = hydrated.messages
    this.runState = runState
    this.tracker = hydrated.tracker
    this.runtime = null
    this.fileUndo.clear()
    this.forceCompactFlag = false
    this.goal = null
    this.sharedState.todos = []
    this.sharedState.agentCounter = 0

    return {
      sessionId: nextId,
      path: targetPath,
      cwd: this.cwd,
      model: this.model,
      events: records.length,
      messages: hydrated.messages.length,
      toolCalls: hydrated.toolCalls,
      contextComplete: hydrated.contextComplete,
    }
  }

  /** Continue an interrupted verifiable run; ordinary transcript resumes stay view-only. */
  async resumeAutonomousRun(): Promise<TurnRunResult | null> {
    if (!this.runState || this.runState.verificationObligations.length === 0) return null
    if (this.runState.state === 'DONE' || this.runState.state === 'QUARANTINE') return null
    const policy = this.createCompletionPolicy(this.runState.verificationObligations)
    return this.runTurn(renderResumeInstruction(this.runState), { completionPolicy: policy, resume: true })
  }

  async forkSession(): Promise<SessionForkResult> {
    this.assertIdle()
    const current = this.session
    if (!current) {
      throw new Error('No active session to fork.')
    }

    const sourceSessionId = this.sessionId
    const sourcePath = current.path
    const next = await current.fork()
    await current.close()

    this.session = next
    this.sessionId = next.meta.id
    this.runtime = null
    this.fileUndo.clear()

    return {
      sessionId: next.meta.id,
      path: next.path,
      sourceSessionId,
      sourcePath,
    }
  }

  async compactNow(): Promise<CompactedEvent | null> {
    this.assertIdle()
    const result = compact({
      messages: this.messages,
      contextWindowTokens: this.getContextStats().contextWindowTokens,
      thresholdRatio: this.compactionThreshold,
      keepRecent: this.keepRecentOnCompact,
    })
    if (
      !result.compacted ||
      (result.droppedCount === 1 && this.messages[0]?.content.startsWith('[context-compacted]'))
    ) {
      return null
    }
    this.changingSession = true
    try {
      const event = await recordCompaction(
        { cwd: this.cwd, sessionId: this.sessionId },
        result,
        new Date().toISOString(),
      )
      await this.session?.append({ ...event, retainedMessages: result.messages })
      this.messages = result.messages
      this.runtime = null
      this.forceCompactFlag = false
      this.tracker.recordCompaction(event.tokensSaved)
      this.notifyCompaction(event)
      this.eventSink?.(event)
      this.eventSink?.({
        kind: 'context_invalidated',
        reason: 'forced_compaction',
        region: 'messages',
        messagesAffected: result.droppedCount,
        stablePrefixChanged: false,
      })
      return event
    } finally {
      this.changingSession = false
    }
  }

  forceCompact(): void {
    this.forceCompactFlag = true
  }

  setSession(writer: SessionWriter): void {
    this.session = writer
  }

  undoLastFileEdits(): Promise<UndoFileEditsResult> {
    return this.fileUndo.undoLast()
  }

  async previewRewindTurns(turns: number): Promise<RewindPreview> {
    const boundary = rewindBoundary(this.messages, turns)
    const messagesToDrop = this.messages.length - boundary
    if (messagesToDrop === 0) return { kind: 'empty' }

    const turnsToDrop = countUserTurns(this.messages.slice(boundary))
    // Only the most recent turn's edits are snapshotted, so the preview reports
    // exactly what rewindTurns would revert — no more, no less.
    const files = await this.fileUndo.previewLast()
    return { kind: 'preview', turnsToDrop, messagesToDrop, files }
  }

  async rewindTurns(turns: number): Promise<RewindResult> {
    this.assertIdle()
    const boundary = rewindBoundary(this.messages, turns)
    const messagesDropped = this.messages.length - boundary
    if (messagesDropped === 0) return { kind: 'empty' }

    const turnsDropped = countUserTurns(this.messages.slice(boundary))
    // Revert the most recent turn's file effects (the newest turn we're
    // dropping) before truncating context. Older turns aren't snapshotted, so
    // only the last turn's files can be restored — reported honestly.
    const undo = await this.undoLastFileEdits()
    const filesReverted = undo.kind === 'applied' ? undo.files.length : 0
    const fileError = undo.kind === 'error' ? undo.message : undefined

    this.messages = this.messages.slice(0, boundary)
    this.runtime = null
    return { kind: 'applied', turnsDropped, messagesDropped, filesReverted, fileError }
  }

  // Bounded LLM pass that turns the dropped turns into a faithful digest when
  // the context window compacts. Best-effort: compaction falls back to the
  // deterministic summary if this call fails or returns nothing.
  private buildCompactionSummarizer(): LlmSummarizer {
    const summarize = this.createSummaryRequest()
    return async (digest) => {
      const notify = this.onCompaction
      notify?.(true)
      try {
        return await summarize(digest)
      } finally {
        if (this.onCompaction === notify) notify?.(false)
      }
    }
  }

  private onCompaction?: (active: boolean) => void

  setCompactionListener(listener?: (active: boolean) => void): void {
    this.onCompaction = listener
  }

  private createSummaryRequest(): LlmSummarizer {
    const provider = this.provider
    const model = this.model
    return async (digest: string): Promise<string> => {
      const request: ProviderRequest = {
        systemStatic:
          'You compress earlier turns of an AI coding session. Produce a concise, faithful digest that preserves decisions made, facts established, file paths touched, and unresolved threads needed to continue. Terse bullet points, no preamble.',
        systemDynamic: '',
        messages: [{ role: 'user', content: digest }],
        tools: [],
        model,
        maxOutputTokens: 512,
      }
      let text = ''
      let usage: UsageTotals = emptyUsage()
      for await (const ev of provider.stream(request) as AsyncIterable<ProviderStreamEvent>) {
        if (ev.kind === 'text-delta') text += ev.delta
        else if (ev.kind === 'usage') usage = addUsage(usage, ev.usage)
      }
      // The summarizer is runtime infrastructure (invoked from inside a run
      // via deps.compactionSummarizer), but its spend is real — land it in
      // the run budget so dollar caps and warnings see it.
      this.runBudget?.addUsage(usage, model)
      return text
    }
  }

  async runTurn(input: string, options: TurnRunOptions = {}): Promise<TurnRunResult> {
    this.assertIdle()
    this.currentAbort = new AbortController()
    try {
      return await this.executeTurn(input, options, this.currentAbort.signal)
    } finally {
      this.fileUndo.endTurn()
      this.currentAbort = null
    }
  }

  private async executeTurn(input: string, options: TurnRunOptions, signal: AbortSignal): Promise<TurnRunResult> {
    const sink = this.eventSink
    const forceCompaction = this.forceCompactFlag
    this.forceCompactFlag = false
    this.fileUndo.beginTurn()

    if (!this.sessionStartFired) {
      this.sessionStartFired = true
      this.fireLifecycle('SessionStart', { sessionId: this.sessionId, cwd: this.getCwd(), model: this.model })
    }

    if (!sink) this.interaction.spinner.start('Thinking...')

    // Trusted state remains system text. RLM mode moves retrieved memory into
    // a delimited user-role reference so data cannot masquerade as policy.
    const trustedDynamicParts: string[] = []
    const untrustedReferenceParts: string[] = []
    if (this.sharedState.planMode) {
      trustedDynamicParts.push(
        'PLANNING MODE ACTIVE: Do not execute any tools. Only reason and plan. The user will call exit_plan_mode when ready to execute.',
      )
    }
    if (this.goal) {
      trustedDynamicParts.push(`CURRENT SESSION GOAL: ${this.goal.objective}`)
    }
    const workspaceRoots = this.getWorkspaceRoots()
    if (workspaceRoots.length > 1) {
      trustedDynamicParts.push(`READABLE WORKSPACE ROOTS: ${workspaceRoots.join(', ')}`)
    }
    if (this.memoryConfig?.enabled) {
      try {
        const memCtx = await prepareMemoryContext(
          {
            store: new PatternStore(),
            embed: embedText,
            config: this.memoryConfig,
          },
          'default',
          input,
        )
        if (memCtx.text) {
          if (this.executionProfile === 'rlm') untrustedReferenceParts.push(memCtx.text)
          else trustedDynamicParts.push(memCtx.text)
        }
      } catch {
        // Gracefully degrade if memory/embedding is unavailable
      }
    }

    const config: ConversationConfig = {
      model: this.model,
      maxOutputTokens: this.maxOutputTokens,
      contextWindowTokens: contextWindowForModel(this.model),
      compactionThreshold: this.compactionThreshold,
      keepRecentOnCompact: this.keepRecentOnCompact,
      toolOutputBudgetChars: this.toolOutputBudgetChars,
      budget: {
        ...this.turnLimits,
        maxCostUsd: this.budgetConfig?.maxCostUsd,
        warnCostUsd: this.budgetConfig?.warnCostUsd,
        model: this.model,
      },
      sessionId: this.sessionId,
      cwd: this.cwd,
      effort: this.effort,
      thinkingTokenBudget: thinkingTokenBudgetForEffort(this.effort),
      providerName: this.providerName,
      harnessVersion: CLI_VERSION,
      executionProfile: this.executionProfile,
      speculativeToolCalls: this.speculativeToolCalls,
    }

    if (this.runBudget) {
      this.runBudget.updateLimits({
        maxCostUsd: this.budgetConfig?.maxCostUsd,
        warnCostUsd: this.budgetConfig?.warnCostUsd,
        model: this.model,
      })
    } else {
      this.runBudget = new RuntimeBudget(config.budget)
    }

    const systemPrompt: SystemPrompt = buildSystemPrompt({
      staticParts: [
        agentSystemPrompt(this.executionProfile),
        // The minimal prompt already covers the spine rules that apply to it.
        this.executionProfile === 'minimal'
          ? terseModePrompt(this.terseMode)
          : spinePrompt({ terseMode: this.terseMode, budget: this.getBudgetControls(), taskFocus: 'runtime agent' }),
        // Per-family specialization (M5): empty string for every family until
        // a counter-justified profile ships a fragment.
        profileFor(this.model, activeProfileMode()).systemPromptFragment ?? '',
        executionProfilePrompt(this.executionProfile),
      ],
      trustedDynamicParts,
      untrustedReferenceParts,
    })

    const { askUser, ...promptCallbacks } = this.interaction.turnCallbacks(sink !== null)
    const permissions: PermissionDeps = {
      ...promptCallbacks,
      enforcer: this.enforcer,
      enforcerStore: this.permissionStore,
      enforcerPolicy: (call) => skillPolicy(call, this.policyHandle.ruleset, options.permissionOverlay),
      enforcerToolRequirements: this.tools.requirements?.(),
      hookRunner: this.hookRunner ?? undefined,
    }
    this.childPermissions = childPermissionDeps(permissions)
    const deps: ConversationDeps = {
      provider: this.provider,
      tools: this.tools,
      systemPrompt,
      budget: this.runBudget,
      sharedState: this.sharedState,
      askUser,
      ...permissions,
      permissionMode: this.permissionMode,
      signal,
      spinePrompt: spinePrompt({ terseMode: this.terseMode, budget: this.getBudgetControls(), taskFocus: 'sub-agent' }),
      compactionSummarizer: this.buildCompactionSummarizer(),
      workspaceRoots,
      quirks: this.quirks,
      resolveNestedModel: this.resolveNestedModel,
      modelFunctionLimits: this.modelFunctionLimits,
    }

    this.runtime = new ConversationRuntime(config, deps)

    let steps = 0
    let lastUsage: UsageTotals = emptyUsage()
    let assistantText = ''
    let doneReason: DoneReason | undefined

    try {
      const completionPolicy = options.completionPolicy ?? (options.verify ? this.createCompletionPolicy() : undefined)
      let promptPending = true
      for await (const event of this.runtime.run({
        userMessage: input,
        priorMessages: this.messages,
        contextItems: options.contextItems,
        forceCompaction,
        completionPolicy,
        runState: options.resume ? (this.runState ?? undefined) : undefined,
        resume: options.resume,
      })) {
        // Forced compaction precedes the prompt; threshold compaction follows it.
        if (promptPending && event.kind === 'run_state') {
          await this.session?.append({ kind: 'user_message', content: input })
          promptPending = false
        }
        await this.handleEvent(event)
        if (event.kind === 'text') {
          assistantText += event.delta
        }
        if (event.kind === 'usage') {
          lastUsage = event.cumulative
          this.tracker.record(event.turn, this.terseMode)
        }
        if (event.kind === 'compacted') {
          this.tracker.recordCompaction(event.tokensSaved)
        }
        if (event.kind === 'tool_output_budgeted') {
          this.tracker.recordToolOutputTrim(event.droppedChars)
        }
        if (event.kind === 'done') {
          steps = event.steps
          lastUsage = event.usage
          doneReason = event.reason
        }
      }

      // Capture the full conversation state (user + assistant + tool messages)
      // so the next turn sees assistant/tool context, not just user prompts.
      this.messages = this.runtime.getFinalMessages()

      if (doneReason === 'stop') {
        await this.captureMemory(input, assistantText, sink)
      }
      if (sink) {
        sink({ kind: 'done', reason: doneReason ?? 'error', steps, usage: lastUsage })
      } else {
        this.interaction.spinner.stop()
        process.stdout.write(renderDoneLine(steps, lastUsage, this.model) + '\n')
      }
    } catch (err) {
      doneReason = 'error'
      const message = isProviderAuthError(err) ? friendlyAuthErrorMessage(err) : formatThrown(err)
      if (sink) {
        sink({ kind: 'error', message, retryable: false })
      } else {
        this.interaction.spinner.stop()
        process.stdout.write(renderErrorLine(message) + '\n')
      }
    }
    return { ok: doneReason === 'stop', reason: doneReason ?? 'error' }
  }

  /**
   * Fire a lifecycle hook (session/compaction/sub-agent). Fire-and-forget: a
   * slow or failing notification hook never blocks or breaks a turn. No-op when
   * no hook runner is wired.
   */
  private fireLifecycle(event: LifecycleHookEvent, payload: Record<string, unknown> = {}): void {
    void this.hookRunner?.runLifecycle(event, payload).catch(() => {})
  }

  private async handleEvent(event: RuntimeEvent): Promise<void> {
    if (event.kind === 'run_state') this.runState = event.state
    if (event.kind === 'tool_use') {
      await this.fileUndo.capture(event.call, this.cwd)
      // The `agent` tool spawning a sub-agent is a lifecycle boundary; pair its
      // start with the SubagentStop fired when its tool_result comes back.
      if (event.call.name === 'agent') {
        this.subagentCallIds.add(event.call.id)
        this.fireLifecycle('SubagentStart', { toolCallId: event.call.id })
      }
    }
    if (event.kind === 'tool_result') {
      this.fileUndo.record(event.result.id, event.result.isError)
      if (this.subagentCallIds.delete(event.result.id)) {
        this.fireLifecycle('SubagentStop', { toolCallId: event.result.id, isError: event.result.isError })
      }
    }
    if (event.kind === 'compacted') this.notifyCompaction(event)

    if (this.eventSink) {
      this.eventSink(event)
    } else {
      printEvent(event)
    }

    if (this.session) {
      await this.session.append(
        event.kind === 'compacted' ? { ...event, retainedMessages: this.runtime?.getFinalMessages() } : event,
      )
    }
  }

  private notifyCompaction(event: CompactedEvent): void {
    const stats = { droppedMessageCount: event.droppedMessageCount, tokensSaved: event.tokensSaved }
    this.fireLifecycle('PreCompact', stats)
    this.fireLifecycle('PostCompact', stats)
  }

  /** k=3 reviewers run in the existing bounded pool, without write capability. */
  private createCompletionPolicy(obligations = defaultVerificationObligations()): CompletionPolicy {
    return new CompletionPolicy({
      obligations,
      k: 3,
      maxRetries: 2,
      replay: new SubagentReplayExecutor({
        runTrial: (state, index) => this.runReplayTrial(state, index),
      }),
    })
  }

  private async runReplayTrial(
    state: RunState,
    index: number,
  ): Promise<{ passed: boolean; summary: string; traceId?: string }> {
    if (this.runBudget?.snapshot().exhausted) {
      return { passed: false, summary: `reviewer replay ${index} skipped: parent budget exhausted` }
    }
    const role = resolveSubagentRole('reviewer').role
    if (!role) return { passed: false, summary: 'reviewer role unavailable' }
    const abort = new AbortController()
    const runtime = new ConversationRuntime(
      {
        model: this.model,
        maxOutputTokens: 2048,
        contextWindowTokens: contextWindowForModel(this.model),
        compactionThreshold: this.compactionThreshold,
        keepRecentOnCompact: this.keepRecentOnCompact,
        toolOutputBudgetChars: this.toolOutputBudgetChars,
        budget: { maxSteps: 10, maxTokens: 2_000_000, model: this.model },
        sessionId: this.sessionId,
        cwd: this.cwd,
        effort: this.effort,
        providerName: this.providerName,
        harnessVersion: CLI_VERSION,
      },
      {
        provider: this.provider,
        tools: restrictRegistry(this.tools, role),
        systemPrompt: buildSystemPrompt({
          staticParts: [
            role.focus,
            'Independently replay verification for the completed objective. Read and run checks only. Never edit. End only after reporting concrete evidence.',
          ],
          dynamicParts: [],
        }),
        sharedState: this.sharedState,
        // The bash tool's own default; the enforcer only runs with a mode set.
        permissionMode: 'workspace-write',
        ...this.childPermissions,
        subagentDepth: 1,
        signal: abort.signal,
      },
    )
    const evidenceKinds = new Set<string>()
    let reason: DoneReason = 'error'
    for await (const event of runtime.run({
      userMessage: `Replay trial ${index}/3 for objective: ${state.goal}\nRequired evidence: ${state.verificationObligations.map((item) => item.description).join('; ')}`,
    })) {
      if (event.kind === 'tool_result' && !event.result.isError) {
        for (const item of event.result.evidence ?? []) evidenceKinds.add(item.kind)
      } else if (event.kind === 'usage') {
        this.runBudget?.addUsage(event.turn, this.model)
        if (this.runBudget?.snapshot().exhausted) abort.abort()
      } else if (event.kind === 'done') {
        reason = event.reason
      }
    }
    const missing = state.verificationObligations
      .filter((obligation) => !obligation.evidenceKinds.every((kind) => evidenceKinds.has(kind)))
      .map((obligation) => obligation.id)
    const passed = reason === 'stop' && missing.length === 0
    return {
      passed,
      summary: passed
        ? `reviewer replay ${index} passed`
        : `reviewer replay ${index} missing ${missing.join(', ') || reason}`,
      traceId: runtime.lastTraceId ?? undefined,
    }
  }

  // Auto-extract a failure→resolution memory after a successful turn. Gated on
  // `memory.enabled`; failure-shaped turns only; deduped by signature. Best
  // effort — embedding may be unavailable, so a throw here never breaks the turn.
  private async captureMemory(input: string, resolution: string, sink: RuntimeEventSink | null): Promise<void> {
    if (!this.memoryConfig?.enabled) return
    try {
      const receipt = await captureMemoryFromTurn(
        { store: new PatternStore(), embed: embedText, config: this.memoryConfig },
        { orgId: 'default', userMessage: input, resolution },
      )
      if (receipt.status !== 'saved') return
      const event: RuntimeEvent = { kind: 'memory_saved', id: receipt.entryId, signatureHash: receipt.signatureHash }
      if (this.session) await this.session.append(event)
      if (sink) sink(event)
      else process.stdout.write(renderMemorySaved(receipt.entryId) + '\n')
    } catch {
      // best effort — never block a turn on memory capture
    }
  }

  async persistSession(): Promise<void> {
    if (this.session) {
      this.fireLifecycle('SessionEnd', { sessionId: this.sessionId })
      await this.session.close()
    }
  }
}
