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
    'start opens a named session; write opens it if needed, types input, then Enter unless enter=false; read returns new output; ' +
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

    const deadline = Date.now() + waitMs
    let session = getPtySession(ctx, name)
    if (!session) {
      if (input?.action !== 'write') return fail(`error: no session '${name}'; use action=start`)
      // Refuse what can be refused before a shell exists.
      if (ctx.permissionMode === 'read-only') return fail('blocked: pty is not available in read-only mode')
      const refused = refuseWrite(input, [], ctx)
      if (refused) return fail(refused)
      let failure: ToolResult | null
      try {
        session = startPtySession(ctx, name)
        failure = await awaitFirstPrompt(session, input.input!, name, deadline, ctx)
      } catch (e) {
        failure = fail(`error: ${(e as Error).message}`)
      }
      if (failure || !session) {
        // The input was not typed, so a retry must find no half-started shell.
        await closePtySession(ctx, name)
        return failure ?? fail(`error: no session '${name}'; use action=start`)
      }
    }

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
        const refused = refuseWrite(input, session.pendingInput, ctx)
        if (refused) return fail(refused)
        const text = input.input!
        const rejected = session.rejectInput(text)
        if (rejected) return fail(`error: ${rejected}`)
        const enter = input.enter !== false && !/[\r\n]$/.test(text)
        // Only a whole line typed at the prompt can be judged as a shell command. A terminal
        // reads \r as Enter, but in shell text it is only a blank.
        const mutatesWorkspace =
          session.state !== 'idle' ||
          session.pendingInput.length > 0 ||
          commandMutatesWorkspace(text.replace(/\r/g, '\n'))
        session.write(enter ? `${text}\r` : text)
        // Opening the session, if that happened, already used part of the wait.
        const result = await report(session, name, Math.max(0, deadline - Date.now()), ctx)
        return mutatesWorkspace ? { ...result, mutatesWorkspace: true } : result
      }
      default:
        return fail('error: action must be start, write, read, signal or close')
    }
  },
}

/**
 * Wait until a shell opened by a write can take `text`; returns the failure if it cannot.
 * Typed before the first prompt, the text would be answered by that prompt, not by its own output.
 */
async function awaitFirstPrompt(
  session: PtySession,
  text: string,
  name: string,
  deadline: number,
  ctx: ToolContext,
): Promise<ToolResult | null> {
  // Only a live terminal can say whether it would deliver the input intact.
  const rejected = session.rejectInput(text)
  if (rejected) return fail(`error: ${rejected}`)
  await session.settle(Math.max(0, deadline - Date.now()), ctx.signal, true)
  if (ctx.signal?.aborted) return fail('error: cancelled before the input was typed')
  // Keep what a shell that failed to start printed; it says why.
  if (session.state === 'exited') return { ...(await report(session, name, 0, ctx)), isError: true }
  // The wait can overrun, so a prompt may be there now that came too late.
  if (session.state !== 'idle' || session.idleSince > deadline) {
    return fail('error: shell did not reach prompt within wait_ms; increase wait_ms or use action=start')
  }
  session.take()
  return null
}

/** Why `input` must not be typed after the queued `pending` writes, or null. */
function refuseWrite(input: PtyInput, pending: readonly string[], ctx: ToolContext): string | null {
  if (input.input === undefined) return 'error: input is required'
  if (ctx.pendingInput && ctx.pendingInput.join('\0') !== pending.join('\0')) {
    return 'blocked: the queued input line changed after this write was checked; send it again'
  }
  // Repeated from the enforcer because a host may run without one.
  for (const line of typeShellInput(pending, input.input).lines) {
    const destructive = detectDestructive(line)
    if (destructive) return `blocked: destructive pattern: ${destructive.name}`
  }
  return null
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
