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
  ImageContent,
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
  modelSupportsVision,
  activeProfileMode,
  profileFor,
} from '@orchentra/cli-core'
import { applyModelProfile, DefaultToolRegistry, isMcpToolName } from '@orchentra/cli-tools'
import { TurnInteraction } from './live-cli-interaction'
import type {
  AskToolUserOverride,
  AskUserOverride,
  NotifyDenyOverride,
  NotifyPolicyOverride,
} from './live-cli-interaction'

export type ModelResolver = (raw: string) => { model: string; provider: Provider; providerName: string }

export interface ModelSwitchOptions {
  /** Replace the images already in history with a text note in requests to the new model. */
  omitImages?: boolean
  /** Allow images already in history to be sent to a different vendor. */
  confirmCrossVendor?: boolean
}

export type ModelSwitchResult =
  | { readonly ok: true; readonly model: string; readonly imagesOmitted: number }
  | { readonly ok: false; readonly message: string }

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

/** Gateways whose ids are `<gateway>/<model>`, leaving the vendor to the model family name. */
const FAMILY_NAMED_GATEWAYS: ReadonlySet<string> = new Set(['antigravity', 'zen', 'zen-go'])

/**
 * A gateway forwards to another vendor, so that vendor counts too. Unknown
 * families stay distinct: a needless confirmation beats a silent upload.
 */
export function vendorOf(providerName: string, model: string): string {
  const id = model.trim().toLowerCase()
  if (providerName === 'openrouter') return `openrouter/${id.replace(/^~/, '').split('/')[0]}`
  if (!FAMILY_NAMED_GATEWAYS.has(providerName)) return providerName
  const name = id.slice(id.indexOf('/') + 1)
  return `${providerName}/${/^[a-z]+/.exec(name)?.[0] ?? name}`
}

/** Only the outgoing request changes; the session history keeps its images. */
function withoutImages(provider: Provider, omits: (image: ImageContent) => boolean): Provider {
  return {
    stream: (request) =>
      provider.stream({
        ...request,
        messages: request.messages.map((message) => {
          const kept = message.images?.filter((image) => !omits(image)) ?? []
          const omitted = (message.images?.length ?? 0) - kept.length
          if (omitted === 0) return message
          const note = `[${omitted} image(s) omitted at the user's request; not visible to this model]`
          return {
            ...message,
            content: message.content ? `${message.content}\n\n${note}` : note,
            images: kept.length > 0 ? kept : undefined,
          }
        }),
      }),
  }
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
  /** What turns send through; wraps `baseProvider` while images are omitted. */
  protected provider: Provider
  private baseProvider: Provider
  private omittedImages: ReadonlySet<ImageContent> | null = null
  /**
   * Every refused switch this session. Their confirmation commands stay on
   * screen, so each must keep reaching the destination it was shown with.
   */
  private readonly blockedSwitches: { requested: string; resolved: ReturnType<ModelResolver> }[] = []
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
  private history: ChatMessage[] = []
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
    this.baseProvider = deps.provider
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

  protected get messages(): ChatMessage[] {
    return this.history
  }

  // Clearing, rewinding, compacting and resuming all assign through this boundary.
  protected set messages(messages: ChatMessage[]) {
    this.history = messages
    const omitted = this.omittedImages
    if (!omitted) return
    const textOnly = !modelSupportsVision(this.model)
    if (messages.some((message) => message.images?.some((image) => textOnly || omitted.has(image)))) return
    this.omittedImages = null
    this.provider = this.baseProvider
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

  /** Throws when the switch is refused, so callers cannot save or announce a model that is not active. */
  setModel(newModel: string): string {
    const result = this.switchModel(newModel)
    if (!result.ok) throw new Error(result.message)
    return result.model
  }

  /**
   * Switch models without stranding or silently re-uploading the images in
   * history. A null model applies the options to the active one.
   */
  switchModel(newModel: string | null, options: ModelSwitchOptions = {}): ModelSwitchResult {
    const resolved = this.switchTarget(newModel, options)
    const images = this.messages.flatMap((message) => message.images ?? [])

    if (options.omitImages && images.length > 0) {
      return { ok: true, model: this.applyModel(resolved, new Set(images)), imagesOmitted: images.length }
    }
    // Selecting the active model again must not bring omitted images back.
    if (this.omittedImages && resolved.model === this.model && !options.confirmCrossVendor) {
      return { ok: true, model: this.applyModel(resolved, this.omittedImages), imagesOmitted: 0 }
    }

    const problem = images.length > 0 ? this.imageSwitchProblem(resolved, images.length, options) : null
    if (problem) {
      // Resolving a model also points the shared tools at it, so point them back.
      this.applyToolProfile(this.model)
      this.blockedSwitches.push({ requested: newModel ?? resolved.model, resolved })
      return { ok: false, message: `Model not changed (still ${this.model}). ${problem}` }
    }
    return { ok: true, model: this.applyModel(resolved), imagesOmitted: 0 }
  }

  /** Ids that are already resolved must not go through user aliases a second time. */
  private switchTarget(newModel: string | null, options: ModelSwitchOptions): ReturnType<ModelResolver> {
    if (newModel === null) {
      return { model: this.model, provider: this.baseProvider, providerName: this.providerName }
    }
    if (options.omitImages || options.confirmCrossVendor) {
      // Warnings print the resolved id, so that reading wins over an alias of the same name.
      const reversed = [...this.blockedSwitches].reverse()
      const blocked =
        reversed.find(({ resolved }) => resolved.model === newModel) ??
        reversed.find(({ requested }) => requested === newModel)
      if (blocked) {
        this.applyToolProfile(blocked.resolved.model)
        return blocked.resolved
      }
    }
    return this.resolveModel(newModel)
  }

  private applyToolProfile(model: string): void {
    if (this.tools instanceof DefaultToolRegistry) {
      applyModelProfile(this.tools, profileFor(model, activeProfileMode()))
    }
  }

  private imageSwitchProblem(
    target: ReturnType<ModelResolver>,
    count: number,
    options: ModelSwitchOptions,
  ): string | null {
    const omit = `/model ${target.model} --omit-images`
    if (!modelSupportsVision(target.model)) {
      return (
        `This session contains ${count} image(s) and ${target.model} does not accept images. ` +
        `Run "${omit}" to send a text note in their place, or choose a model that accepts images.`
      )
    }
    const from = vendorOf(this.providerName, this.model)
    const to = vendorOf(target.providerName, target.model)
    // Images omitted so far may never have reached the current vendor either.
    if (options.confirmCrossVendor || (from === to && !this.omittedImages)) return null
    return (
      `Switching to ${target.model} would send ${count} image(s) from this session to ${to}. ` +
      `Run "/model ${target.model} --confirm-cross-vendor" to allow that, or "${omit}" to leave them out.`
    )
  }

  protected applyModel(
    resolved: ReturnType<ModelResolver>,
    omittedImages: ReadonlySet<ImageContent> | null = null,
  ): string {
    // A text-only model can never take an image, so later ones are omitted there too.
    const textOnly = !modelSupportsVision(resolved.model)
    this.model = resolved.model
    this.baseProvider = resolved.provider
    this.omittedImages = omittedImages
    this.provider = omittedImages
      ? withoutImages(resolved.provider, (image) => textOnly || omittedImages.has(image))
      : resolved.provider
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
    if (this.baseProvider instanceof CodexBackendProvider) return this.baseProvider.getSubscriptionUsage(this.model)
    if (this.baseProvider instanceof AnthropicProvider) return this.baseProvider.getSubscriptionUsage()
    if (
      this.baseProvider instanceof GeminiCodeAssistProvider ||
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
