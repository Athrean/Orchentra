import {
  detectDestructive,
  typeShellInput,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from '@orchentra/cli-core'
import { commandMutatesWorkspace } from '../bash-validation'
import { closePtySession, getPtySession, startPtySession, type PtySession } from './pty-session'

const DEFAULT_WAIT_MS = 10_000
const MAX_WAIT_MS = 600_000

interface PtyInput {
  action: 'start' | 'write' | 'read' | 'signal' | 'close'
  session?: string
  input?: string
  enter?: boolean
  signal?: 'SIGINT' | 'SIGQUIT' | 'SIGTERM' | 'EOF'
  wait_ms?: number
}

const fail = (content: string): ToolResult => ({ content, isError: true })

export const ptyTool: ToolDefinition = {
  name: 'pty',
  description:
    'Persistent interactive shell. cwd, env vars, background jobs and running programs survive across calls. ' +
    'start opens a named session; write types input, then Enter unless enter=false; read returns new output; ' +
    'signal sends Ctrl-C (SIGINT) and similar; close kills the session and its jobs, but not daemons that detached themselves. ' +
    'write/read/signal return when the shell is idle, a program waits for input, or wait_ms passes. ' +
    'State "running" means still working or awaiting input. ' +
    'Input is not echoed. TERM is dumb; export TERM=xterm for full-screen programs.',
  level: 'admin',
  scheduling: { resourceClass: 'process' },
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['start', 'write', 'read', 'signal', 'close'] },
      session: { type: 'string', description: 'Session name. Default "main".' },
      input: { type: 'string', description: 'Text to type (write).' },
      enter: { type: 'boolean', description: 'Press Enter after input. Default true.' },
      signal: { type: 'string', enum: ['SIGINT', 'SIGQUIT', 'SIGTERM', 'EOF'] },
      wait_ms: { type: 'integer', minimum: 0, description: 'Longest wait for output. Default 10000.' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  pendingInput: (args, ctx) => getPtySession(ctx, (args as PtyInput | null)?.session ?? 'main')?.pendingInput ?? [],
  async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const input = args as PtyInput
    const name = input?.session ?? 'main'
    const waitMs = Math.min(input?.wait_ms ?? DEFAULT_WAIT_MS, MAX_WAIT_MS)

    if (input?.action === 'start') {
      // Input can arrive in fragments, so per-command read-only checks cannot hold here.
      if (ctx.permissionMode === 'read-only') return fail('blocked: pty is not available in read-only mode')
      try {
        return await report(startPtySession(ctx, name), name, waitMs, ctx)
      } catch (e) {
        return fail(`error: ${(e as Error).message}`)
      }
    }

    const session = getPtySession(ctx, name)
    if (!session) return fail(`error: no session '${name}'; use action=start`)

    switch (input.action) {
      case 'close':
        await closePtySession(ctx, name)
        return { content: `[pty ${name} closed]`, isError: false, data: { session: name, state: 'exited' } }
      case 'read':
        return report(session, name, waitMs, ctx)
      case 'write':
      case 'signal': {
        if (session.state === 'exited') {
          return fail(
            `error: session '${name}' has ended (${session.closedReason ?? 'shell exited'}); use action=start`,
          )
        }
        // The sandbox was fixed at start; a mode change must not inherit it. Signals count:
        // EOF is terminal input, and any of them can let queued input run.
        if (session.mode !== ctx.permissionMode) {
          return fail(`blocked: permission mode changed since session '${name}' started; close it and start again`)
        }
        if (input.action === 'signal') {
          if (!input.signal) return fail('error: signal is required')
          session.signal(input.signal)
          // Programs can save files when signaled. Background jobs get the signal too, so an
          // idle prompt is no exception, and EOF can complete a file being typed.
          return { ...(await report(session, name, waitMs, ctx)), mutatesWorkspace: true }
        }
        if (input.input === undefined) return fail('error: input is required')
        if (ctx.pendingInput && ctx.pendingInput.join('\0') !== session.pendingInput.join('\0')) {
          return fail('blocked: the queued input line changed after this write was checked; send it again')
        }
        // Repeated from the enforcer because a host may run without one.
        for (const line of typeShellInput(session.pendingInput, input.input).lines) {
          const destructive = detectDestructive(line)
          if (destructive) return fail(`blocked: destructive pattern: ${destructive.name}`)
        }
        const rejected = session.rejectInput(input.input)
        if (rejected) return fail(`error: ${rejected}`)
        const enter = input.enter !== false && !/[\r\n]$/.test(input.input)
        // Only a whole line typed at the prompt can be judged as a shell command. A terminal
        // reads \r as Enter, but in shell text it is only a blank.
        const mutatesWorkspace =
          session.state !== 'idle' ||
          session.pendingInput.length > 0 ||
          commandMutatesWorkspace(input.input.replace(/\r/g, '\n'))
        session.write(enter ? `${input.input}\r` : input.input)
        const result = await report(session, name, waitMs, ctx)
        return mutatesWorkspace ? { ...result, mutatesWorkspace: true } : result
      }
      default:
        return fail('error: action must be start, write, read, signal or close')
    }
  },
}

async function report(session: PtySession, name: string, waitMs: number, ctx: ToolContext): Promise<ToolResult> {
  await session.settle(waitMs, ctx.signal)
  const output = session.take().replace(/\n+$/, '')
  const { state, exitCode, cwd, pid, closedReason } = session
  const parts = [`pty ${name} ${state}`]
  if (state !== 'running') parts.push(`exit=${exitCode}`)
  if (state === 'idle') parts.push(`cwd=${cwd}`)
  if (closedReason) parts.push(`reason=${closedReason}`)
  const status = `[${parts.join(' ')}]`
  return {
    content: output ? `${output}\n${status}` : status,
    isError: false,
    data: { session: name, pid, state, exitCode: state === 'running' ? undefined : exitCode, cwd, closedReason },
  }
}
