import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  commandShell,
  prepareSandboxDirs,
  sanitizeChildEnv,
  typeShellInput,
  type PermissionMode,
  type ToolContext,
} from '@orchentra/cli-core'
import { resolveBashSpawn } from './bash-tool'

/** Unread output kept per session; older output is dropped and counted. */
export const MAX_UNREAD_CHARS = 32_000
const MAX_SESSIONS = 8
const IDLE_MS = 30 * 60_000
const HARD_MS = 6 * 60 * 60_000
/** Quiet time before a prompt, or a partial line that looks like one, is trusted. */
const PROMPT_QUIET_MS = 75
const PARTIAL_LINE_QUIET_MS = 500

// termios local flags; ICANON differs between Linux and BSD/macOS.
const ECHO = 0x8
const ICANON = process.platform === 'linux' ? 0x2 : 0x100
const ISIG = process.platform === 'linux' ? 0x1 : 0x80
const NOFLSH = process.platform === 'linux' ? 0x80 : 0x80000000
/** Longest line the kernel accepts in canonical mode; the excess would be lost. */
const MAX_LINE_BYTES = process.platform === 'linux' ? 4095 : 1023
/** Not looked up on PATH: it runs unsandboxed. */
const MKFIFO = ['/usr/bin/mkfifo', '/bin/mkfifo'].find((path) => existsSync(path)) ?? '/usr/bin/mkfifo'

// The prompt is an invisible OSC 133 marker carrying exit code and cwd, so state
// comes from the shell itself. PS0 (bash 4.4+) marks the start of each command.
// Older bash (macOS ships 3.2) gets the same marker from a DEBUG trap that fires
// once per prompt. It carries the prompt number because a background subshell can
// print it after the next prompt, and uses its own fd so redirections stay clean.
// Known limit: plain sh has neither, so there a silent command on a later line of one
// multi-line write can be reported idle; only used when bash is not installed.
const START_TRAP = 'trap - DEBUG; printf \\"\\\\033]133;C;$__pty_n\\\\007\\" >&199'
const SHELL_ENV: Record<string, string> = {
  PS1: '\x1b]133;$?;$PWD;${__pty_n-}\x07',
  PS0: '\x1b]133;C\x07',
  PS2: '',
  // Job control off: every child shares the shell's process group, so one kill
  // reaches them all and Ctrl-C works where the sandbox denies tcsetpgrp.
  // History expansion off too, or a literal `!` in input gets rewritten.
  PROMPT_COMMAND:
    'set +mH; if [[ $BASH_VERSION < 4.4 ]]; then set -T; exec 199>&2; __pty_n=$((__pty_n+1)); ' +
    `trap "${START_TRAP}" DEBUG; else unset PROMPT_COMMAND; fi`,
  BASH_SILENCE_DEPRECATION_WARNING: '1',
  TERM: 'dumb',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
}
// eslint-disable-next-line no-control-regex -- matches the marker emitted by PS1/PS0
const MARKER = /\x1b\]133;(?:C;?(\d*)|(\d+);([^\x07]*);(\d*))\x07/g
// Characters a line-mode terminal acts on instead of delivering (^C, ^D, ^U, DEL...).
// eslint-disable-next-line no-control-regex -- these are the control characters themselves
const EDITING_CHARS = /[\x03\x04\x0f\x11-\x17\x19\x1a\x1c\x7f]/

export type PtyState = 'running' | 'idle' | 'exited'

export class PtySession {
  readonly mode: PermissionMode | undefined
  readonly pid: number
  state: PtyState = 'running'
  /** When the shell last became idle. */
  idleSince = 0
  exitCode?: number
  cwd: string
  closedReason?: string
  /** Input typed since the last newline, for the terminal's line-length limit. */
  private pendingLine = ''
  /** The same input write by write, so checks see the whole line. Survives a
   *  backslash-newline. May hold text already consumed, never less than the
   *  shell can still receive. */
  pendingInput: readonly string[] = []

  private readonly proc: Bun.Subprocess
  private readonly terminal: Bun.Terminal
  private readonly decoder = new TextDecoder()
  private readonly hardTimer: ReturnType<typeof setTimeout>
  private readonly idleTimer: ReturnType<typeof setTimeout>
  private unread = ''
  private dropped = 0
  /** Raw output since the last marker or write. */
  private tail = ''
  private lastDataAt = Date.now()
  private promptNumber = ''
  /** Ctrl-C flushed the terminal queue; the next prompt proves the shell let go too. */
  private flushed = false

  constructor(ctx: ToolContext, limits: { idleMs?: number; hardMs?: number } = {}) {
    this.mode = ctx.permissionMode
    this.cwd = ctx.cwd
    // A non-interactive shell discards an inherited PS1, so set these after it, through env(1).
    const vars = Object.entries(SHELL_ENV).map(([k, v]) => `${k}='${v}'`)
    // The wrapper shell must run no startup file before the gate; only the session gets these.
    const childEnv = sanitizeChildEnv(process.env)
    for (const name of ['BASH_ENV', 'ENV']) {
      const value = childEnv[name]
      if (value === undefined) continue
      delete childEnv[name]
      vars.push(`${name}='${value.replace(/'/g, "'\\''")}'`)
    }
    const shell = commandShell() === 'bash' ? 'bash --noprofile --norc --noediting -i' : 'sh -i +m'
    // `read` holds the shell back until ECHO is off (see below). It reads fd 3, not the
    // terminal, so a startup script that reads stdin cannot take the release byte.
    const command = `read -r _ <&3; exec 3<&-; exec env ${vars.join(' ')} ${shell}`
    const spawn = resolveBashSpawn({ command }, ctx)
    // Nor may it be a login shell, as the sandbox wrappers ask for.
    const args = spawn.args.map((arg, i) => (arg === '-lc' && spawn.args[i + 1] === command ? '-c' : arg))
    if (spawn.sandboxStatus?.enabled) {
      try {
        prepareSandboxDirs(ctx.cwd)
      } catch {
        // best-effort, as in the bash tool
      }
    }
    const gate = openGate()
    try {
      try {
        this.proc = Bun.spawn([spawn.program, ...args], {
          cwd: ctx.cwd,
          env: { ...childEnv, ...Object.fromEntries(spawn.env ?? []) },
          terminal: { cols: 120, rows: 40, data: (_terminal, data) => this.onData(data) },
          stdio: ['inherit', 'inherit', 'inherit', gate.read],
        })
      } finally {
        closeSync(gate.read)
      }
      this.pid = this.proc.pid
      this.terminal = this.proc.terminal!
      try {
        // Changing the flags discards pending output, so do it before the shell can print
        // its prompt, and before a caller can type. The newline then releases `read`.
        this.echoOff()
        writeSync(gate.write, '\n')
      } catch (error) {
        this.terminal.close()
        this.killGroup('SIGKILL')
        kill(this.pid, 'SIGKILL')
        throw error
      }
    } finally {
      closeSync(gate.write)
    }
    // A forgotten session must not keep the CLI process alive.
    this.proc.unref()
    this.terminal.unref()
    this.hardTimer = setTimeout(() => void this.close('hard timeout'), limits.hardMs ?? HARD_MS)
    this.idleTimer = setTimeout(() => void this.close('idle timeout'), limits.idleMs ?? IDLE_MS)
    this.hardTimer.unref()
    this.idleTimer.unref()
    void this.proc.exited.then((code) => {
      this.state = 'exited'
      this.exitCode = code
      clearTimeout(this.hardTimer)
      clearTimeout(this.idleTimer)
      this.killGroup('SIGKILL') // background jobs outlive a shell that ran `exit`
    })
  }

  /** Reason the input cannot be delivered intact, or null. */
  rejectInput(input: string): string | null {
    if (!(this.terminal.localFlags & ICANON)) return null
    if (EDITING_CHARS.test(input)) return 'input has a terminal control character; use action=signal, or write a file'
    const tooLong = (this.pendingLine + input).split(/[\r\n]/).some((line) => Buffer.byteLength(line) > MAX_LINE_BYTES)
    return tooLong ? `input line too long for a terminal (max ${MAX_LINE_BYTES} bytes); write it to a file` : null
  }

  write(input: string): void {
    this.touch()
    this.flushed = false
    this.quietPrompt()
    this.pendingLine = (this.pendingLine + input).split(/[\r\n]/).pop() ?? ''
    this.pendingInput = typeShellInput(this.pendingInput, input).pending
    this.expectOutput()
    this.terminal.write(input)
  }

  signal(name: 'SIGINT' | 'SIGQUIT' | 'SIGTERM' | 'EOF'): void {
    this.touch()
    this.quietPrompt()
    this.expectOutput()
    // Pending input stays: SIGTERM leaves the queue alone, EOF hands a partial line to
    // the reader without ending it, and bash ignores SIGQUIT.
    const flags = this.terminal.localFlags
    this.flushed = name === 'SIGINT' && (flags & ISIG) !== 0 && (flags & NOFLSH) === 0
    // An interactive shell ignores SIGTERM, so only its children die.
    if (name === 'SIGTERM') this.killGroup('SIGTERM')
    else this.terminal.write({ SIGINT: '\x03', SIGQUIT: '\x1c', EOF: '\x04' }[name])
  }

  /**
   * Wait until the shell is idle, exits, appears to want input, or time runs out.
   * With `promptOnly`, output that merely looks like a request for input does not count.
   */
  async settle(waitMs: number, abort?: AbortSignal, promptOnly = false): Promise<void> {
    const deadline = Date.now() + waitMs
    while (!abort?.aborted) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return
      const quiet = Date.now() - this.lastDataAt
      if (this.state !== 'running' && quiet >= PROMPT_QUIET_MS) return
      const partialLine = !promptOnly && quiet >= PARTIAL_LINE_QUIET_MS
      if (partialLine && /[^\r\n]$/.test(Bun.stripANSI(this.tail))) return
      await Bun.sleep(Math.min(20, remaining))
    }
  }

  /** Return and consume unread output, cleaned of terminal control sequences. */
  take(): string {
    this.touch()
    const text = Bun.stripANSI(this.unread)
      .replace(/\r+\n/g, '\n')
      .split('\n')
      .map((line) => line.slice(line.lastIndexOf('\r', line.length - 2) + 1)) // progress bars: keep the last redraw
      .join('\n')
    const note = this.dropped > 0 ? `[... ${this.dropped} earlier chars dropped]\n` : ''
    this.unread = ''
    this.dropped = 0
    return note + text
  }

  /**
   * Kill the shell and its descendants, including ones that left its process group.
   * Not reached: a process whose parent had already exited (a double-forked daemon),
   * or one that left the group before the shell itself ran `exit`. Both belong to
   * init by then, with nothing tying them to this session.
   */
  async close(reason = 'closed'): Promise<void> {
    this.closedReason ??= reason
    if (this.state !== 'exited') {
      // Listed before the first signal: orphans are reparented and lost afterwards.
      const known = this.killTree('SIGHUP')
      await Promise.race([this.proc.exited, Bun.sleep(500)])
      this.killTree('SIGKILL', known)
      await this.proc.exited
    }
    if (!this.terminal.closed) this.terminal.close()
  }

  /** Signal the group plus every descendant of the shell and of `known`. */
  killTree(signal: NodeJS.Signals, known: number[] = []): number[] {
    const found = descendants([this.pid, ...known])
    this.killGroup(signal)
    for (const pid of found) kill(pid, signal)
    return found
  }

  private killGroup(signal: NodeJS.Signals): void {
    kill(-this.pid, signal) // the PTY child leads its own session and group
  }

  /** Programs using readline can leave ECHO on. Clear it while the shell is quiet. */
  private quietPrompt(): void {
    if (this.state === 'idle') this.echoOff()
  }

  private echoOff(): void {
    if (this.terminal.localFlags & ECHO) this.terminal.localFlags &= ~ECHO
  }

  private touch(): void {
    this.idleTimer.refresh()
  }

  private expectOutput(): void {
    this.state = 'running'
    this.tail = ''
    this.lastDataAt = Date.now()
  }

  private onData(data: Uint8Array): void {
    const chunk = this.decoder.decode(data, { stream: true })
    this.lastDataAt = Date.now()
    this.idleTimer.refresh()
    const all = this.unread + chunk
    this.unread = all.slice(-MAX_UNREAD_CHARS)
    this.dropped += all.length - this.unread.length

    const scan = this.tail + chunk
    let end = 0
    for (const marker of Array.from(scan.matchAll(MARKER))) {
      end = marker.index + marker[0].length
      if (this.state === 'exited') continue
      const [, startedAt, exitCode, cwd, promptNumber] = marker
      if (exitCode === undefined) {
        if (!startedAt || startedAt === this.promptNumber) this.state = 'running'
        continue
      }
      if (this.state !== 'idle') this.idleSince = Date.now()
      this.state = 'idle'
      this.exitCode = Number(exitCode)
      this.cwd = cwd ?? this.cwd
      this.promptNumber = promptNumber ?? ''
      if (this.flushed) {
        this.pendingLine = ''
        this.pendingInput = []
      }
      this.flushed = false
    }
    this.tail = scan.slice(end).slice(-8192)
  }
}

/**
 * An unlinked FIFO for the child's fd 3. The child gets only the read end, so it sees
 * EOF if the parent gives up. Not Bun's 'pipe' stdio: which side closes that
 * descriptor differs between Bun versions.
 */
function openGate(): { read: number; write: number } {
  const dir = mkdtempSync(join(tmpdir(), 'pty-gate-'))
  const opened: number[] = []
  const open = (path: string, flags: string): number => {
    const fd = openSync(path, flags)
    opened.push(fd)
    return fd
  }
  try {
    const path = join(dir, 'fifo')
    const made = Bun.spawnSync([MKFIFO, '-m', '600', path])
    if (!made.success) throw new Error(`mkfifo failed: ${made.stderr.toString().trim()}`)
    const anchor = open(path, 'r+') // read-write never blocks, and lets each end open alone
    const gate = { read: open(path, 'r'), write: open(path, 'w') }
    closeSync(anchor)
    return gate
  } catch (error) {
    opened.forEach((fd) => closeSync(fd))
    throw error
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // a leftover temp directory is not worth losing the session or the descriptors
    }
  }
}

function kill(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal)
  } catch {
    // already gone
  }
}

/** `[pid, parent]` of every process; empty if the table cannot be read. */
function processTable(): number[][] {
  try {
    if (process.platform !== 'linux') {
      const ps = Bun.spawnSync(['ps', '-axo', 'pid=,ppid='])
      return ps.stdout
        .toString()
        .split('\n')
        .map((line) => line.trim().split(/\s+/).map(Number))
    }
    // Slim images have no ps.
    return readdirSync('/proc')
      .filter((name) => /^\d+$/.test(name))
      .map((pid) => {
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, 'utf8') // pid (name) state parent ...
          return [Number(pid), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])]
        } catch {
          return [] // exited meanwhile
        }
      })
  } catch {
    return []
  }
}

/** Every descendant of `roots`, plus the roots themselves except the first. */
function descendants(roots: number[]): number[] {
  const table = processTable()
  const tree = new Set(roots)
  // forEach also visits members added while it runs.
  tree.forEach((parent) => {
    for (const [pid, ppid] of table) if (pid && ppid === parent) tree.add(pid)
  })
  return Array.from(tree).slice(1)
}

const sessions = new Map<string, PtySession>()
let exitHookInstalled = false

const keyOf = (ctx: ToolContext, name: string): string => `${ctx.sessionId}\0${name}`

export function getPtySession(ctx: ToolContext, name: string): PtySession | undefined {
  return sessions.get(keyOf(ctx, name))
}

/**
 * Start a named session. Throws if it is already live or too many are. Other sessions that
 * ended stay registered, so a later call can tell them from ones that never existed.
 */
export function startPtySession(ctx: ToolContext, name: string): PtySession {
  const ended = Array.from(sessions.values()).filter((session) => session.state === 'exited')
  // Nothing else would release the terminal of a shell that ended by itself.
  for (const session of ended) void session.close('shell exited')
  const previous = getPtySession(ctx, name)
  if (previous && previous.state !== 'exited') throw new Error(`session '${name}' is already running`)
  if (sessions.size - ended.length >= MAX_SESSIONS) {
    throw new Error(`too many sessions (max ${MAX_SESSIONS}); close one first`)
  }
  sessions.delete(keyOf(ctx, name))
  if (!exitHookInstalled) {
    exitHookInstalled = true
    process.once('exit', () => {
      for (const session of Array.from(sessions.values())) if (session.state !== 'exited') session.killTree('SIGKILL')
    })
  }
  const session = new PtySession(ctx)
  sessions.set(keyOf(ctx, name), session)
  return session
}

export async function closePtySession(ctx: ToolContext, name: string): Promise<void> {
  const session = getPtySession(ctx, name)
  sessions.delete(keyOf(ctx, name))
  await session?.close()
}

/** Close every session. For host teardown and tests. */
export async function closeAllPtySessions(): Promise<void> {
  const open = Array.from(sessions.values())
  sessions.clear()
  await Promise.all(open.map((session) => session.close()))
}
