import { shellTokens } from '../permissions/classifier'
import { shellCommands } from '../permissions/shell-substitution'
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
const TRIVIAL = new Set([':', 'true', 'pwd', 'echo', 'printf', 'ls', 'cd', 'cat', 'head', 'tail', 'date', 'whoami'])

function checkKind(command: string): 'verify' | 'trivial' {
  const commands = shellCommands(command)
  const substantive = commands?.some((part) => {
    const [executable, verb] = shellTokens(part)
    const name = executable?.replace(/^\/(?:usr\/)?bin\//, '')
    return name && !TRIVIAL.has(name) && !(name === 'git' && verb === 'status')
  })
  return substantive ? 'verify' : 'trivial'
}

/**
 * A 'verify' command may count as a check when it finishes. A 'mutate' one is an edit
 * whenever it finishes. A 'stale' check started before a later edit, so it says nothing.
 */
type PendingKind = 'trivial' | 'verify' | 'mutate' | 'stale'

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
    let trivial = false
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
      trivial = kind === 'trivial'
    } else {
      const command = (input as { command?: unknown } | undefined)?.command
      // Preserve exit-code tracking for callers that don't provide command text.
      trivial = typeof command === 'string' && checkKind(command) === 'trivial'
    }
    if (trivial) return
    if (shellFailed(result)) {
      if (!this.sawMutation) return
      this.needsVerification = true
      this.lastVerificationFailed = true
    } else if (typeof data.exitCode === 'number') {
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
      if (kind === 'verify' || kind === 'trivial') this.pendingPty.set(session, 'stale')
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
