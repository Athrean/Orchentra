import type { ToolCall } from '../runtime/events'
import { shellCommands } from './shell-substitution'

/**
 * Lines a terminal shell could end up running once `input` is typed after
 * `pending` (the writes since the last newline), plus the new pending list.
 *
 * A program may already have consumed some earlier writes (a pager taking `q`,
 * `cat` at EOF), and a trailing backslash only sometimes continues a line. Both
 * are unknowable from here, so every possible starting point yields a line:
 * callers that look for forbidden commands must not miss one.
 *
 * Quadratic in writes since the last newline; merge the oldest ones if
 * driving a full-screen program key by key ever gets slow.
 */
export function typeShellInput(
  pending: readonly string[],
  input: string,
): { readonly lines: string[]; readonly pending: string[] } {
  // The unsplit text too: it is what the same input would be as a bash command.
  const lines = [pending.join('') + input]
  let open = pending.slice()
  input.split(/\r\n|[\r\n]/).forEach((piece, i) => {
    if (i > 0) {
      const last = open.pop()
      open = last?.endsWith('\\') ? [...open, last.slice(0, -1)] : []
    }
    if (piece) open.push(piece)
    lines.push(...open.map((_, start) => open.slice(start).join('')))
  })
  return { lines, pending: open }
}

/** Shell text a `bash` or `pty` call submits, or null when it submits none. */
export function shellLines(call: Pick<ToolCall, 'name' | 'input' | 'pendingInput'>): string[] | null {
  const name = call.name.toLowerCase()
  const input = call.input as Record<string, unknown> | null | undefined
  if (name === 'bash') return typeof input?.command === 'string' ? [input.command] : null
  if (name !== 'pty') return null
  // Opening a shell is itself shell use, so a blanket `*` rule has to see it.
  if (input?.action === 'start') return ['']
  if (input?.action !== 'write') return null
  const text = typeof input.input === 'string' ? input.input : ''
  const lines = typeShellInput(call.pendingInput ?? [], text).lines.filter((line) => line.trim())
  return lines.length > 0 ? lines : ['']
}

/** Keep empty input (including pty start) visible to blanket rules. Never allow a partial scan. */
export function shellSubjects(lines: readonly string[]): string[] | null {
  const subjects: string[] = []
  for (const line of lines) {
    const commands = shellCommands(line)
    if (!commands) return null
    if (!commands.length) subjects.push('')
    for (const command of commands) subjects.push(command)
  }
  return subjects
}
