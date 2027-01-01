import { shellTokens } from '../permissions/classifier'
import { scanShell } from '../permissions/shell-substitution'
import { inferToolEffects } from '../permissions/effects'
import type { ToolResultPayload } from './events'
import type { ExecutionProfile } from './execution-profile'
import { resultMutatesWorkspace } from './run-state'

const CHECK_GUIDANCE =
  'Run a non-mutating check through the requested public interface. Independently compare the actual end state with the requirements, not just the implementation’s self-consistency. Challenge assumptions with passing and failing cases, including edge cases, output paths/formats and live service/port behavior where relevant. Report any gaps.'

const FAILED_VERIFICATION_NUDGE = `You edited files and your last verification command failed. Fix the failure. ${CHECK_GUIDANCE}`

const UNVERIFIED_EDIT_NUDGE = `You edited files without running a passing verification command afterward. ${CHECK_GUIDANCE}`

interface NudgeInput {
  executionProfile?: ExecutionProfile
  hasCompletionPolicy: boolean
  stopReason: string
  toolCallCount: number
  remainingSteps: number
}

/** Set by `bash` and `pty`. `exitCode` is a number only once a command has finished. */
interface ShellData {
  exitCode?: unknown
  state?: unknown
}

/** `pty` reports a failed command as a successful call with the exit code in `data`. */
function shellFailed(result: ToolResultPayload): boolean {
  const exitCode = (result.data as ShellData | null | undefined)?.exitCode
  return result.isError || (typeof exitCode === 'number' && exitCode !== 0)
}

/**
 * Return only the submitted lines of a `pty` write. The shell keeps the previous `$?` for a
 * blank or comment line, and text without a newline has not been submitted yet.
 */
function submittedPtyCommand(input: unknown): string | undefined {
  const { input: text, enter } = (input ?? {}) as { input?: unknown; enter?: unknown }
  const lines = typeof text === 'string' ? text.split(/[\r\n]+/) : []
  if (enter === false) lines.pop()
  return lines.some((line) => line.trim() !== '' && !line.trim().startsWith('#')) ? lines.join('\n') : undefined
}

// Exclude display-only chains without requiring a known test runner: checks can
// be arbitrary project scripts, shell assertions or comparisons in a pipeline.
const TRIVIAL = new Set(
  ': true false exit return set export unset pwd echo printf ls cd cat head tail date whoami'.split(' '),
)

// The build target has no `/y` literals, hence the constructors.
/** One step of unquoted text: an escape, quoted string, redirect, opener, separator or character. */
const TOKEN = new RegExp(
  /\\[\s\S]|\$'(?:\\[\s\S]|[^'\\])*'|'[^']*'|`(?:\\[\s\S]|[^`\\])*`|<<<|[<>]&|&>|>\||[$<>]\(|&&|\|\||\|&|[\s\S]/,
  'y',
)
/** One step inside double quotes, where single quotes and comments are literal. */
const QUOTED_TOKEN = new RegExp(/\\[\s\S]|`(?:\\[\s\S]|[^`\\])*`|\$\(|[\s\S]/, 'y')
const HEREDOC = new RegExp(/<<(-?)[ \t]*\\?(['"]?)([\w-]+)\2/, 'y')
const SEPARATOR = /^(?:&&|\|\||\|&|[;&|\n])$/

/**
 * Split `command` into `[segment, following separator, group parentheses]`. Comments and heredoc
 * bodies are dropped and a substitution becomes `_`: none of them hold separators
 * of the outer command, and their openers do not count inside quotes or comments.
 */
function splitCommands(command: string): Array<[string, string, string]> {
  const split: Array<[string, string, string]> = []
  const open: string[] = [] // the closers still expected: `"` or `)`
  const heredocs: RegExp[] = [] // closing lines of the bodies that start at the next newline
  let segment = ''
  let parens = '' // unquoted `(` and `)` outside substitutions
  let wordStart = true
  let at = 0
  const read = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at
    const match = pattern.exec(command)
    if (match) at = pattern.lastIndex
    return match
  }

  while (at < command.length) {
    const quoted = open[open.length - 1] === '"'
    const hidden = open.indexOf(')') !== -1 // inside a substitution
    if (!quoted && wordStart && command[at] === '#') {
      const newline = command.indexOf('\n', at)
      at = newline === -1 ? command.length : newline
      continue
    }
    const heredoc = quoted ? null : read(HEREDOC)
    if (heredoc) {
      heredocs.push(new RegExp(`^${heredoc[1] ? '\\t*' : ''}${heredoc[3]}$`, 'gm'))
      if (!hidden) segment += heredoc[0]
      wordStart = false
      continue
    }
    const token = read(quoted ? QUOTED_TOKEN : TOKEN)![0]
    if (token !== '\\\n') wordStart = !quoted && token[0] !== '\\' && /[\s;&|()<>]$/.test(token)
    if (token === '\n' && !quoted) {
      let end = at
      for (const closing of heredocs.splice(0)) {
        closing.lastIndex = end
        if (!closing.exec(command)) break // unterminated: scan it as code
        end = closing.lastIndex + 1
      }
      // Leave the newline after the last closing line to separate the next command.
      if (end > at) at = end - 1
    }
    if (open.length === 0 && (token === '(' || token === ')')) parens += token
    if (open.length === 0 && SEPARATOR.test(token)) {
      split.push([segment, token, parens])
      segment = parens = ''
      continue
    }
    // A plain `(` needs tracking only inside a substitution, to find the matching `)`.
    const opens = token[0] !== '\\' && token.endsWith('(') && (token.length > 1 || (!quoted && hidden))
    if (!hidden) segment += opens || token[0] === '`' ? '_' : token
    if (opens) open.push(')')
    else if (token === '"') {
      if (quoted) open.pop()
      else open.push('"')
    } else if (token === ')' && !quoted) open.pop()
  }
  split.push([segment, '', parens])
  return split
}

/** A fallback or final command that keeps a failure: `false`, `exit`, `exit 1`, `exit $?`. */
const KEEPS_FAILURE = /^(?:false|(?:exit|return)(?:\s+(?:[1-9]\d*|\$\?))?)$/

type CheckKind = 'verify' | 'trivial' | 'masked'

function substantive(part: string): boolean {
  const [executable, verb] = shellTokens(part)
  const name = executable?.replace(/^\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?s?bin\//, '')
  return !!name && !TRIVIAL.has(name) && !(name === 'git' && verb === 'status')
}

/**
 * Whether the exit code of `command` can vouch for its checks: 'masked' when a
 * later command can replace the status of an earlier failed one.
 */
function checkKind(command: string): CheckKind {
  let checked = false // any substantive command so far
  let checkedInSubshell = false // one of them inside `(...)`
  let piped = false // one in the current pipeline
  let chained = false // the current list has `&&`, where `set -e` may not stop
  let errexit = false
  let pipefail = false
  let separator = ''
  const outer: Array<[boolean, boolean]> = [] // options to restore when a `(...)` subshell closes

  /** Consumes the segment after `separator`: true when it hides an earlier failure. */
  const masks = (segment: string, operator: string): boolean => {
    const scan = scanShell(segment)
    const parts = scan?.commands.slice(0, scan.commands.length - scan.nested.length) ?? []
    const first = parts[0]
    if (!first) return false
    if (separator === '|' || separator === '|&') {
      if (piped && !pipefail) return true
    } else {
      piped = false
      if (separator === '&&') chained = true
      else if (separator === '&') {
        if (checked) return true
      } else if (separator) {
        const stops = separator !== '||' && errexit && !chained && !checkedInSubshell
        if (checked && !stops) {
          // The shell takes an exit status mod 256, so `exit 256` succeeds.
          if (!KEEPS_FAILURE.test(first) || Number(shellTokens(first)[1]) % 256 === 0) return true
          piped = true // piping this fallback would drop the failure it keeps
        }
        if (separator !== '||') chained = false
      }
    }
    const [name, ...args] = shellTokens(first)
    // Each part of a pipeline is a subshell, so its `set` does not outlive it.
    const inPipeline = [separator, operator].some((op) => op === '|' || op === '|&')
    for (let i = 0; name === 'set' && !inPipeline && i < args.length; i++) {
      const option = args[i]!
      // The first operand, `-` or `--` ends the options: the rest are positional parameters.
      if (option === '--' || !/^[-+]./.test(option)) break
      const enabled = option.startsWith('-')
      if (/^.[a-zA-Z]*e/.test(option)) errexit = enabled
      if (!/^.[a-zA-Z]*o/.test(option)) continue
      const value = args[++i]
      if (value === 'errexit') errexit = enabled
      if (value === 'pipefail') pipefail = enabled
    }
    if (parts.some(substantive)) {
      checked = piped = true
      checkedInSubshell ||= outer.length > 0
    }
    return false
  }

  for (const [segment, operator, parens] of splitCommands(command)) {
    // A `case` pattern's unpaired `)` ends a subshell early; track `case` if that shows up.
    for (const paren of parens) if (paren === '(') outer.push([errexit, pipefail])
    // A newline straight after another separator only continues the line.
    const blank = segment.trim() === ''
    if (masks(segment, operator)) return 'masked'
    for (const paren of parens) if (paren === ')') [errexit, pipefail] = outer.pop() ?? [errexit, pipefail]
    if (operator && (operator !== '\n' || !blank)) separator = operator
  }
  // A trailing `&` reports the launch, not the check.
  if (separator === '&' && checked) return 'masked'
  return checked ? 'verify' : 'trivial'
}

/**
 * A 'verify' command may count as a check when it finishes. A 'mutate' one is an edit
 * whenever it finishes. A 'stale' check started before a later edit, so it says nothing.
 */
type PendingKind = CheckKind | 'mutate' | 'stale'

/**
 * Minimal runs without the completion gate. Unverified workspace changes earn
 * one reminder per run before it may finish.
 */
export class MinimalVerificationTracker {
  private sawMutation = false
  private needsVerification = false
  private lastVerificationFailed = false
  private nudged = false
  /** Commands still running in a `pty` session, by session name. */
  private readonly pendingPty = new Map<string, PendingKind>()

  record(toolName: string, result: ToolResultPayload, input?: unknown): void {
    const effects = inferToolEffects({ name: toolName, input })
    const isPty = effects.has('pty:session')
    const isShell = toolName === 'bash' || isPty
    const { action, session = 'main' } = (input ?? {}) as { action?: string; session?: string }
    const data = result.data as ShellData | null | undefined
    const running = data?.state === 'running'
    // A successful file edit counts even without artifacts. Shell capabilities are
    // only an upper bound: test runners can require write access without editing.
    const fileEdit = effects.has('fs:write') && !effects.has('proc:exec') && !result.isError
    if (fileEdit || resultMutatesWorkspace(result)) {
      this.recordMutation(isShell && shellFailed(result))
      if (isPty) {
        if (running) this.pendingPty.set(session, 'mutate')
        else this.pendingPty.delete(session)
      }
      return
    }
    // A refused or blocked command returns an error with no data: it never ran.
    if (!isShell || !data) return
    let check: CheckKind = 'verify'
    if (isPty) {
      // Opening or closing a session checks nothing and drops its running command.
      // A dropped mutation may have changed files until now, as if it had just finished.
      if (action !== 'write' && action !== 'read') {
        const dropped = this.pendingPty.get(session)
        this.pendingPty.delete(session)
        if (dropped === 'mutate') this.recordMutation(false)
        return
      }
      // A write while a command is pending is input to that command, not a new one.
      let kind = this.pendingPty.get(session)
      if (!kind && action === 'write') {
        const command = submittedPtyCommand(input)
        if (command) kind = checkKind(command)
      }
      // With no command, the exit code only repeats that of an older one.
      if (!kind) return
      if (running) {
        this.pendingPty.set(session, kind)
        return
      }
      this.pendingPty.delete(session)
      if (kind === 'mutate') this.recordMutation(shellFailed(result))
      if (kind === 'mutate' || kind === 'stale') return
      check = kind
    } else {
      const command = (input as { command?: unknown } | undefined)?.command
      // Preserve exit-code tracking for callers that don't provide command text.
      if (typeof command === 'string') check = checkKind(command)
    }
    if (check === 'trivial') return
    if (shellFailed(result)) {
      if (!this.sawMutation) return
      this.needsVerification = true
      this.lastVerificationFailed = true
    } else if (check === 'verify' && typeof data.exitCode === 'number') {
      // Without an exit code nothing has passed yet, as for a background `bash` launch.
      // Nor is a pass final while a running command may still change files.
      if (!this.hasPendingMutation()) this.needsVerification = false
      this.lastVerificationFailed = false
    }
  }

  private hasPendingMutation(): boolean {
    return Array.from(this.pendingPty.values()).includes('mutate')
  }

  private recordMutation(failed: boolean): void {
    this.sawMutation = true
    this.needsVerification = true
    this.lastVerificationFailed = failed
    // A check already running started before this edit, so it cannot vouch for it.
    for (const [session, kind] of Array.from(this.pendingPty)) {
      if (kind !== 'mutate') this.pendingPty.set(session, 'stale')
    }
  }

  /** The reminder to send instead of finishing, or null when the run may finish. */
  consumeNudge(input: NudgeInput): string | null {
    if (
      input.executionProfile !== 'minimal' ||
      input.hasCompletionPolicy ||
      !this.sawMutation ||
      !this.needsVerification ||
      this.nudged ||
      input.stopReason !== 'end_turn' ||
      input.toolCallCount !== 0 ||
      // The reminder needs two more steps, one to check and one to answer:
      // with fewer it would turn a finished run into step exhaustion.
      input.remainingSteps <= 2
    ) {
      return null
    }
    this.nudged = true
    return this.lastVerificationFailed ? FAILED_VERIFICATION_NUDGE : UNVERIFIED_EDIT_NUDGE
  }
}
