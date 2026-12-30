import type { ToolCall } from '../runtime/events'
import { commandTail } from './classifier'
import { permissionMatcher } from './pattern'
import { shellLines, shellSubjects } from './shell-input'

export interface PolicyRule {
  readonly tool: string
  readonly pattern: string
  readonly decision: 'allow' | 'deny' | 'ask'
}

export interface Ruleset {
  readonly version: number
  readonly rules: readonly PolicyRule[]
}

export type PolicyVerdict =
  | { readonly kind: 'allow'; readonly rule: PolicyRule }
  | { readonly kind: 'deny'; readonly rule: PolicyRule }
  | { readonly kind: 'ask'; readonly rule: PolicyRule }
  | { readonly kind: 'no-match' }

/**
 * Pure policy decision. Walks the ruleset once collecting matching rules,
 * then applies precedence:
 *   1. Any matching deny → deny (last matching deny cited).
 *   2. Otherwise, any matching ask → ask (last matching ask cited).
 *   3. Otherwise, any matching allow → allow (last matching allow cited).
 *   4. Otherwise → no-match (caller falls through to next layer).
 *
 * "Last cited" lets users tighten a broad rule with a more specific one
 * later in the file, even though the global deny-precedence still applies.
 * Ask sits between deny and allow so users can force prompts on otherwise
 * allowed commands (e.g. allow `git *` but ask on `git push *`).
 *
 * `pty` types into a shell, so `bash` deny and ask rules bind it too: one
 * matching line is enough. `bash` allow rules do not carry over, because the
 * text may be going to another program (`test = ...` typed into python). An
 * allow rule for `pty` itself must match every possible input line.
 *
 * A deny or ask binds any simple command, including those in substitutions.
 * An allow must cover them all. Excessive nesting matches only deny and ask.
 */
export function evaluate(toolCall: ToolCall, ruleset: Ruleset): PolicyVerdict {
  const name = toolCall.name.toLowerCase()
  const shell = shellLines(toolCall)
  const subjects = shell ? shellSubjects(shell)?.map(commandTail) : [extractSubject(toolCall.input)]
  // Preserve restrictions written against the entire chain.
  const wholeLines = shell?.map(commandTail)
  let lastAllow: PolicyRule | null = null
  let lastAsk: PolicyRule | null = null
  let lastDeny: PolicyRule | null = null
  for (const rule of ruleset.rules) {
    const ruleTool = rule.tool.toLowerCase()
    const fromBash = shell && name === 'pty' && ruleTool === 'bash' && rule.decision !== 'allow'
    if (ruleTool !== name && !fromBash) continue
    const hit = permissionMatcher(rule.pattern)
    if (rule.decision === 'allow') {
      if (subjects?.every(hit)) lastAllow = rule
      continue
    }
    if (subjects && !subjects.some(hit) && !wholeLines?.some(hit)) continue
    if (rule.decision === 'deny') lastDeny = rule
    else lastAsk = rule
  }
  if (lastDeny) return { kind: 'deny', rule: lastDeny }
  if (lastAsk) return { kind: 'ask', rule: lastAsk }
  if (lastAllow) return { kind: 'allow', rule: lastAllow }
  return { kind: 'no-match' }
}

const SUBJECT_KEYS = [
  'command',
  'path',
  'file_path',
  'filePath',
  'notebook_path',
  'notebookPath',
  'url',
  'pattern',
  'code',
  'message',
] as const

/**
 * Non-bash subject extraction. Tries the SUBJECT_KEYS in order — first
 * string-typed value wins. Returns empty string when none match, so pattern
 * "*" still matches and specific patterns do not.
 */
function extractSubject(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const obj = input as Record<string, unknown>
  for (const key of SUBJECT_KEYS) {
    const v = obj[key]
    if (typeof v === 'string') return v
  }
  return ''
}
