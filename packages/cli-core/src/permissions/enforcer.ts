import { resolve } from 'node:path'
import type { ToolCall } from '../runtime/events'
import { permissionModeRank, type PermissionMode } from '../runtime/permissions'
import { detectDestructive } from './destructive'
import { isBashReadOnly } from './bash-read-only'
import type { PolicyRule, PolicyVerdict } from './policy'
import { shellLines } from './shell-input'
import { nestedShellCommands } from './shell-substitution'
import type { PermissionStore } from './store'

export type PromptChoice = 'allow-once' | 'allow-pattern' | 'deny' | 'cancel'

export interface PromptRequest {
  readonly toolName: string
  readonly inputJson: string
  /** Glob hint shown next to "Yes, and allow this pattern". */
  readonly suggestedPattern: string
  /** Active mode at the time of the prompt. */
  readonly currentMode: PermissionMode
  /** Mode the tool requires, when prompting because of escalation. */
  readonly requiredMode?: PermissionMode
  /** Why the user is being prompted (hook reason / matched ask rule / escalation copy). */
  readonly reason?: string
}

export type AskUser = (request: PromptRequest) => Promise<PromptChoice>

export type Decision = { kind: 'allow' } | { kind: 'deny'; reason: string }

export interface EnforcerContext {
  readonly mode: PermissionMode
  readonly askUser: AskUser
  readonly store?: PermissionStore
  /**
   * Optional declarative-policy hook. Called with the tool call; returns the
   * verdict from the policy engine. When present, consulted between the
   * destructive-pattern check and the in-memory store. Its denials also
   * outrank a hook "ask", so approving that prompt cannot permit them.
   */
  readonly policy?: (toolCall: ToolCall) => PolicyVerdict
  /**
   * Optional sink invoked when a policy rule fires (allow, deny, or ask).
   * UIs use it to surface "auto-allowed by policy: <pattern>" / "denied by
   * policy: <pattern>" / "ask required by policy: <pattern>" notices so
   * users see what is silently approving, blocking, or forcing a prompt.
   */
  readonly notifyPolicy?: (info: {
    readonly kind: 'allow' | 'deny' | 'ask'
    readonly rule: PolicyRule
  }) => Promise<void>
  /**
   * Optional sink for destructive-pattern denials. The enforcer does not
   * await it for the decision — the call is denied either way — but UIs can
   * use it to surface a red banner so the user knows what was blocked and
   * why. Awaited so callers can sequence the banner ahead of the next turn.
   */
  readonly notifyDeny?: (info: {
    readonly toolName: string
    readonly inputJson: string
    readonly reason: string
  }) => Promise<void>
  /**
   * Optional per-tool minimum mode. When the active mode rank is lower than
   * the required mode, "allow" verdicts (policy / store) are downgraded to a
   * user prompt — escalation must be confirmed every time. Tools not present
   * default to the active mode (no escalation).
   */
  readonly toolRequirements?: Readonly<Record<string, PermissionMode>>
  /**
   * Optional override emitted by a pre-tool hook (HookRunResult.permissionOverride).
   * Threaded into the decision: "deny" short-circuits with the hook's reason;
   * "ask" forces a user prompt; "allow" skips the policy.allow/store/mode-allow
   * paths but still defers to a matching policy.ask rule (so a user-defined ask
   * rule cannot be silently bypassed by a hook). Destructive patterns still win.
   */
  readonly hookOverride?: {
    readonly decision: 'allow' | 'deny' | 'ask'
    readonly reason?: string
  }
  /**
   * Workspace root for the boundary check on write/edit tools. When set, a
   * write to a path outside this root in workspace-write mode is denied
   * before the hook/policy/store/prompt chain runs. Read-only mode denies
   * all writes; danger-full-access bypasses the check. Without it, the
   * boundary is not enforced (caller has not opted into the check).
   */
  readonly workspaceRoot?: string
}

export interface Enforcer {
  enforce(toolCall: ToolCall, ctx: EnforcerContext): Promise<Decision>
}

const READ_TOOLS = new Set(['read', 'read_file', 'glob', 'glob_search', 'grep', 'grep_search'])
const WRITE_TOOLS = new Set(['write', 'write_file', 'edit', 'edit_file', 'notebook_edit'])

export function createEnforcer(): Enforcer {
  return {
    async enforce(toolCall, ctx) {
      const shell = shellLines(toolCall)
      for (const cmd of shell ?? []) {
        const destructive = detectDestructive(cmd)
        if (destructive) {
          const reason = `destructive pattern: ${destructive.name}`
          await ctx.notifyDeny?.({
            toolName: toolCall.name,
            inputJson: JSON.stringify(toolCall.input),
            reason,
          })
          return { kind: 'deny', reason }
        }
      }

      const toolName = normalizeToolName(toolCall.name)

      if (WRITE_TOOLS.has(toolName)) {
        const writeDeny = checkFileWrite(ctx, toolCall)
        if (writeDeny) return writeDeny
      }

      const hook = ctx.hookOverride
      if (hook?.decision === 'deny') {
        return { kind: 'deny', reason: hook.reason ?? `denied by pre-tool hook for ${toolCall.name}` }
      }

      // Policy denies come before the hook prompt: approving it must not permit
      // what a rule forbids.
      const v = ctx.policy?.(toolCall)
      if (v?.kind === 'deny') {
        await ctx.notifyPolicy?.({ kind: 'deny', rule: v.rule })
        return { kind: 'deny', reason: `policy deny: ${v.rule.pattern}` }
      }
      if (hook?.decision === 'ask') {
        return promptUser(toolCall, ctx, { reason: hook.reason })
      }

      if (v) {
        if (v.kind === 'ask') {
          await ctx.notifyPolicy?.({ kind: 'ask', rule: v.rule })
          return promptUser(toolCall, ctx, { reason: `matches ask rule '${v.rule.pattern}'` })
        }
        if (v.kind === 'allow' && !needsEscalation(ctx, toolCall)) {
          await ctx.notifyPolicy?.({ kind: 'allow', rule: v.rule })
          return { kind: 'allow' }
        }
        if (v.kind === 'allow' && needsEscalation(ctx, toolCall)) {
          await ctx.notifyPolicy?.({ kind: 'allow', rule: v.rule })
          return promptUser(toolCall, ctx, escalationReason(ctx, toolCall))
        }
      }

      if (hook?.decision === 'allow') {
        if (needsEscalation(ctx, toolCall)) return promptUser(toolCall, ctx, escalationReason(ctx, toolCall))
        return { kind: 'allow' }
      }

      // As in `evaluate`: bash denials bind pty and substitutions, bash allowances do not.
      const bashDenied = shell
        // Unscannable lines were already denied as destructive above.
        ?.flatMap((line) => [line, ...(nestedShellCommands(line) ?? [])])
        .some((command) => ctx.store?.decide('bash', { command }) === 'deny')
      const stored = bashDenied ? 'deny' : ctx.store?.decide(toolCall.name, toolCall.input)
      if (stored === 'deny') return { kind: 'deny', reason: 'denied by stored rule' }

      if (isReadAllowed(ctx, toolCall)) return { kind: 'allow' }

      if (modeGrants(ctx, toolCall)) return { kind: 'allow' }

      if (toolName === 'bash' && !hook) {
        const cmd = extractBashCommand(toolCall.input)
        if (cmd && isBashReadOnly(cmd)) return { kind: 'allow' }
      }

      if (stored === 'allow' && !needsEscalation(ctx, toolCall)) return { kind: 'allow' }

      if (needsEscalation(ctx, toolCall)) {
        return promptUser(toolCall, ctx, escalationReason(ctx, toolCall))
      }
      return promptUser(toolCall, ctx)
    },
  }
}

function extractWritePath(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const obj = input as Record<string, unknown>
  for (const key of ['file_path', 'filePath', 'path', 'notebook_path', 'notebookPath']) {
    const v = obj[key]
    if (typeof v === 'string') return v
  }
  return null
}

function normalizeToolName(toolName: string): string {
  return toolName.toLowerCase()
}

function isWithinWorkspace(path: string, workspaceRoot: string): boolean {
  const root = resolve(workspaceRoot)
  const normalized = path.startsWith('/') ? resolve(path) : resolve(root, path)
  const rootWithSlash = root.endsWith('/') ? root : `${root}/`
  return normalized === root || normalized.startsWith(rootWithSlash)
}

function checkFileWrite(ctx: EnforcerContext, toolCall: ToolCall): Decision | null {
  if (ctx.mode === 'read-only') {
    return { kind: 'deny', reason: `file writes are not allowed in 'read-only' mode` }
  }
  if (!ctx.workspaceRoot) return null
  if (ctx.mode === 'danger-full-access') return null
  const path = extractWritePath(toolCall.input)
  if (path === null) return null
  if (!isWithinWorkspace(path, ctx.workspaceRoot)) {
    return { kind: 'deny', reason: `path '${path}' is outside workspace root '${ctx.workspaceRoot}'` }
  }
  return null
}

/**
 * Whether the active mode authorizes this call on its own, the way
 * `danger-full-access` is documented to and `workspace-write` is named for.
 * Everything that must outrank a mode grant has already run by the time this
 * is consulted: destructive bash patterns, the read-only and outside-workspace
 * write denials, hook deny/ask, policy deny/ask, and stored denials. A per-tool
 * requirement above the active mode still forces the escalation prompt.
 *
 * `workspace-write` grants file writes because `checkFileWrite` has already
 * confined them to the workspace root. It deliberately does not grant
 * arbitrary `bash`: a shell command cannot be bounded to the workspace the way
 * a write path can, so it stays prompt-gated unless `isBashReadOnly` cleared it
 * earlier.
 */
function modeGrants(ctx: EnforcerContext, toolCall: ToolCall): boolean {
  if (needsEscalation(ctx, toolCall)) return false
  if (ctx.mode === 'allow' || ctx.mode === 'danger-full-access') return true
  if (ctx.mode === 'workspace-write') return WRITE_TOOLS.has(normalizeToolName(toolCall.name))
  return false
}

function needsEscalation(ctx: EnforcerContext, toolCall: ToolCall): boolean {
  const required = requiredModeFor(ctx, toolCall.name)
  if (!required) return false
  return permissionModeRank(ctx.mode) < permissionModeRank(required)
}

function isReadAllowed(ctx: EnforcerContext, toolCall: ToolCall): boolean {
  const required = requiredModeFor(ctx, toolCall.name)
  if (required) return required === 'read-only' && !needsEscalation(ctx, toolCall)
  return READ_TOOLS.has(normalizeToolName(toolCall.name))
}

function escalationReason(ctx: EnforcerContext, toolCall: ToolCall): { reason: string; requiredMode?: PermissionMode } {
  const required = requiredModeFor(ctx, toolCall.name)
  return {
    reason: `requires escalation from ${ctx.mode} to ${required ?? ctx.mode}`,
    requiredMode: required,
  }
}

function requiredModeFor(ctx: EnforcerContext, toolName: string): PermissionMode | undefined {
  if (!ctx.toolRequirements) return undefined
  return ctx.toolRequirements[toolName] ?? ctx.toolRequirements[normalizeToolName(toolName)]
}

interface PromptOptions {
  reason?: string
  requiredMode?: PermissionMode
}

async function promptUser(toolCall: ToolCall, ctx: EnforcerContext, opts: PromptOptions = {}): Promise<Decision> {
  const suggestedPattern = deriveSuggestedPattern(toolCall)
  const request: PromptRequest = {
    toolName: toolCall.name,
    inputJson: JSON.stringify(toolCall.input),
    suggestedPattern,
    currentMode: ctx.mode,
    requiredMode: opts.requiredMode,
    reason: opts.reason,
  }
  const choice = await ctx.askUser(request)

  if (choice === 'allow-pattern') {
    ctx.store?.remember({ tool: toolCall.name, pattern: suggestedPattern, decision: 'allow' })
    return { kind: 'allow' }
  }
  if (choice === 'allow-once') return { kind: 'allow' }
  if (choice === 'cancel') return { kind: 'deny', reason: 'user cancelled the prompt' }
  return { kind: 'deny', reason: 'user denied this command' }
}

function deriveSuggestedPattern(toolCall: ToolCall): string {
  if (toolCall.name.toLowerCase() === 'bash') {
    const cmd = extractBashCommand(toolCall.input)
    if (cmd) {
      const head = cmd.trim().split(/\s+/).slice(0, 2).join(' ')
      return `${head} *`
    }
  }
  return toolCall.name
}

function extractBashCommand(input: unknown): string | null {
  if (input && typeof input === 'object' && 'command' in input) {
    const cmd = (input as { command: unknown }).command
    if (typeof cmd === 'string') return cmd
  }
  return null
}
