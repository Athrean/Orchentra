import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { HookExecutionContext, HookMatch, HookResult, LifecycleHookContext } from './types'

/** Same ceiling as a foreground bash tool call. */
export const DEFAULT_HOOK_TIMEOUT_MS = 120_000

export interface RunHookOptions {
  readonly cwd?: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

const ownGroup = process.platform !== 'win32'

/** Kill the hook and everything it spawned; killing only the shell would orphan its children. */
function killHook(child: ChildProcess): void {
  if (child.pid === undefined) return
  try {
    if (ownGroup) process.kill(-child.pid, 'SIGKILL')
    else child.kill('SIGKILL')
  } catch {
    // already gone
  }
}

/**
 * Spawn the hook's command via the system shell, pipe the JSON-encoded
 * `context` to stdin, and collect the result. Never throws — process spawn
 * failures, a timeout and an abort all surface as `exitCode === -1` with the
 * reason in stderr, so a pre-tool hook that never answered blocks its tool.
 */
export function runHook(
  hook: HookMatch,
  context: HookExecutionContext | LifecycleHookContext,
  { cwd, signal, timeoutMs = DEFAULT_HOOK_TIMEOUT_MS }: RunHookOptions = {},
): Promise<HookResult> {
  if (signal?.aborted) {
    return Promise.resolve({ exitCode: -1, stdout: '', stderr: `hook aborted: ${hook.command}`, durationMs: 0 })
  }
  return new Promise((resolve) => {
    const start = Date.now()
    let child: ChildProcessWithoutNullStreams
    let stdout = ''
    let stderr = ''
    let settled = false

    const finish = (exitCode: number, finalStderr: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      process.removeListener('SIGINT', onSigint)
      resolve({ exitCode, stdout, stderr: finalStderr, durationMs: Date.now() - start })
    }
    // Settles without waiting for 'close', which a process that escaped the
    // group could hold off forever by keeping the pipes open.
    const stop = (reason: string): void => {
      killHook(child)
      child.stdout.destroy()
      child.stderr.destroy()
      finish(-1, [`hook ${reason}: ${hook.command}`, stderr.trim()].filter(Boolean).join('\n'))
    }
    const onAbort = (): void => stop('aborted')
    // In its own group the hook no longer gets the terminal's Ctrl-C, so pass it
    // on. Listening also cancels the default exit; restore it unless the app has
    // a handler of its own.
    const onSigint = (): void => {
      stop('interrupted')
      if (process.listenerCount('SIGINT') === 0) process.kill(process.pid, 'SIGINT')
    }
    const timer = setTimeout(() => stop(`timed out after ${timeoutMs}ms`), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    // Listen before spawning: a Ctrl-C in between would end this process and
    // leave the hook running.
    if (ownGroup) process.on('SIGINT', onSigint)

    try {
      child = spawn(hook.command, { cwd, shell: true, detached: ownGroup })
    } catch (err) {
      finish(-1, err instanceof Error ? err.message : String(err))
      return
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => finish(-1, stderr.length > 0 ? stderr : err.message))
    child.on('close', (code) => finish(code ?? -1, stderr))

    // EPIPE if the child exits (or is killed) before reading stdin. 'close'
    // still resolves the promise with the captured exit code.
    child.stdin.on('error', () => {})
    try {
      child.stdin.write(JSON.stringify(context))
      child.stdin.end()
    } catch {
      // same EPIPE, thrown synchronously
    }
  })
}
