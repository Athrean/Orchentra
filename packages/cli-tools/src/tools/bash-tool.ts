import {
  commandShell,
  defaultSandboxConfig,
  prepareSandboxDirs,
  signalProcessGroup,
  wrapBashCommand,
  type ManagedProcess,
  type PermissionMode,
  type ProcessSupervisor,
  type SandboxStatus,
  type ToolDefinition,
  type ToolResult,
  type ToolContext,
} from '@orchentra/cli-core'
import { commandMutatesWorkspace, validateCommand } from '../bash-validation'

/**
 * How long a `run_in_background` call waits for a dev server to report ready
 * (URL scraped + probe passes) before returning the handle anyway. Long enough
 * for a dev server to bind and print its URL; short enough that a non-server
 * background job doesn't stall the prompt.
 */
const BACKGROUND_READY_TIMEOUT_MS = 10_000

/** After a timeout: how long to wait for SIGTERM, then for SIGKILL, to take effect. */
const KILL_GRACE_MS = 2_000

/** Exit code reported for a timed-out command, as `timeout(1)` and the eval grader do. */
const TIMEOUT_EXIT_CODE = 124

/** Exit code reported for a cancelled command, as a shell does after Ctrl-C. */
const CANCELLED_EXIT_CODE = 130

const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

interface BashInput {
  command: string
  timeout?: number
  description?: string
  run_in_background?: boolean
}

interface BashSpawnContext {
  cwd: string
  permissionMode?: PermissionMode
}

interface ResolvedBashSpawn {
  program: string
  args: string[]
  env?: Array<readonly [string, string]>
  sandboxStatus?: SandboxStatus
}

export function formatSandboxStatusLine(status: SandboxStatus): string {
  if (!status.enabled && !status.filesystem_active) return ''
  const parts: string[] = ['sandbox', `mode=${status.filesystem_mode}`]
  parts.push(status.filesystem_active ? 'filesystem=active' : 'filesystem=inactive')
  if (status.requested.network_isolation) {
    parts.push(status.network_active ? 'network=isolated' : 'network=requested-not-active')
  }
  if (status.in_container) parts.push(`container=${status.container_markers[0] ?? 'detected'}`)
  if (status.fallback_reason) parts.push(`fallback=${status.fallback_reason}`)
  return `[${parts.join(' ')}]`
}

export function resolveBashSpawn(input: BashInput, ctx: BashSpawnContext): ResolvedBashSpawn {
  // Disabling the sandbox is a human decision (env var or permission mode) —
  // never a model-visible input flag (audit-flagged hole).
  if (process.env.ORCHENTRA_SANDBOX_DISABLED === '1' || ctx.permissionMode === 'danger-full-access') {
    return { program: commandShell(), args: ['-c', input.command] }
  }
  const wrap = wrapBashCommand(input.command, ctx.cwd, {
    config: defaultSandboxConfig(),
    overrides: {},
  })
  if (!wrap || wrap.command === null) {
    return { program: commandShell(), args: ['-c', input.command], sandboxStatus: wrap?.status }
  }
  return {
    program: wrap.command.program,
    args: wrap.command.args,
    env: wrap.command.env,
    sandboxStatus: wrap.status,
  }
}

export const bashTool: ToolDefinition = {
  name: 'bash',
  description: 'Execute a shell command in the current workspace.',
  level: 'admin',
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      timeout: { type: 'integer', minimum: 1 },
      description: { type: 'string' },
      run_in_background: { type: 'boolean' },
    },
    required: ['command'],
    additionalProperties: false,
  },
  async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const input = args as BashInput
    if (!input?.command) {
      return { content: 'error: command is required', isError: true }
    }

    const validation = validateCommand(input.command, ctx.permissionMode ?? 'workspace-write', ctx.cwd)
    if (validation.kind === 'block') {
      return { content: `blocked: ${validation.reason}`, isError: true }
    }

    if (ctx.signal?.aborted) return cancelledBeforeResult()

    // Background commands (dev servers) go through the run-scoped supervisor so
    // the call returns a handle + readiness/URL instead of blocking on exit.
    // Without a supervisor in context we fall back to running foreground.
    const supervisor = ctx.sharedState?.processSupervisor
    if (input.run_in_background && supervisor) {
      return startBackground(input, ctx, supervisor)
    }

    const timeoutMs = input.timeout ? input.timeout * 1000 : 120_000
    const mutatesWorkspace = commandMutatesWorkspace(input.command)
    const spawn = resolveBashSpawn(input, ctx)

    if (spawn.sandboxStatus?.enabled) {
      try {
        prepareSandboxDirs(ctx.cwd)
      } catch {
        // best-effort; sandbox-exec will surface the real failure
      }
    }

    try {
      const env: Record<string, string> = { ...(process.env as Record<string, string>) }
      for (const [k, v] of spawn.env ?? []) env[k] = v

      const start = (): GroupProcess =>
        Bun.spawn([spawn.program, ...spawn.args], {
          cwd: ctx.cwd,
          stdout: 'pipe',
          stderr: 'pipe',
          env,
          // Own process group, so a timeout or cancellation can kill the whole tree.
          detached: true,
        })
      const { exitCode, stdout, stderr, end } = await runGroup(start, timeoutMs, ctx.signal)

      const notice = {
        finished: '',
        'timed-out': `\n[timed out after ${timeoutMs / 1000}s; process group killed]`,
        cancelled: '\n[cancelled; process group killed]',
      }[end]
      const output = stdout + (stderr ? `\n${stderr}` : '') + notice
      const statusLine = spawn.sandboxStatus ? formatSandboxStatusLine(spawn.sandboxStatus) : ''
      const body = exitCode === 0 ? output : `exit code ${exitCode}\n${output}`
      return {
        content: statusLine.length > 0 ? `${body}\n${statusLine}` : body,
        isError: exitCode !== 0,
        data: {
          exitCode,
          sandboxed: spawn.sandboxStatus?.enabled ?? false,
          ...(end === 'cancelled' ? { code: 'cancelled' } : {}),
        },
        ...(mutatesWorkspace ? { mutatesWorkspace: true } : {}),
        evidence: [
          {
            kind: 'exit-status',
            summary: `exit code ${exitCode}`,
            detail: { exitCode, command: input.command, sandboxed: spawn.sandboxStatus?.enabled ?? false },
          },
        ],
      }
    } catch (e) {
      return { content: `execution error: ${(e as Error).message}`, isError: true }
    }
  },
}

type GroupProcess = Bun.Subprocess<'ignore', 'pipe', 'pipe'>
type GroupEnd = 'finished' | 'timed-out' | 'cancelled'

/**
 * Start a process group and collect its output and exit code, killing it at the
 * deadline or when `abort` fires. The deadline covers the pipes as well as the
 * shell: `server & echo ok` exits at once but its child keeps the pipes open.
 */
async function runGroup(
  start: () => GroupProcess,
  timeoutMs: number,
  abort?: AbortSignal,
): Promise<{ exitCode: number; stdout: string; stderr: string; end: GroupEnd }> {
  let proc: GroupProcess | undefined
  const kill = (): void => {
    if (proc) signalProcessGroup(proc, 'SIGKILL')
  }
  // A detached child no longer gets the terminal's Ctrl-C, so pass it on, then
  // re-raise: `once` has removed this handler, so the default action applies.
  const onSignal = (signal: NodeJS.Signals): void => {
    kill()
    process.kill(process.pid, signal)
  }
  const cancelled = Promise.withResolvers<GroupEnd>()
  const onAbort = (): void => {
    kill()
    cancelled.resolve('cancelled')
  }

  try {
    // Listen before spawning: a Ctrl-C in between would end this process and
    // leave the command running.
    for (const signal of FORWARDED_SIGNALS) process.once(signal, onSignal)
    abort?.addEventListener('abort', onAbort, { once: true })
    proc = start()
    if (abort?.aborted) onAbort()

    const stdout = collectText(proc.stdout)
    const stderr = collectText(proc.stderr)
    const finished = Promise.all([proc.exited, stdout.text, stderr.text])
    const endWithin = async (ms: number, ...others: Promise<GroupEnd>[]): Promise<GroupEnd> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<GroupEnd>((resolve) => {
        timer = setTimeout(() => resolve('timed-out'), ms)
      })
      try {
        return await Promise.race([...others, finished.then(() => 'finished' as const), deadline])
      } finally {
        clearTimeout(timer)
      }
    }

    const end = await endWithin(timeoutMs, cancelled.promise)
    if (end !== 'finished') {
      if (end === 'timed-out') {
        signalProcessGroup(proc, 'SIGTERM')
        await endWithin(KILL_GRACE_MS, cancelled.promise)
        kill()
      }
      if ((await endWithin(KILL_GRACE_MS)) !== 'finished') {
        // A child that moved to its own group still holds the pipes: stop reading.
        await Promise.all([stdout.cancel(), stderr.cancel()])
      }
    }
    const [exitCode, out, err] = await finished
    const reported = { finished: exitCode, 'timed-out': TIMEOUT_EXIT_CODE, cancelled: CANCELLED_EXIT_CODE }[end]
    return { exitCode: reported, stdout: out, stderr: err, end }
  } finally {
    for (const signal of FORWARDED_SIGNALS) process.removeListener(signal, onSignal)
    abort?.removeEventListener('abort', onAbort)
  }
}

/** Like `new Response(stream).text()`, but `cancel` ends it with the text read so far. */
function collectText(stream: ReadableStream<Uint8Array>): { text: Promise<string>; cancel: () => Promise<void> } {
  const reader = stream.getReader()
  const read = async (): Promise<string> => {
    const decoder = new TextDecoder()
    const parts: string[] = []
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(decoder.decode(value, { stream: true }))
    }
    parts.push(decoder.decode())
    return parts.join('')
  }
  return { text: read(), cancel: () => reader.cancel() }
}

function cancelledBeforeResult(): ToolResult {
  return { content: 'Tool call cancelled', isError: true, data: { code: 'cancelled' } }
}

/** `waitUntilReady`, cut short as soon as `abort` fires. */
async function readyOrAborted(
  supervisor: ProcessSupervisor,
  id: string,
  abort?: AbortSignal,
): Promise<ManagedProcess | null> {
  const aborted = Promise.withResolvers<null>()
  const onAbort = (): void => aborted.resolve(null)
  abort?.addEventListener('abort', onAbort, { once: true })
  try {
    if (abort?.aborted) return null
    return await Promise.race([supervisor.waitUntilReady(id, BACKGROUND_READY_TIMEOUT_MS), aborted.promise])
  } finally {
    abort?.removeEventListener('abort', onAbort)
  }
}

async function startBackground(input: BashInput, ctx: ToolContext, supervisor: ProcessSupervisor): Promise<ToolResult> {
  const proc = supervisor.start({
    command: input.command,
    cwd: ctx.cwd,
    label: input.description ?? input.command,
    // Empty readiness spec: no known port, so discover the URL by scraping the
    // dev server's own startup log, then probe it.
    readiness: {},
  })
  const ready = await readyOrAborted(supervisor, proc.id, ctx.signal)
  if (!ready || ctx.signal?.aborted) {
    await supervisor.stop(proc.id, { force: true })
    return cancelledBeforeResult()
  }

  const summary =
    ready.status === 'ready'
      ? `background process ready${ready.url ? ` at ${ready.url}` : ''}`
      : ready.status === 'failed' || ready.status === 'exited'
        ? `background process ${ready.status}${ready.exitCode != null ? ` (exit ${ready.exitCode})` : ''}`
        : `background process started (status ${ready.status})`

  const handleParts = [`[background pid=${ready.pid ?? '?'} id=${proc.id} status=${ready.status}`]
  if (ready.url) handleParts.push(`url=${ready.url}`)
  handleParts.push('unsandboxed]')

  return {
    content: `${summary}\n${handleParts.join(' ')}`,
    isError: ready.status === 'failed',
    ...(commandMutatesWorkspace(input.command) ? { mutatesWorkspace: true } : {}),
    data: {
      backgroundProcessId: proc.id,
      pid: ready.pid,
      status: ready.status,
      url: ready.url,
      port: ready.port,
    },
    evidence: [
      {
        kind: 'process-status',
        summary,
        detail: {
          id: proc.id,
          command: input.command,
          status: ready.status,
          url: ready.url,
          port: ready.port,
          exitCode: ready.exitCode,
          sandboxed: false,
        },
      },
    ],
  }
}
