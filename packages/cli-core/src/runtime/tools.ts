import type { Provider, ProviderToolSchema } from './provider'
import type { ToolLevel } from './permissions'
import type { RuntimeBudget } from './budget'
import type { ToolArtifact, ToolEffectStep, ToolEvidence } from './events'
import type { ImageContent } from './image'
import type { QuirkCounters } from './quirks'
import type { ProcessSupervisor } from './process-supervisor'
import type { BrowserRunSession } from './browser'
import type { RunContextStore } from './context-store'
import type { RlmProgramEnvironment } from './program-environment'

export interface TaskHandle {
  taskId: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
  prompt?: string
  output?: string
  createdAt: string
  completedAt?: string
}

export interface TaskStore {
  create(prompt: string): TaskHandle
  get(taskId: string): TaskHandle | undefined
  list(): TaskHandle[]
  update(taskId: string, patch: Partial<TaskHandle>): void
  cancel(taskId: string): void
}

export interface TodoItem {
  id: string
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  activeForm?: string
}

export interface SharedToolState {
  taskStore: TaskStore
  todos: TodoItem[]
  agentCounter: number
  planMode: boolean
  /**
   * sha256 of each file's full content as last read or written this session,
   * keyed by absolute path. edit_file checks against it so an edit planned
   * from a stale read (file changed underneath) is rejected instead of
   * silently applied to content the model never saw.
   */
  fileReadHashes?: Map<string, string>
  /**
   * Run-scoped supervisor for background processes (dev servers). bash routes
   * `run_in_background` commands here instead of blocking on exit; the host
   * calls `shutdown()` at run end so no spawned server outlives the session.
   */
  processSupervisor?: ProcessSupervisor
  /**
   * Run-scoped browser session (a11y-driven verification). Owned by the host,
   * lazy over Playwright — constructing it pulls no browser dependency; the
   * first navigate triggers the lazy engine load. Torn down at run end via
   * `shutdown()` so no Chromium outlives the session.
   */
  browser?: BrowserRunSession
}

export interface AskUserOption {
  readonly id?: string
  readonly label: string
  readonly description?: string
}

export interface AskUserRequest {
  readonly question: string
  readonly options?: readonly AskUserOption[]
  readonly multiSelect?: boolean
  readonly allowOther?: boolean
}

export type AskUserHandler = (request: string | AskUserRequest) => Promise<string>

export interface ToolContext {
  /** Cancellation owned by the executing runtime. */
  signal?: AbortSignal
  sessionId: string
  cwd: string
  /**
   * Read/search workspace roots for this session. `cwd` remains the primary
   * write root; tools such as read_file/glob_search/grep_search may allow
   * absolute paths under these additional roots.
   */
  workspaceRoots?: readonly string[]
  /** The session's `ConversationConfig.toolOutputBudgetChars`, for nested runtimes to inherit. */
  toolOutputBudgetChars?: number
  /**
   * Current model identifier for the session. Tools that spawn nested provider
   * calls (e.g. `agent`) should default to this when no override is supplied.
   */
  model?: string
  /** Inherited only by subagents using the same model. */
  contextWindowTokens?: number
  /**
   * Active permission mode for the session. Tools that gate behavior on the
   * mode (e.g. bash sandbox bypass on danger-full-access) read it from here.
   */
  permissionMode?: import('./permissions').PermissionMode
  /**
   * The session's permission rules and tool hooks in non-prompting form. Tools
   * that start a nested runtime (e.g. `agent`) must spread this into its deps,
   * or the user's deny rules and hooks stop at the parent.
   */
  childPermissions?: import('../permissions/child-permissions').PermissionDeps
  sharedState?: SharedToolState
  askUser?: AskUserHandler
  provider?: Provider
  tools?: ToolRegistry
  /** Shared Orchentra spine prompt for nested model calls such as sub-agents. */
  spinePrompt?: string
  /**
   * Parent session's live budget. Tools that spawn nested provider calls
   * (e.g. `agent`) must check `budget.snapshot().exhausted` before starting
   * work and feed their own usage back via `budget.addUsage()` so nested
   * spend counts against the same dollar/step/token caps as the parent.
   */
  budget?: RuntimeBudget
  /**
   * Sub-agent nesting depth of this context. The root conversation runs at 0
   * (or undefined). Each sub-agent the `agent` tool spawns runs its own tool
   * calls at `depth + 1`, so the tool can enforce a recursion cap and bound
   * the nesting tree even though budget already bounds total spend.
   */
  subagentDepth?: number
  /**
   * Run-wide per-model deviation counters. The registry records malformed
   * args / unknown-tool calls here keyed by `model`; sub-agents inherit the
   * parent's instance so one run yields one set of counters.
   */
  quirks?: QuirkCounters
  /**
   * Provider backend name and harness version of the hosting run, forwarded
   * so nested runtimes (sub-agents) record the same identity in their trace
   * manifests.
   */
  providerName?: string
  harnessVersion?: string
  /**
   * Trace destination the host wants nested runtimes (sub-agents spawned by
   * the `agent` tool) to use. When set, children write here instead of
   * building their own FileTraceSink — the seam a host uses to route or
   * silence child traces (tests inject a no-op to keep sub-agents off disk).
   * Left unset in production so each sub-agent gets its own on-disk trace.
   */
  traceSink?: import('./trace').TraceSink
  /** RLM-only, run-scoped addressable context. Absent in the direct profile. */
  contextStore?: RunContextStore
  /** `ToolDefinition.pendingInput` as the permission check saw it. Unset when no check ran. */
  pendingInput?: readonly string[]
  /** Capability-empty QuickJS/Wasm environment, present only in RLM mode. */
  programEnvironment?: RlmProgramEnvironment
}

export interface ToolResult {
  /** Model-facing text — the primary field that reaches the provider. */
  content: string
  isError: boolean
  /** Structured tool-specific payload for programmatic consumers (traces, gates, UIs). */
  data?: unknown
  /**
   * Visual output (browser screenshots, MCP image results) forwarded to the
   * model as image content blocks alongside `content`. Attached to the tool
   * message and rendered per-provider; dropped for non-vision models with a
   * clear error rather than silently.
   */
  images?: ImageContent[]
  /** Side effects: files/URLs the tool created, modified, or deleted. */
  artifacts?: ToolArtifact[]
  /** Machine-checkable proof of what the run did or found. */
  evidence?: ToolEvidence[]
  /** Set when the call changed workspace files but did not list exact artifacts. */
  mutatesWorkspace?: boolean
  /** Ordered per-operation effects for composite tools such as `rlm_execute`. */
  effectSteps?: ToolEffectStep[]
}

export type ToolResourceClass =
  'context' | 'filesystem' | 'process' | 'network' | 'browser' | 'model' | 'interactive' | 'unknown'

/**
 * Scheduling facts are deliberately independent of permission level. A tool
 * is parallel/speculative only when every required bit is explicitly true.
 */
export interface ToolSchedulingMetadata {
  readonly pure: boolean
  readonly idempotent: boolean
  readonly concurrencySafe: boolean
  readonly speculativeSafe: boolean
  readonly resourceClass: ToolResourceClass
}

export const DEFAULT_TOOL_SCHEDULING: ToolSchedulingMetadata = {
  pure: false,
  idempotent: false,
  concurrencySafe: false,
  speculativeSafe: false,
  resourceClass: 'unknown',
}

export function normalizeToolScheduling(metadata?: Partial<ToolSchedulingMetadata>): ToolSchedulingMetadata {
  return { ...DEFAULT_TOOL_SCHEDULING, ...metadata }
}

export function isParallelSafe(metadata: ToolSchedulingMetadata): boolean {
  return metadata.pure && metadata.idempotent && metadata.concurrencySafe
}

export function isSpeculativeSafe(metadata: ToolSchedulingMetadata): boolean {
  return isParallelSafe(metadata) && metadata.speculativeSafe
}

export interface ToolDefinition {
  name: string
  description: string
  level: ToolLevel
  inputSchema: Record<string, unknown>
  /** Optional; absence always means serial and non-speculative. */
  scheduling?: Partial<ToolSchedulingMetadata>
  /**
   * Text from earlier calls that this call would complete (a half-typed shell
   * line), so permission rules judge the whole command. The tool must refuse to
   * run if `ToolContext.pendingInput` no longer matches.
   */
  pendingInput?(args: unknown, ctx: ToolContext): readonly string[]
  execute(args: unknown, ctx: ToolContext): Promise<ToolResult>
}

export interface ToolRegistry {
  list(): ProviderToolSchema[]
  /** Schemas advertised this step. The full registry remains available for policy and role filtering. */
  listForProvider?(): ProviderToolSchema[]
  requirements?(): Readonly<Record<string, import('./permissions').PermissionMode>>
  /** Normalized scheduling facts. Optional so injected legacy registries fail safe. */
  scheduling?(name: string): ToolSchedulingMetadata
  has(name: string): boolean
  /** See `ToolDefinition.pendingInput`. Wrappers must forward it. */
  pendingInput?(name: string, args: unknown, ctx: ToolContext): readonly string[]
  execute(name: string, args: unknown, ctx: ToolContext): Promise<ToolResult>
  register(tool: ToolDefinition): void
  /** Remove a tool (model-profile dialect swaps). Optional for compat. */
  unregister?(name: string): void
}
