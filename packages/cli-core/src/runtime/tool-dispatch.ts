import type { RuntimeBudget } from './budget'
import type { RunContextStore, ContextDescriptor } from './context-store'
import type { RuntimeHost } from './conversation-types'
import type { PermissionDecisionEvent, ToolCall, ToolResultPayload } from './events'
import type { HookRunner } from './hooks'
import type { RlmProgramEnvironment } from './program-environment'
import type { SpeculativeBinding, SpeculativeExecution, SpeculativeToolBroker } from './speculative-tools'
import { toolResultPath, verifiedRecoveryDir } from './tool-output-recovery'
import type { ToolContext } from './tools'
import { childPermissionDeps } from '../permissions/child-permissions'

const PLAN_MODE_ALLOWED_TOOLS = new Set<string>(['exit_plan_mode', 'enter_plan_mode', 'todo_write'])

/** Run-scoped RLM state the class owns; read on each use because teardown clears it. */
export interface ToolDispatchHost extends RuntimeHost {
  contextStore(): RunContextStore | null
  programEnvironment(): RlmProgramEnvironment | null
  speculativeTools(): SpeculativeToolBroker | null
  speculativeBinding(): SpeculativeBinding | null
  setSpeculativeBinding(binding: SpeculativeBinding | null): void
}

export async function runProviderTool(
  host: ToolDispatchHost,
  call: ToolCall,
  budget: RuntimeBudget,
): Promise<{ payload: ToolResultPayload; permission?: PermissionDecisionEvent }> {
  // Checked here so that neither a queued read nor a later serial call starts after an abort.
  if (host.deps.signal?.aborted) {
    return { payload: { id: call.id, content: `aborted before ${call.name} started`, isError: true } }
  }
  const binding = host.speculativeTools()?.bind(call.id, call.name, call.input) ?? null
  if (!binding) await host.speculativeTools()?.retainOnly()
  host.setSpeculativeBinding(binding)
  try {
    return await runTool(host, call, budget)
  } finally {
    host.setSpeculativeBinding(null)
    await binding?.finish()
  }
}

function toolContext(host: ToolDispatchHost, call: ToolCall, budget: RuntimeBudget): ToolContext {
  const recoveryDir = verifiedRecoveryDir(toolResultPath(host.config.cwd, host.config.sessionId, call.id))
  return {
    sessionId: host.config.sessionId,
    cwd: host.config.cwd,
    // Trimmed results point the model at this session's recovery files, so the
    // read tools must be able to open them.
    workspaceRoots: [...(host.deps.workspaceRoots ?? [host.config.cwd]), ...(recoveryDir ? [recoveryDir] : [])],
    toolOutputBudgetChars: host.config.toolOutputBudgetChars,
    model: host.config.model,
    contextWindowTokens: host.config.contextWindowTokens,
    sharedState: host.deps.sharedState,
    askUser: host.deps.askUser,
    provider: host.deps.provider,
    tools: host.deps.tools,
    permissionMode: host.deps.permissionMode,
    childPermissions: childPermissionDeps(host.deps),
    spinePrompt: host.deps.spinePrompt,
    budget,
    subagentDepth: host.deps.subagentDepth,
    quirks: host.deps.quirks,
    providerName: host.config.providerName,
    harnessVersion: host.config.harnessVersion,
    traceSink: host.deps.traceSink,
    contextStore: host.contextStore() ?? undefined,
    programEnvironment: host.programEnvironment() ?? undefined,
    signal: host.deps.signal,
  }
}

/** The call as permission checks must see it: with any input still waiting in its session. */
function withPendingInput(host: ToolDispatchHost, call: ToolCall, ctx: ToolContext): ToolCall {
  ctx.pendingInput = host.deps.tools.pendingInput?.(call.name, call.input, ctx) ?? []
  return ctx.pendingInput.length > 0 ? { ...call, pendingInput: ctx.pendingInput } : call
}

async function runTool(
  host: ToolDispatchHost,
  call: ToolCall,
  budget: RuntimeBudget,
  options: { nonInteractivePermission?: boolean } = {},
): Promise<{ payload: ToolResultPayload; permission?: PermissionDecisionEvent }> {
  const ctx = toolContext(host, call, budget)

  if (host.deps.sharedState?.planMode && !PLAN_MODE_ALLOWED_TOOLS.has(call.name)) {
    return {
      payload: {
        id: call.id,
        content: `plan mode active: tool "${call.name}" is blocked. Call exit_plan_mode to resume execution.`,
        isError: true,
      },
    }
  }

  const inputJson = JSON.stringify(call.input)
  const hookOptions = { signal: host.deps.signal }

  let preHook: Awaited<ReturnType<HookRunner['runPreToolUse']>> | undefined
  if (host.deps.hookRunner) {
    preHook = await host.deps.hookRunner.runPreToolUse(call.name, inputJson, hookOptions)
  }
  // The run was aborted before the hook could answer: nothing cleared this call.
  if (preHook?.cancelled) {
    return { payload: { id: call.id, content: `hook cancelled: ${preHook.messages.join('; ')}`, isError: true } }
  }

  let permission: PermissionDecisionEvent | undefined
  if (host.deps.enforcer && host.deps.enforcerAskUser && host.deps.permissionMode) {
    const hookReason = preHook?.permissionReason ?? (preHook?.messages.join('; ') || undefined)
    const hookOverride = preHook?.permissionOverride
      ? {
          decision: preHook.permissionOverride,
          reason: hookReason,
        }
      : preHook?.denied
        ? {
            decision: 'deny' as const,
            reason: hookReason ?? 'denied by pre-tool hook',
          }
        : undefined
    const decision = await host.deps.enforcer.enforce(withPendingInput(host, call, ctx), {
      mode: host.deps.permissionMode,
      askUser: options.nonInteractivePermission ? async () => 'deny' : host.deps.enforcerAskUser,
      store: host.deps.enforcerStore,
      notifyDeny: host.deps.enforcerNotifyDeny,
      policy: host.deps.enforcerPolicy,
      notifyPolicy: host.deps.enforcerNotifyPolicy,
      toolRequirements: host.deps.enforcerToolRequirements,
      hookOverride,
      workspaceRoot: host.config.cwd,
    })
    if (decision.kind === 'deny') {
      permission = {
        kind: 'permission_decision',
        tool: call.name,
        toolCallId: call.id,
        decision: 'deny',
        reason: decision.reason,
      }
      return {
        payload: { id: call.id, content: `permission denied: ${decision.reason}`, isError: true },
        permission,
      }
    }
    permission = { kind: 'permission_decision', tool: call.name, toolCallId: call.id, decision: 'allow' }
  }

  if (preHook?.denied) {
    return {
      payload: { id: call.id, content: `hook denied: ${preHook.messages.join('; ')}`, isError: true },
      permission,
    }
  }

  // The run can be aborted while the hook or the permission check is pending, prompt included.
  if (host.deps.signal?.aborted) {
    return { payload: { id: call.id, content: `aborted before ${call.name} started`, isError: true }, permission }
  }

  try {
    const r = await host.deps.tools.execute(call.name, call.input, ctx)

    if (host.deps.hookRunner) {
      await host.deps.hookRunner.runPostToolUse(call.name, inputJson, r.content, r.isError, hookOptions)
    }

    const payload: ToolResultPayload = { id: call.id, content: r.content, isError: r.isError }
    if (r.data !== undefined) payload.data = r.data
    if (r.images !== undefined) payload.images = r.images
    if (r.artifacts !== undefined) payload.artifacts = r.artifacts
    if (r.evidence !== undefined) payload.evidence = r.evidence
    if (r.mutatesWorkspace === true) payload.mutatesWorkspace = true
    if (r.effectSteps !== undefined) payload.effectSteps = r.effectSteps
    if (!r.isError && host.contextStore()) {
      const operation =
        call.name === 'context_read'
          ? 'read'
          : call.name === 'context_search'
            ? 'search'
            : call.name === 'context_store'
              ? 'store'
              : null
      const handle =
        operation === 'store'
          ? (r.data as { handle?: unknown } | undefined)?.handle
          : (call.input as { handle?: unknown } | undefined)?.handle
      if (operation && typeof handle === 'string') {
        await host.appendInternalEvent({ kind: 'context_access', operationId: call.id, operation, handle })
      }
    }
    return { payload, permission }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)

    if (host.deps.hookRunner) {
      await host.deps.hookRunner.runPostToolUseFailure(call.name, inputJson, message, hookOptions)
    }

    return { payload: { id: call.id, content: message, isError: true }, permission }
  }
}

/**
 * Whether the permission check would let this call through silently. A dry run:
 * nobody is prompted or notified, and `runTool` still makes the real decision.
 */
export async function allowedWithoutPrompt(
  host: ToolDispatchHost,
  call: ToolCall,
  budget: RuntimeBudget,
): Promise<boolean> {
  const { deps, config } = host
  if (!deps.enforcer || !deps.enforcerAskUser || !deps.permissionMode) return true
  const checked = withPendingInput(host, call, toolContext(host, call, budget))
  const decision = await deps.enforcer.enforce(checked, {
    mode: deps.permissionMode,
    askUser: async () => 'deny',
    store: deps.enforcerStore,
    policy: deps.enforcerPolicy,
    toolRequirements: deps.enforcerToolRequirements,
    workspaceRoot: config.cwd,
  })
  return decision.kind === 'allow'
}

export async function maybeStoreToolResult(
  host: ToolDispatchHost,
  call: ToolCall,
  result: ToolResultPayload,
): Promise<ContextDescriptor | null> {
  if (!host.contextStore() || call.name.startsWith('context_')) return null
  const rich =
    result.data !== undefined ||
    (result.images?.length ?? 0) > 0 ||
    (result.evidence?.length ?? 0) > 0 ||
    (result.artifacts?.length ?? 0) > 0
  const large = result.content.length > (host.config.contextInlineThresholdChars ?? 8_000)
  if (!rich && !large) return null
  try {
    return await host.contextStore()!.storeToolResult(result, call.name)
  } catch {
    // Quota or persistence failure falls back to the existing bounded
    // transport path. The actual result is still emitted and traced.
    return null
  }
}

export async function dispatchProgramTool(
  host: ToolDispatchHost,
  name: string,
  input: unknown,
  budget: RuntimeBudget,
): Promise<ToolResultPayload> {
  const reused = await host.speculativeBinding()?.consume(name, input)
  if (reused) return reused
  return (await executeProgramTool(host, name, input, budget, false)).result
}

export function dispatchSpeculativeProgramTool(
  host: ToolDispatchHost,
  name: string,
  input: unknown,
  budget: RuntimeBudget,
): Promise<SpeculativeExecution> {
  return executeProgramTool(host, name, input, budget, true)
}

async function executeProgramTool(
  host: ToolDispatchHost,
  name: string,
  input: unknown,
  budget: RuntimeBudget,
  speculative: boolean,
): Promise<SpeculativeExecution> {
  if (name === 'rlm_execute') {
    return {
      result: { id: host.newId(), content: 'Recursive rlm_execute calls are not allowed.', isError: true },
      reusable: false,
    }
  }
  if (budget.snapshot().exhausted) {
    return {
      result: { id: host.newId(), content: 'shared run budget exhausted before program tool call', isError: true },
      reusable: false,
    }
  }
  const call: ToolCall = { id: `${speculative ? 'speculative' : 'program'}-${host.newId()}`, name, input }
  const spanId = host.newId()
  await host.appendInternalEvent({ kind: 'tool_use', call })
  await host.appendInternalEvent({
    kind: 'span_start',
    spanId,
    name: 'program_tool_call',
    startedAt: host.now(),
    attributes: { tool: name, tool_call_id: call.id, speculative },
  })
  const { payload, permission } = await runTool(host, call, budget, {
    nonInteractivePermission: speculative,
  })
  if (permission) await host.appendInternalEvent(permission)
  await host.appendInternalEvent({ kind: 'tool_result', result: payload })
  await host.appendInternalEvent({
    kind: 'span_end',
    spanId,
    endedAt: host.now(),
    status: payload.isError ? 'error' : 'ok',
    ...(payload.isError ? { error: payload.content } : {}),
    attributes: { tool: name, tool_call_id: call.id, speculative },
  })
  return { result: payload, reusable: permission?.decision !== 'deny' }
}
