import { createHash } from 'node:crypto'
import type { ConsoleErrorEntry, FailedRequestEntry } from './browser'
import type { RuntimeBudget } from './budget'
import type { ConversationDeps, RunInput, RuntimeHost } from './conversation-types'
import type { DoneReason, RuntimeEvent, ToolArtifact, UsageTotals } from './events'
import { OptimizationTracker } from './optimization'
import type { RlmProgramEnvironment } from './program-environment'
import type { ProviderToolSchema } from './provider'
import type { GateDecisionRecord, RunState } from './run-state'
import { FileTraceSink, type TraceSink, type TraceManifest, type TestResultEntry } from './trace'
import { billedTokens, cachedTokens, estimatedCostUsd } from './usage'

type TraceHost = Pick<RuntimeHost, 'config' | 'deps' | 'now'>

/** Run state the manifest reads but does not own. */
interface RunResources {
  readonly programEnvironment: RlmProgramEnvironment | null
  readonly activeBudget: RuntimeBudget | null
}

export interface ActiveTrace {
  optimization: OptimizationTracker
  sink: TraceSink
  traceId: string
  startedAt: string
  task: string
  systemPromptVersion: string
  promptPartitionHashes: TraceManifest['promptPartitionHashes']
  toolDefinitionsHash: string
  eventCounts: Record<string, number>
  contextSizeCurve: number[]
  // Open model_call spans (spanId → epoch ms) so span_end can close latency.
  modelCallStarts: Map<string, number>
  modelCallLatenciesMs: number[]
  compactions: { droppedMessageCount: number; tokensSaved: number }[]
  filesChanged: ToolArtifact[]
  subAgentTraceIds: string[]
  // M2 browser evidence, accumulated from tool-result evidence mid-stream.
  browserActive: boolean
  browserLastUrl: string | null
  browserNavigations: number
  browserConsoleErrors: ConsoleErrorEntry[]
  browserNetworkFailures: FailedRequestEntry[]
  browserConsoleSeen: Set<string>
  browserNetworkSeen: Set<string>
  screenshots: string[]
  testResults: TestResultEntry[]
  gateDecisions: GateDecisionRecord[]
  pendingEmission?: { state: RunState; decision: GateDecisionRecord }
}

function versionHash(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 12)
}

export function createActiveTrace(
  host: TraceHost,
  traceId: string,
  input: Pick<RunInput, 'userMessage'>,
  // The caller's own reads of deps: the manifest hashes what the provider is sent.
  { tools, systemPrompt }: Pick<ConversationDeps, 'tools' | 'systemPrompt'>,
  advertisedTools: ProviderToolSchema[] | null,
): ActiveTrace {
  return {
    optimization: new OptimizationTracker(
      versionHash(
        JSON.stringify({
          tools: advertisedTools ?? tools.listForProvider?.() ?? tools.list(),
          static: systemPrompt.static,
        }),
      ),
    ),
    sink: host.deps.traceSink ?? new FileTraceSink(host.config.cwd, traceId),
    traceId,
    startedAt: host.now(),
    task: input.userMessage,
    systemPromptVersion: versionHash(systemPrompt.static),
    promptPartitionHashes: {
      static: versionHash(systemPrompt.static),
      trustedDynamic: versionHash(systemPrompt.dynamic),
      untrustedReference: versionHash(systemPrompt.untrustedReference),
    },
    toolDefinitionsHash: versionHash(JSON.stringify(advertisedTools ?? tools.listForProvider?.() ?? tools.list())),
    eventCounts: {},
    contextSizeCurve: [],
    modelCallStarts: new Map(),
    modelCallLatenciesMs: [],
    compactions: [],
    filesChanged: [],
    subAgentTraceIds: [],
    browserActive: false,
    browserLastUrl: null,
    browserNavigations: 0,
    browserConsoleErrors: [],
    browserNetworkFailures: [],
    browserConsoleSeen: new Set(),
    browserNetworkSeen: new Set(),
    screenshots: [],
    testResults: [],
    gateDecisions: [],
  }
}

/**
 * Accumulates the manifest signals that only exist mid-stream: context
 * size per model call, model-call latency, compactions, file artifacts,
 * and sub-agent trace ids surfaced through agent-tool evidence.
 */
export function recordManifestSignals(trace: ActiveTrace, event: RuntimeEvent): void {
  trace.optimization.observe(event)
  if (event.kind === 'usage') {
    trace.contextSizeCurve.push(event.turn.inputTokens + event.turn.cacheReadTokens + event.turn.cacheCreationTokens)
  } else if (event.kind === 'span_start' && event.name === 'model_call') {
    trace.modelCallStarts.set(event.spanId, Date.parse(event.startedAt))
  } else if (event.kind === 'span_end' && trace.modelCallStarts.has(event.spanId)) {
    const started = trace.modelCallStarts.get(event.spanId)!
    trace.modelCallStarts.delete(event.spanId)
    const ended = Date.parse(event.endedAt)
    trace.modelCallLatenciesMs.push(
      Number.isFinite(started) && Number.isFinite(ended) ? Math.max(0, ended - started) : 0,
    )
  } else if (event.kind === 'compacted') {
    trace.compactions.push({ droppedMessageCount: event.droppedMessageCount, tokensSaved: event.tokensSaved })
  } else if (event.kind === 'gate_decision') {
    trace.gateDecisions.push(event.decision)
  } else if (event.kind === 'recursive_link') {
    if (!trace.subAgentTraceIds.includes(event.childTraceId)) trace.subAgentTraceIds.push(event.childTraceId)
  } else if (event.kind === 'model_job' && event.job.traceId) {
    if (!trace.subAgentTraceIds.includes(event.job.traceId)) trace.subAgentTraceIds.push(event.job.traceId)
  } else if (event.kind === 'tool_result') {
    for (const artifact of event.result.artifacts ?? []) {
      const seen = trace.filesChanged.some((a) => a.uri === artifact.uri && a.action === artifact.action)
      if (!seen) trace.filesChanged.push(artifact)
    }
    for (const item of event.result.evidence ?? []) {
      if (item.kind === 'subagent' && item.detail && typeof item.detail === 'object') {
        const childTraceId = (item.detail as Record<string, unknown>).traceId
        if (typeof childTraceId === 'string') trace.subAgentTraceIds.push(childTraceId)
      } else {
        recordBrowserSignal(trace, item)
      }
    }
  }
}

/**
 * Pulls M2 browser evidence out of a tool result into the manifest: navigation
 * targets, per-snapshot console/network deltas (and cumulative diagnostics on
 * failures, deduped by timestamp so a repeated cumulative dump is not
 * double-counted), screenshots, and exit-status test results.
 */
function recordBrowserSignal(trace: ActiveTrace, item: { kind: string; detail?: unknown }): void {
  const detail = (item.detail ?? {}) as Record<string, unknown>
  if (item.kind === 'browser-navigation') {
    trace.browserActive = true
    trace.browserNavigations++
    if (typeof detail.url === 'string') trace.browserLastUrl = detail.url
  } else if (item.kind === 'browser-snapshot') {
    trace.browserActive = true
    if (typeof detail.url === 'string') trace.browserLastUrl = detail.url
    mergeConsole(trace, detail.newConsoleErrors)
    mergeNetwork(trace, detail.newFailedRequests)
  } else if (item.kind === 'browser-action') {
    trace.browserActive = true
  } else if (item.kind === 'browser-diagnostics') {
    trace.browserActive = true
    mergeConsole(trace, detail.consoleErrors)
    mergeNetwork(trace, detail.failedRequests)
  } else if (item.kind === 'browser-screenshot') {
    if (typeof detail.path === 'string' && !trace.screenshots.includes(detail.path)) {
      trace.screenshots.push(detail.path)
    }
  } else if (item.kind === 'exit-status') {
    if (typeof detail.command === 'string' && typeof detail.exitCode === 'number') {
      trace.testResults.push({ command: detail.command, exitCode: detail.exitCode, passed: detail.exitCode === 0 })
    }
  }
}

function mergeConsole(trace: ActiveTrace, raw: unknown): void {
  if (!Array.isArray(raw)) return
  for (const entry of raw as ConsoleErrorEntry[]) {
    const key = `${entry.at}\x00${entry.text}`
    if (trace.browserConsoleSeen.has(key)) continue
    trace.browserConsoleSeen.add(key)
    trace.browserConsoleErrors.push(entry)
  }
}

function mergeNetwork(trace: ActiveTrace, raw: unknown): void {
  if (!Array.isArray(raw)) return
  for (const entry of raw as FailedRequestEntry[]) {
    const key = `${entry.at}\x00${entry.method}\x00${entry.url}\x00${entry.status ?? ''}`
    if (trace.browserNetworkSeen.has(key)) continue
    trace.browserNetworkSeen.add(key)
    trace.browserNetworkFailures.push(entry)
  }
}

export function buildManifest(
  host: TraceHost,
  trace: ActiveTrace,
  reason: DoneReason,
  steps: number,
  usage: UsageTotals,
  { programEnvironment, activeBudget }: RunResources,
): TraceManifest {
  const endedAt = host.now()
  const startedMs = Date.parse(trace.startedAt)
  const endedMs = Date.parse(endedAt)
  return {
    traceId: trace.traceId,
    schemaVersion: 2,
    optimization: trace.optimization.snapshot(programEnvironment?.schedulerSnapshot() ?? null),
    sessionId: host.config.sessionId,
    task: trace.task,
    model: host.config.model,
    provider: host.config.providerName ?? null,
    harnessVersion: host.config.harnessVersion ?? null,
    executionProfile: host.config.executionProfile ?? 'direct',
    systemPromptVersion: trace.systemPromptVersion,
    promptPartitionHashes: trace.promptPartitionHashes,
    toolDefinitionsHash: trace.toolDefinitionsHash,
    startedAt: trace.startedAt,
    endedAt,
    latencyMs: Number.isFinite(startedMs) && Number.isFinite(endedMs) ? Math.max(0, endedMs - startedMs) : 0,
    doneReason: reason,
    steps,
    usage,
    billedTokens: billedTokens(usage),
    cachedTokens: cachedTokens(usage),
    estimatedCostUsd: activeBudget
      ? activeBudget.snapshot().costUsd
      : estimatedCostUsd(usage, host.config.budget.model ?? host.config.model),
    contextSizeCurve: trace.contextSizeCurve,
    modelCallLatenciesMs: trace.modelCallLatenciesMs,
    retries: null,
    loopDetections: trace.eventCounts['loop_detected'] ?? 0,
    compactions: trace.compactions,
    subAgentTraceIds: trace.subAgentTraceIds,
    filesChanged: trace.filesChanged,
    quirks: host.deps.quirks?.snapshot() ?? {},
    eventCounts: trace.eventCounts,
    browserState: trace.browserActive ? { lastUrl: trace.browserLastUrl, navigations: trace.browserNavigations } : null,
    screenshots: trace.screenshots.length > 0 ? trace.screenshots : null,
    // `[]` is meaningful once the browser ran (clean console/network); null means it never ran.
    consoleErrors: trace.browserActive ? trace.browserConsoleErrors : null,
    networkFailures: trace.browserActive ? trace.browserNetworkFailures : null,
    testResults: trace.testResults.length > 0 ? trace.testResults : null,
    gateDecisions: trace.gateDecisions.length > 0 ? trace.gateDecisions : null,
    graderResult: null,
    failureCategory: reason === 'stop' ? null : reason,
  }
}
