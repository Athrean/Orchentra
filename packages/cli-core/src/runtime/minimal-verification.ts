import { inferToolEffects } from '../permissions/effects'
import type { ToolResultPayload } from './events'
import type { ExecutionProfile } from './execution-profile'
import { resultMutatesWorkspace } from './run-state'

const FAILED_VERIFICATION_NUDGE =
  'You edited files and your last verification command failed. Fix the failure and run a clean verification command checking required output paths/formats, edge cases, and live service/port behavior before finishing.'

const UNVERIFIED_EDIT_NUDGE =
  'You edited files without running a passing verification command afterward. Run a non-mutating verification command checking every prompt requirement, output path/format, boundary/edge case, and live service/port behavior before finishing.'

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
 * Whether a `pty` write submits a command. The shell keeps the previous `$?` for a
 * blank or comment line, and text without a newline has not been submitted yet.
 */
function hasExecutablePtyCommand(input: unknown): boolean {
  const { input: text, enter } = (input ?? {}) as { input?: unknown; enter?: unknown }
  const lines = typeof text === 'string' ? text.split(/[\r\n]+/) : []
  if (enter === false) lines.pop()
  return lines.some((line) => line.trim() !== '' && !line.trim().startsWith('#'))
}

/**
 * A 'verify' command may count as a check when it finishes. A 'mutate' one is an edit
 * whenever it finishes. A 'stale' check started before a later edit, so it says nothing.
 */
type PendingKind = 'verify' | 'mutate' | 'stale'

/**
 * Minimal runs without the completion gate, so workspace changes that no passing
 * shell command followed earn one reminder per run before it may finish.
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
      const kind =
        this.pendingPty.get(session) ?? (action === 'write' && hasExecutablePtyCommand(input) ? 'verify' : undefined)
      // With no command, the exit code only repeats that of an older one.
      if (!kind) return
      if (running) {
        this.pendingPty.set(session, kind)
        return
      }
      this.pendingPty.delete(session)
      if (kind === 'mutate') this.recordMutation(shellFailed(result))
      if (kind !== 'verify') return
    }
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
      if (kind === 'verify') this.pendingPty.set(session, 'stale')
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
