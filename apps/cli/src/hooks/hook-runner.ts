import { randomUUID } from 'node:crypto'
import type { PermissionOverride } from '@orchentra/cli-core'
import { loadHooks } from './load-hooks'
import { matchHooks, matchLifecycleHooks } from './match'
import { runHook } from './run-hook'
import type { HookConfig, HookExecutionContext, HookFireResult, HookProgressUpdate, LifecycleHookEvent } from './types'

export interface HookRunnerOptions {
  /**
   * Working directory the hook config is read from. The runner looks for
   * `.orchentra/hooks.json` under this path. Operators expect this to match
   * the CLI's `cwd` so a repo's hooks file lives with the repo.
   */
  readonly cwd: string

  /**
   * Pre-loaded config. When provided, the runner uses this instead of reading
   * `.orchentra/hooks.json`. Primarily useful in tests; production callers
   * pass `cwd` and let `loadHooks` parse the file.
   */
  readonly config?: HookConfig
  readonly additionalHooks?: () => readonly import('./types').HookMatch[]

  /**
   * Live progress callback fired around each hook that actually runs, so the
   * UI can show a "running hook…" row that resolves to pass/fail. Only invoked
   * when a hook matches — silent when nothing runs.
   */
  readonly onProgress?: (update: HookProgressUpdate) => void
}

export interface HookRunner {
  allowsSpeculativeTool(toolName: string): boolean
  /** Aborting `signal` kills the running hook; a killed pre-hook blocks the tool. */
  firePreToolUse(toolName: string, args: unknown, signal?: AbortSignal): Promise<HookFireResult>
  firePostToolUse(
    toolName: string,
    args: unknown,
    resultOrError: string | Error,
    signal?: AbortSignal,
  ): Promise<HookFireResult>
  /**
   * Fire the matching lifecycle hooks (session/compaction/sub-agent) in order.
   * Non-blocking: a non-zero exit is ignored. Returns each hook's trimmed
   * stdout as an annotation, purely informational.
   */
  fireLifecycle(event: LifecycleHookEvent, payload?: Record<string, unknown>): Promise<readonly string[]>
}

const NOOP_RESULT: HookFireResult = { blocked: false }

export interface ParsedAnnotationOutput {
  messages: string[]
  denied: boolean
  permissionOverride?: PermissionOverride
  permissionReason?: string
  updatedInput?: string
}

/** Interpret one hook's stdout: the JSON decision protocol, or plain text as a message. */
export function parseAnnotation(annotation: string): ParsedAnnotationOutput {
  const trimmed = annotation.trim()
  if (!trimmed) return { messages: [], denied: false }

  let root: Record<string, unknown>
  try {
    const parsed = JSON.parse(trimmed)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { messages: [annotation], denied: false }
    }
    root = parsed as Record<string, unknown>
  } catch {
    return { messages: [annotation], denied: false }
  }

  const output: ParsedAnnotationOutput = { messages: [], denied: false }

  const systemMessage = root.systemMessage
  if (typeof systemMessage === 'string') output.messages.push(systemMessage)

  const reason = root.reason
  if (typeof reason === 'string') output.messages.push(reason)

  if (root.continue === false || root.decision === 'block') {
    output.denied = true
  }

  const specific = root.hookSpecificOutput
  if (specific && typeof specific === 'object' && !Array.isArray(specific)) {
    const obj = specific as Record<string, unknown>
    const additionalContext = obj.additionalContext
    if (typeof additionalContext === 'string') output.messages.push(additionalContext)

    const decision = obj.permissionDecision
    if (decision === 'allow' || decision === 'deny' || decision === 'ask') {
      output.permissionOverride = decision
      if (decision === 'deny') output.denied = true
    }

    const permissionReason = obj.permissionDecisionReason
    if (typeof permissionReason === 'string') output.permissionReason = permissionReason

    const updatedInput = obj.updatedInput
    if (updatedInput !== undefined) output.updatedInput = JSON.stringify(updatedInput)
  }

  if (output.messages.length === 0) output.messages.push((output.denied && output.permissionReason) || annotation)
  return output
}

/**
 * Construct a hook runner bound to the given workspace. Reads
 * `.orchentra/hooks.json` once at construction time so a malformed file
 * doesn't surprise the user mid-session — operators must restart the CLI
 * to reload hooks.
 */
export function createHookRunner(options: HookRunnerOptions): HookRunner {
  const config = options.config ?? loadHooks(options.cwd)
  const onProgress = options.onProgress
  const active = (): HookConfig => ({ version: 1, hooks: [...config.hooks, ...(options.additionalHooks?.() ?? [])] })

  function report(event: 'pre_tool_use' | 'post_tool_use', tool: string, command: string): (ok: boolean) => void {
    if (!onProgress) return () => {}
    const id = randomUUID()
    onProgress({ id, phase: 'running', event, tool, command })
    return (ok) => onProgress({ id, phase: 'done', ok, event, tool, command })
  }

  return {
    allowsSpeculativeTool(toolName): boolean {
      return (
        matchHooks(active(), 'pre_tool_use', toolName).length === 0 &&
        matchHooks(active(), 'post_tool_use', toolName).length === 0
      )
    },
    async firePreToolUse(toolName, args, signal): Promise<HookFireResult> {
      const hooks = matchHooks(active(), 'pre_tool_use', toolName)
      if (hooks.length === 0) return NOOP_RESULT

      const annotations: string[] = []
      for (const hook of hooks) {
        const ctx: HookExecutionContext = { event: 'pre_tool_use', tool: toolName, args }
        const done = report('pre_tool_use', toolName, hook.command)
        const result = await runHook(hook, ctx, { cwd: options.cwd, signal })
        done(result.exitCode === 0)
        if (result.exitCode !== 0) {
          const reason = result.stderr.trim() || `${hook.command} exited with code ${result.exitCode}`
          return { blocked: true, blockedReason: reason, annotations: annotations.length > 0 ? annotations : undefined }
        }
        const stdout = result.stdout.trim()
        if (stdout.length > 0) annotations.push(stdout)
        // A JSON deny is final even on exit 0: a later hook must not get to overwrite it.
        const parsed = parseAnnotation(stdout)
        if (parsed.denied) return { blocked: true, blockedReason: parsed.messages.join('; '), annotations }
      }

      return annotations.length > 0 ? { blocked: false, annotations } : NOOP_RESULT
    },

    async firePostToolUse(toolName, args, resultOrError, signal): Promise<HookFireResult> {
      const hooks = matchHooks(active(), 'post_tool_use', toolName).filter(
        (hook) => !hook.when || hook.when === (resultOrError instanceof Error ? 'failure' : 'success'),
      )
      if (hooks.length === 0) return NOOP_RESULT

      const ctx: HookExecutionContext = {
        event: 'post_tool_use',
        tool: toolName,
        args,
        ...(resultOrError instanceof Error ? { error: resultOrError.message } : { result: resultOrError }),
      }

      const annotations: string[] = []
      for (const hook of hooks) {
        const done = report('post_tool_use', toolName, hook.command)
        const result = await runHook(hook, ctx, { cwd: options.cwd, signal })
        done(result.exitCode === 0)
        const stdout = result.stdout.trim()
        if (stdout.length > 0) annotations.push(stdout)
      }

      return annotations.length > 0 ? { blocked: false, annotations } : NOOP_RESULT
    },

    async fireLifecycle(event, payload = {}): Promise<readonly string[]> {
      // Lifecycle hooks are silent background notifications: no progress row, and
      // a non-zero exit never blocks. Only their stdout is captured, in order.
      const hooks = matchLifecycleHooks(active(), event)
      if (hooks.length === 0) return []

      const annotations: string[] = []
      for (const hook of hooks) {
        const result = await runHook(hook, { event, ...payload }, { cwd: options.cwd })
        const stdout = result.stdout.trim()
        if (stdout.length > 0) annotations.push(stdout)
      }
      return annotations
    },
  }
}
