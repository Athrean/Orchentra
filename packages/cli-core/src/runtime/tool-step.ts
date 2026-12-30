import type { RuntimeBudget } from './budget'
import { SNAPSHOT_CONTENT_MARKER, supersedeSnapshots } from './browser-context'
import type { Emit } from './conversation-types'
import type { RuntimeEvent, SpanAttributeValue, ToolCall, ToolResultPayload } from './events'
import type { ChatMessage } from './provider'
import { classifyRecovery } from './recovery'
import type { StartedToolCall } from './parallel-reads'
import type { RlmSession } from './rlm-session'
import { incrementRetry, recordToolResult, resultMutatesWorkspace, type RunState } from './run-state'
import { maybeStoreToolResult, runProviderTool, type ToolDispatchHost } from './tool-dispatch'
import { budgetToolOutput, DEFAULT_TOOL_OUTPUT_BUDGET_CHARS } from './tool-output-budget'
import { persistOriginalToolOutput, toolResultPath } from './tool-output-recovery'

interface ToolStep {
  call: ToolCall
  /** Set when the call is already running as part of a parallel batch. */
  started?: StartedToolCall
  stepSpanId: string
  /** Appended to in place. */
  messages: ChatMessage[]
  budget: RuntimeBudget
  runState: RunState
}

/**
 * Whether the output is that of a failure. `pty` returns a failed command as a
 * successful call, because the session is fine, and puts the exit code in `data`.
 */
function commandFailed(result: ToolResultPayload): boolean {
  const exitCode = (result.data as { exitCode?: unknown } | null | undefined)?.exitCode
  return result.isError || (typeof exitCode === 'number' && exitCode !== 0)
}

/** Runs one tool call of a turn and returns its result and the run state after it. */
export async function* runToolStep(
  host: ToolDispatchHost,
  run: Pick<RlmSession, 'recordDetachedEffects'>,
  emit: Emit,
  { call, started, stepSpanId, messages, budget, runState }: ToolStep,
): AsyncGenerator<RuntimeEvent, { runState: RunState; result: ToolResultPayload }> {
  const toolSpanId = host.newId()
  yield* emit({
    kind: 'span_start',
    spanId: toolSpanId,
    parentSpanId: stepSpanId,
    name: 'tool_call',
    startedAt: started?.startedAt ?? host.now(),
    attributes: { tool: call.name, tool_call_id: call.id },
  })
  runState = run.recordDetachedEffects(host, runState)
  const early = await started?.outcome
  const { payload: result, permission } = early ?? (await runProviderTool(host, call, budget))
  if (call.name !== 'rlm_execute' && resultMutatesWorkspace(result)) {
    host.programEnvironment()?.noteWorkspaceMutation()
  }
  if (permission) yield* emit(permission)
  // RLM mode keeps large/rich results in the run context store. The full
  // typed result still goes to display + trace; only the provider-bound
  // copy becomes a handle. Direct mode retains its exact trim/recovery path.
  const contextDescriptor = await maybeStoreToolResult(host, call, result)
  if (contextDescriptor) {
    await host.appendInternalEvent({
      kind: 'context_access',
      operationId: call.id,
      operation: 'store',
      handle: contextDescriptor.handle,
    })
  }
  const shouldOffload =
    contextDescriptor !== null &&
    (result.content.length > (host.config.contextInlineThresholdChars ?? 8_000) ||
      result.content.startsWith(SNAPSHOT_CONTENT_MARKER))
  const contextNote = contextDescriptor
    ? `[context_handle ${contextDescriptor.handle}] ${contextDescriptor.summary}; use context_read/context_search`
    : ''
  const providerContent = shouldOffload
    ? contextNote
    : contextNote
      ? `${result.content}\n\n${contextNote}`
      : result.content
  const recoveryPath = toolResultPath(host.config.cwd, host.config.sessionId, call.id)
  const maxChars = host.config.toolOutputBudgetChars ?? DEFAULT_TOOL_OUTPUT_BUDGET_CHARS
  const failed = commandFailed(result)
  let budgeted = budgetToolOutput(providerContent, maxChars, recoveryPath, failed)
  if (budgeted.trimmed) {
    const persist = host.deps.persistToolOutput ?? persistOriginalToolOutput
    try {
      await persist(recoveryPath, result.content)
    } catch {
      // Disk full or read-only: the run goes on without a recovery file.
      budgeted = budgetToolOutput(providerContent, maxChars, undefined, failed)
    }
  }
  messages.push({
    role: 'tool',
    content: budgeted.content,
    toolCallId: call.id,
    // Visual output (screenshots, MCP images) rides to the provider as
    // image content blocks; the budgeted text stays the model-facing note.
    ...(result.images && result.images.length > 0 ? { images: result.images } : {}),
  })
  // Keep only the newest browser snapshot live: a fresh snapshot supersedes
  // every earlier one down to a stub, so a long browser session holds one
  // a11y tree in context, not one per observation (MVP exit #3).
  if (result.content.startsWith(SNAPSHOT_CONTENT_MARKER)) {
    const evicted = supersedeSnapshots(messages)
    if (evicted > 0)
      yield* emit({
        kind: 'context_invalidated',
        reason: 'browser_snapshot_superseded',
        region: 'messages',
        messagesAffected: evicted,
        stablePrefixChanged: false,
      })
  }
  if (budgeted.trimmed) {
    yield* emit({
      kind: 'tool_output_budgeted',
      toolCallId: call.id,
      originalChars: budgeted.originalChars,
      keptChars: budgeted.keptChars,
      droppedChars: budgeted.originalChars - budgeted.keptChars,
    })
  }
  yield* emit({ kind: 'tool_result', result })
  runState = recordToolResult(runState, result, host.now())
  yield* emit({ kind: 'run_state', state: runState })
  if (result.isError) {
    const recovery = classifyRecovery({ toolName: call.name, message: result.content })
    if (recovery.action !== 'reraise') runState = incrementRetry(runState, recovery.failureClass, host.now())
    yield* emit({ kind: 'recovery_decision', decision: recovery })
  }
  const endAttrs: Record<string, SpanAttributeValue> = { tool: call.name, tool_call_id: call.id }
  const end: RuntimeEvent = {
    kind: 'span_end',
    spanId: toolSpanId,
    endedAt: early?.endedAt ?? host.now(),
    status: result.isError ? 'error' : 'ok',
    attributes: endAttrs,
  }
  if (result.isError) {
    end.error = result.content
  }
  yield* emit(end)
  return { runState, result }
}
