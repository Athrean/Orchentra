import type { BudgetConfig, RuntimeBudget } from './budget'
import type { LlmSummarizer, TokenEstimator } from './compaction'
import type { CompletionPolicy } from './completion-policy'
import type { ContextSeed, RunContextStore } from './context-store'
import type { RuntimeEvent, ToolEffectStep } from './events'
import type { ExecutionProfile } from './execution-profile'
import type { ImageContent } from './image'
import type { LoopDetectionConfig } from './loop-detector'
import type { ModelFunctionLimits } from './model-functions'
import type { ChatMessage, EffortTier, Provider } from './provider'
import type { QuirkCounters } from './quirks'
import type { GateDecisionRecord, RunState } from './run-state'
import type { SystemPrompt } from './system-prompt'
import type { AskUserHandler, SharedToolState, ToolRegistry } from './tools'
import type { TraceSink } from './trace'
import type { EmittedSpec } from './trace-to-spec'
import type { PermissionDeps } from '../permissions/child-permissions'

export interface ConversationConfig {
  model: string
  maxOutputTokens: number
  contextWindowTokens: number
  compactionThreshold: number
  keepRecentOnCompact: number
  /**
   * Max chars of a tool result sent to the provider; over this it's trimmed (head+tail).
   * Defaults to DEFAULT_TOOL_OUTPUT_BUDGET_CHARS; 0 disables.
   */
  toolOutputBudgetChars?: number
  budget: BudgetConfig
  /**
   * Repeated-tool-call guardrail. Defaults on; set `repeatThreshold: 0` to
   * disable. See LoopDetector for the window semantics.
   */
  loopDetection?: LoopDetectionConfig
  sessionId: string
  cwd: string
  effort?: EffortTier
  thinkingTokenBudget?: number
  estimator?: TokenEstimator
  /** Provider backend name, recorded in the trace manifest when known. */
  providerName?: string
  /** Harness (CLI) version, recorded in the trace manifest when known. */
  harnessVersion?: string
  /** Inference architecture used for this run; defaults to the direct control. */
  executionProfile?: ExecutionProfile
  /** RLM provider-history threshold; larger tool text becomes an addressable handle. */
  contextInlineThresholdChars?: number
  /** SG5 default-off exact-call speculation; ignored outside the RLM profile. */
  speculativeToolCalls?: boolean
}

export interface ConversationDeps extends PermissionDeps {
  provider: Provider
  tools: ToolRegistry
  systemPrompt: SystemPrompt
  /**
   * Run-scoped budget shared across turns (and, via ToolContext, sub-agent
   * calls) within one invocation. When absent the runtime creates a
   * turn-scoped budget from `config.budget`.
   */
  budget?: RuntimeBudget
  permissionMode?: import('./permissions').PermissionMode
  spinePrompt?: string
  /**
   * Optional LLM-backed summarizer for compaction. When present, dropped turns
   * are summarized by the model instead of clipped-and-concatenated. Best-effort
   * and bounded — compaction falls back to the deterministic summary if it fails.
   */
  compactionSummarizer?: LlmSummarizer
  /**
   * Persists the untrimmed tool output so it can be read back later. Defaults
   * to writing under the OS temp dir (see toolResultPath).
   * Injectable so tests/hosts can avoid real disk I/O or redirect storage.
   */
  persistToolOutput?: (path: string, content: string) => Promise<void>
  /** Override for tests; defaults to appending the note to the session's NOTES.md. */
  persistCompactionNote?: (path: string, note: string) => Promise<void>
  /**
   * Trace destination for this runtime's runs. Defaults to a FileTraceSink
   * writing per-run events.jsonl + manifest.json under
   * `.orchentra/traces/<run-id>/`, so every run — including sub-agent runs —
   * leaves an auditable trace unless a test injects a no-op.
   */
  traceSink?: TraceSink
  /**
   * Optional EMIT adapter for hosts that provide their own trace sink. Without
   * it, the default FileTraceSink emits a spec only after its manifest seals.
   */
  emitTraceSpec?: (input: {
    readonly cwd: string
    readonly traceId: string
    readonly state: RunState
    readonly decision: GateDecisionRecord
  }) => Promise<EmittedSpec>
  onEvent?: (event: RuntimeEvent) => void | Promise<void>
  signal?: AbortSignal
  clock?: () => string
  idGen?: () => string
  sharedState?: SharedToolState
  askUser?: AskUserHandler
  workspaceRoots?: readonly string[]
  /**
   * Nesting depth when this runtime drives a sub-agent. Forwarded into every
   * ToolContext so a nested `agent` call sees its own depth and the recursion
   * cap holds down the tree.
   */
  subagentDepth?: number
  /**
   * Run-wide per-model deviation counters (malformed args, unknown tools).
   * Forwarded into every ToolContext; pass the parent's instance into
   * sub-agent runtimes so one run accumulates one set of counters.
   */
  quirks?: QuirkCounters
  /** Injectable RLM context store. Production creates one per trace/run. */
  contextStore?: RunContextStore
  /** Provider/model resolution for an explicit nested-model override. */
  resolveNestedModel?: (raw: string) => {
    readonly model: string
    readonly provider: Provider
    readonly providerName: string
  }
  /** RLM model-function caps; defaults preserve the existing depth/fan-out 2/4 policy. */
  modelFunctionLimits?: Partial<ModelFunctionLimits>
  /** Effects of async RLM children that no tool result carries, in run order. */
  onDetachedEffects?: (steps: readonly ToolEffectStep[]) => void
}

export interface RunInput {
  userMessage: string
  /** Images the user attached to this message. */
  images?: ImageContent[]
  /** Selected large inputs kept behind run-scoped handles in RLM mode. */
  contextItems?: readonly ContextSeed[]
  priorMessages?: ChatMessage[]
  /** Compact prior context before this turn, regardless of threshold. */
  forceCompaction?: boolean
  /** Enables evidence-gated completion for this autonomous objective. */
  completionPolicy?: CompletionPolicy
  /** Last durable state from a prior interrupted turn. */
  runState?: RunState
  /** Marks the provider turn as continuation rather than a new objective. */
  resume?: boolean
}

/** What the functions split out of ConversationRuntime receive instead of `this`. */
export interface RuntimeHost {
  readonly config: ConversationConfig
  readonly deps: ConversationDeps
  now(): string
  newId(): string
  appendInternalEvent(event: RuntimeEvent): Promise<void>
}

/** The class's emit(): records, traces and yields one event of the run. */
export type Emit = (event: RuntimeEvent) => AsyncIterable<RuntimeEvent>
