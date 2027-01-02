import { isWorkspaceTrusted } from './session-config'
import { contextWindowForModel } from './model-catalog'
import {
  AnthropicProvider,
  CodexBackendProvider,
  GeminiCodeAssistProvider,
  type SubscriptionUsage,
} from '@orchentra/cli-api'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type {
  ChatMessage,
  EffortTier,
  TerseMode,
  PlanLevel,
  BudgetFeatureConfig,
  SpineBudgetControls,
  PermissionMode,
  Provider,
  RuntimeEvent,
  ContextFile,
  SessionGoal,
  SessionTaskSummary,
  SharedToolState,
  ToolRegistry,
  UsageTotals,
  ContextBreakdown,
  PermissionStore,
  PolicyHandle,
  PolicyRule,
  SpineSavings,
  StoredPermissionRule,
  TerseModeUsage,
} from '@orchentra/cli-core'
import {
  DEFAULT_TOOL_OUTPUT_BUDGET_CHARS,
  UsageTracker,
  collectContextFiles,
  estimateMessagesTokens,
  defaultEstimator,
  groupToolSources,
  findDuplicateReads,
  createPermissionStore,
  loadPolicy,
} from '@orchentra/cli-core'
import { isMcpToolName } from '@orchentra/cli-tools'
import { TurnInteraction } from './live-cli-interaction'
import type {
  AskToolUserOverride,
  AskUserOverride,
  NotifyDenyOverride,
  NotifyPolicyOverride,
} from './live-cli-interaction'

export type ModelResolver = (raw: string) => { model: string; provider: Provider; providerName: string }

export type RuntimeEventSink = (event: RuntimeEvent) => void

export interface LiveCliSessionDeps {
  model: string
  permissionMode: PermissionMode
  provider: Provider
  providerName?: string
  resolveModel: ModelResolver
  tools: ToolRegistry
  effort?: EffortTier
  terseMode?: TerseMode
  cwd: string
  onWorkspaceChange?: (cwd: string, trusted: boolean) => void
  sessionId: string
  sharedState: SharedToolState
  budgetConfig?: BudgetFeatureConfig
}

/**
 * Session settings, UI hookups and read-only views: the part of the control
 * surface that slash commands and the TUI use between turns. Running turns and
 * session files live in LiveCli.
 */
export abstract class LiveCliSession {
  protected model: string
  protected permissionMode: PermissionMode
  protected effort: EffortTier
  protected terseMode: TerseMode
  private planLevel: PlanLevel = 'plus'
  protected provider: Provider
  protected providerName: string
  protected readonly resolveModel: ModelResolver
  protected readonly tools: ToolRegistry
  private workspaceCwd: string
  private readonly onWorkspaceChange?: (cwd: string, trusted: boolean) => void
  protected sessionId: string
  protected tracker: UsageTracker
  protected readonly interaction = new TurnInteraction(this)
  protected readonly sharedState: SharedToolState
  protected budgetConfig: BudgetFeatureConfig | null
  protected toolOutputBudgetChars = DEFAULT_TOOL_OUTPUT_BUDGET_CHARS
  protected compactionThreshold = 0.8
  protected keepRecentOnCompact = 6
  protected messages: ChatMessage[] = []
  protected eventSink: RuntimeEventSink | null = null
  protected policyHandle: PolicyHandle
  protected currentAbort: AbortController | null = null
  protected permissionStore: PermissionStore
  private startupNotices: string[] = []
  private warningSink: ((message: string) => void) | null = null
  protected goal: SessionGoal | null = null
  private readonly extraWorkspaceRoots = new Set<string>()

  constructor(deps: LiveCliSessionDeps) {
    this.model = deps.model
    this.permissionMode = deps.permissionMode
    this.effort = deps.effort ?? 'medium'
    this.terseMode = deps.terseMode ?? 'off'
    this.provider = deps.provider
    this.providerName = deps.providerName ?? 'unknown'
    this.resolveModel = deps.resolveModel
    this.tools = deps.tools
    this.workspaceCwd = deps.cwd
    this.onWorkspaceChange = deps.onWorkspaceChange
    this.sessionId = deps.sessionId
    this.sharedState = deps.sharedState
    this.budgetConfig = deps.budgetConfig ?? null
    this.tracker = new UsageTracker()
    const permissions = this.loadPermissions(deps.cwd)
    this.permissionStore = permissions.store
    this.policyHandle = permissions.policy
  }

  private loadPermissions(cwd: string): { store: PermissionStore; policy: PolicyHandle } {
    const onWarn = (message: string): void => this.deliverWarning(message)
    return {
      store: createPermissionStore({ cwd, onWarn }),
      policy: loadPolicy(cwd, { watch: true, onWarn }),
    }
  }

  /** Buffer warnings only until the UI or REPL consumes startup notices. */
  private deliverWarning(message: string): void {
    if (this.warningSink) this.warningSink(message)
    else this.startupNotices.push(message)
  }

  protected get cwd(): string {
    return this.workspaceCwd
  }

  // Both setCwd and LiveCli.restoreSession assign through this boundary.
  protected set cwd(cwd: string) {
    if (cwd === this.workspaceCwd) return
    // Both /cd and cross-workspace resume can enter a directory without the startup trust dialog.
    const trusted = isWorkspaceTrusted(cwd)
    const permissions: { store: PermissionStore; policy: PolicyHandle } = trusted
      ? this.loadPermissions(cwd)
      : {
          store: createPermissionStore(),
          policy: { ruleset: { version: 1, rules: [] }, on() {}, close() {} },
        }
    this.policyHandle.close()
    this.workspaceCwd = cwd
    this.permissionStore = permissions.store
    this.policyHandle = permissions.policy
    this.onWorkspaceChange?.(cwd, trusted)
    if (!trusted) this.deliverWarning('Workspace is untrusted. Project hooks and saved permission rules are disabled.')
  }

  closePolicyWatcher(): void {
    this.policyHandle.close()
  }

  // SessionControl implementation (the rest is in LiveCli)
  getProviderName(): string {
    return this.providerName
  }

  getModel(): string {
    return this.model
  }

  setModel(newModel: string): string {
    return this.applyModel(this.resolveModel(newModel))
  }

  protected applyModel(resolved: ReturnType<ModelResolver>): string {
    this.model = resolved.model
    this.provider = resolved.provider
    this.providerName = resolved.providerName
    return resolved.model
  }

  getPermissionMode(): PermissionMode {
    return this.permissionMode
  }

  setPermissionMode(mode: PermissionMode): PermissionMode {
    this.permissionMode = mode
    return mode
  }

  getEffort(): EffortTier {
    return this.effort
  }

  setEffort(effort: EffortTier): EffortTier {
    this.effort = effort
    return effort
  }

  getTerseMode(): TerseMode {
    return this.terseMode
  }

  setTerseMode(mode: TerseMode): TerseMode {
    this.terseMode = mode
    return mode
  }

  getPlanLevel(): PlanLevel {
    return this.planLevel
  }

  setPlanLevel(level: PlanLevel): PlanLevel {
    this.planLevel = level
    return level
  }

  getPlanMode(): boolean {
    return this.sharedState.planMode
  }

  setPlanMode(enabled: boolean): boolean {
    this.sharedState.planMode = enabled
    return enabled
  }

  setEventSink(sink: RuntimeEventSink | null): void {
    this.eventSink = sink
  }

  /**
   * Surface a repo-local hook's live progress to the UI. Emitted straight to
   * the event sink (not persisted) so a "running hook…" row can appear and
   * then resolve to pass/fail while the hook executes.
   */
  emitHookProgress(update: {
    id: string
    phase: 'running' | 'done'
    ok?: boolean
    event: 'pre_tool_use' | 'post_tool_use'
    tool: string
    command: string
  }): void {
    this.eventSink?.({
      kind: 'hook_progress',
      id: update.id,
      phase: update.phase,
      ok: update.ok,
      hookEvent: update.event,
      tool: update.tool,
      command: update.command,
    })
  }

  setAskUser(askUser: AskUserOverride | null): void {
    this.interaction.askUserOverride = askUser
  }

  setAskToolUser(askUser: AskToolUserOverride | null): void {
    this.interaction.askToolUserOverride = askUser
  }

  setNotifyDeny(notify: NotifyDenyOverride | null): void {
    this.interaction.notifyDenyOverride = notify
  }

  setNotifyPolicy(notify: NotifyPolicyOverride | null): void {
    this.interaction.notifyPolicyOverride = notify
  }

  /**
   * Drain notices accumulated at construction time (e.g. malformed
   * permissions.json). Returns the notices and clears the buffer. Call
   * once at TUI mount or before the first headless turn so they surface
   * exactly once.
   */
  consumeStartupNotices(onWarning?: (message: string) => void): readonly string[] {
    const out = this.startupNotices
    this.startupNotices = []
    this.warningSink = onWarning ?? ((message) => process.stderr.write(`\n${message}\n`))
    return out
  }

  abort(): void {
    this.currentAbort?.abort()
  }

  isRunning(): boolean {
    return this.currentAbort !== null
  }

  getSessionId(): string {
    return this.sessionId
  }

  getCwd(): string {
    return this.cwd
  }

  /** Never silently drop project restrictions when entering an untrusted workspace. */
  protected checkWorkspaceChange(cwd: string): void {
    if (cwd === this.workspaceCwd || isWorkspaceTrusted(cwd)) return
    if (['permissions.json', 'hooks.json'].some((file) => existsSync(join(cwd, '.orchentra', file)))) {
      throw new Error(
        'This workspace has local permissions or hooks. Open it in Orchentra and trust it before switching.',
      )
    }
  }

  setCwd(cwd: string): string {
    this.checkWorkspaceChange(cwd)
    this.cwd = cwd
    return this.cwd
  }

  getWorkspaceRoots(): readonly string[] {
    const primary = resolve(this.cwd)
    return [primary, ...Array.from(this.extraWorkspaceRoots).filter((root) => root !== primary)]
  }

  addWorkspaceRoot(path: string): readonly string[] {
    const root = resolve(path)
    if (root !== resolve(this.cwd)) this.extraWorkspaceRoots.add(root)
    return this.getWorkspaceRoots()
  }

  getTurns(): number {
    return this.tracker.turns()
  }

  getUsage(): UsageTotals {
    return this.tracker.cumulativeUsage()
  }

  // Undefined denotes a metered route; an empty subscription has unknown limits.
  getSubscriptionUsage(): SubscriptionUsage | undefined {
    if (this.provider instanceof CodexBackendProvider) return this.provider.getSubscriptionUsage(this.model)
    if (this.provider instanceof AnthropicProvider) return this.provider.getSubscriptionUsage()
    if (
      this.provider instanceof GeminiCodeAssistProvider ||
      this.providerName === 'zen-go' ||
      (this.providerName === 'anthropic' && !process.env['ANTHROPIC_API_KEY'])
    )
      return {}
    return undefined
  }

  getContextStats(): {
    messages: number
    estimatedTokens: number
    contextWindowTokens: number
    compactThresholdRatio: number
  } {
    return {
      messages: this.messages.length,
      estimatedTokens: estimateMessagesTokens(this.messages, defaultEstimator),
      contextWindowTokens: contextWindowForModel(this.model),
      compactThresholdRatio: this.compactionThreshold,
    }
  }

  listContextFiles(): readonly ContextFile[] {
    return collectContextFiles(this.messages)
  }

  getContextBreakdown(): ContextBreakdown {
    const serverOf = (name: string): string => (isMcpToolName(name) ? name.split('__')[1] : 'built-in')
    return {
      toolSources: groupToolSources(this.tools.listForProvider?.() ?? this.tools.list(), serverOf, defaultEstimator),
      duplicateReads: findDuplicateReads(this.messages),
    }
  }

  getPlanItems(): Readonly<SharedToolState['todos']> {
    return this.sharedState.todos
  }

  getGoal(): SessionGoal | null {
    return this.goal
  }

  setGoal(objective: string): SessionGoal {
    this.goal = { objective, createdAt: new Date().toISOString() }
    return this.goal
  }

  clearGoal(): void {
    this.goal = null
  }

  listTaskSummaries(): readonly SessionTaskSummary[] {
    return this.sharedState.taskStore.list().map((task) => ({
      id: task.taskId,
      status: task.status,
      prompt: task.prompt,
      output: task.output,
      createdAt: task.createdAt,
      completedAt: task.completedAt,
    }))
  }

  cancelTask(id: string): boolean {
    const task = this.sharedState.taskStore.get(id)
    if (!task) return false
    this.sharedState.taskStore.cancel(id)
    return true
  }

  getTerseBreakdown(): readonly TerseModeUsage[] {
    return this.tracker.terseBreakdown()
  }

  getSavings(): SpineSavings {
    return this.tracker.savings()
  }

  getBudgetControls(): SpineBudgetControls {
    return {
      maxCostUsd: this.budgetConfig?.maxCostUsd,
      warnCostUsd: this.budgetConfig?.warnCostUsd,
      toolOutputBudgetChars: this.toolOutputBudgetChars,
      compactionThreshold: this.compactionThreshold,
      keepRecentOnCompact: this.keepRecentOnCompact,
    }
  }

  setBudgetControls(controls: Partial<SpineBudgetControls>): SpineBudgetControls {
    this.budgetConfig = {
      maxCostUsd: controls.maxCostUsd ?? this.budgetConfig?.maxCostUsd,
      warnCostUsd: controls.warnCostUsd ?? this.budgetConfig?.warnCostUsd,
    }
    if ('maxCostUsd' in controls && controls.maxCostUsd === undefined) this.budgetConfig.maxCostUsd = undefined
    if ('warnCostUsd' in controls && controls.warnCostUsd === undefined) this.budgetConfig.warnCostUsd = undefined
    if (controls.toolOutputBudgetChars !== undefined) this.toolOutputBudgetChars = controls.toolOutputBudgetChars
    if (controls.compactionThreshold !== undefined) this.compactionThreshold = controls.compactionThreshold
    if (controls.keepRecentOnCompact !== undefined) this.keepRecentOnCompact = controls.keepRecentOnCompact
    return this.getBudgetControls()
  }

  getCostLimits(): { maxCostUsd?: number; warnCostUsd?: number } {
    return {
      maxCostUsd: this.budgetConfig?.maxCostUsd,
      warnCostUsd: this.budgetConfig?.warnCostUsd,
    }
  }

  listPermissionRules(): readonly PolicyRule[] {
    return this.policyHandle.ruleset.rules.slice()
  }

  listStoredPermissionRules(): readonly StoredPermissionRule[] {
    return this.permissionStore.list()
  }

  // Legacy getters (backward compat)
  get currentModel(): string {
    return this.model
  }

  get currentPermissionMode(): PermissionMode {
    return this.permissionMode
  }

  get turns(): number {
    return this.tracker.turns()
  }

  get cumulativeUsage(): UsageTotals {
    return this.tracker.cumulativeUsage()
  }
}
