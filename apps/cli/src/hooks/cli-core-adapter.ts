import {
  HookRunner as CoreHookRunner,
  type HookRunResult,
  type RunHookOptions,
  type LifecycleHookEvent as CoreLifecycleEvent,
} from '@orchentra/cli-core'
import { createHookRunner, parseAnnotation, type HookRunner, type ParsedAnnotationOutput } from './hook-runner'
import type { HookProgressUpdate, LifecycleHookEvent } from './types'

/** cli-core's PascalCase lifecycle events → the `.orchentra/hooks.json` snake_case names. */
const LIFECYCLE_EVENT_MAP: Record<CoreLifecycleEvent, LifecycleHookEvent> = {
  SessionStart: 'session_start',
  SessionEnd: 'session_end',
  PreCompact: 'pre_compact',
  PostCompact: 'post_compact',
  SubagentStart: 'subagent_start',
  SubagentStop: 'subagent_stop',
}

function allowWithMessages(messages: string[], parsed?: Partial<HookRunResult>): HookRunResult {
  return {
    denied: false,
    failed: false,
    cancelled: false,
    messages,
    ...parsed,
  }
}

function abortSignalOf(opts: RunHookOptions): AbortSignal | undefined {
  return opts.signal instanceof AbortSignal ? opts.signal : undefined
}

function parseArgs(inputJson: string): unknown {
  try {
    return JSON.parse(inputJson)
  } catch {
    return inputJson
  }
}

function parseAnnotations(annotations: readonly string[] | undefined): ParsedAnnotationOutput {
  const merged: ParsedAnnotationOutput = { messages: [], denied: false }
  for (const annotation of annotations ?? []) {
    const parsed = parseAnnotation(annotation)
    merged.messages.push(...parsed.messages)
    merged.denied = merged.denied || parsed.denied
    if (parsed.permissionOverride) merged.permissionOverride = parsed.permissionOverride
    if (parsed.permissionReason) merged.permissionReason = parsed.permissionReason
    if (parsed.updatedInput) merged.updatedInput = parsed.updatedInput
  }
  return merged
}

export class CliCoreHookAdapter extends CoreHookRunner {
  private readonly inner: HookRunner
  private extensionHooks: import('./types').HookMatch[] = []

  setExtensionHooks(hooks: import('./types').HookMatch[]): void {
    this.extensionHooks = hooks
  }

  constructor(cwd: string, onProgress?: (update: HookProgressUpdate) => void, trusted = true) {
    super()
    this.inner = createHookRunner({
      cwd,
      onProgress,
      config: trusted ? undefined : { version: 1, hooks: [] },
      additionalHooks: () => this.extensionHooks,
    })
  }

  override allowsSpeculativeTool(toolName: string): boolean {
    return this.inner.allowsSpeculativeTool(toolName)
  }

  override async runPreToolUse(toolName: string, toolInput: string, opts: RunHookOptions = {}): Promise<HookRunResult> {
    const args = parseArgs(toolInput)
    const signal = abortSignalOf(opts)
    const result = await this.inner.firePreToolUse(toolName, args, signal)
    const parsed = parseAnnotations(result.annotations)
    if (parsed.denied) {
      return {
        denied: true,
        failed: false,
        cancelled: false,
        messages: parsed.messages,
        permissionOverride: parsed.permissionOverride,
        permissionReason: parsed.permissionReason,
        updatedInput: parsed.updatedInput,
      }
    }
    if (result.blocked) {
      const reason = result.blockedReason ?? `${toolName} blocked by pre_tool_use hook`
      return {
        denied: true,
        failed: false,
        cancelled: signal?.aborted ?? false,
        messages: [reason, ...parsed.messages],
        permissionOverride: parsed.permissionOverride,
        permissionReason: parsed.permissionReason,
        updatedInput: parsed.updatedInput,
      }
    }
    return allowWithMessages(parsed.messages, {
      permissionOverride: parsed.permissionOverride,
      permissionReason: parsed.permissionReason,
      updatedInput: parsed.updatedInput,
    })
  }

  override async runPostToolUse(
    toolName: string,
    toolInput: string,
    toolOutput: string,
    _isError: boolean,
    opts: RunHookOptions = {},
  ): Promise<HookRunResult> {
    const args = parseArgs(toolInput)
    const result = await this.inner.firePostToolUse(toolName, args, toolOutput, abortSignalOf(opts))
    return allowWithMessages(parseAnnotations(result.annotations).messages)
  }

  override async runPostToolUseFailure(
    toolName: string,
    toolInput: string,
    toolError: string,
    opts: RunHookOptions = {},
  ): Promise<HookRunResult> {
    const args = parseArgs(toolInput)
    const result = await this.inner.firePostToolUse(toolName, args, new Error(toolError), abortSignalOf(opts))
    return allowWithMessages(parseAnnotations(result.annotations).messages)
  }

  override async runLifecycle(event: CoreLifecycleEvent, payload: Record<string, unknown> = {}): Promise<void> {
    await this.inner.fireLifecycle(LIFECYCLE_EVENT_MAP[event], payload)
  }
}
