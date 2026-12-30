import type { ToolSchedulingMetadata } from '../runtime/tools'
import { isBashReadOnly } from './bash-read-only'

export type CapabilityEffect =
  'fs:read' | 'fs:write' | 'proc:exec' | 'net:io' | 'pty:session' | 'context:mutate' | 'ui:prompt'

function effects(...values: CapabilityEffect[]): ReadonlySet<CapabilityEffect> {
  return new Set(values)
}

function readOnlyCommand(command: unknown): boolean {
  if (typeof command !== 'string' || !command.trim() || !isBashReadOnly(command)) return false
  // The permission scanner extracts commands even from unfinished shell input.
  // A dangling operator, escape or open delimiter cannot prove a complete read.
  if (/(?:&&|\||<)$/.test(command.trimEnd()) || command.includes('\0')) return false
  const closing: string[] = []
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    const next = closing[closing.length - 1]
    if (ch === next) closing.pop()
    else if (next === "'") continue
    else if (ch === '\\') {
      if (++i === command.length) return false
    } else if (ch === '`' || ch === '"') closing.push(ch)
    else if (ch === '$' && command[i + 1] === '(') {
      closing.push(')')
      i++
    } else if (next !== '"') {
      if (ch === "'") closing.push(ch)
      else if (ch === '(') closing.push(')')
      else if (ch === ')') return false
    }
  }
  return closing.length === 0
}

/** Only registry metadata can narrow the fallback for an unknown tool, never call input. */
export function inferToolEffects(
  call: { readonly name: string; readonly input: unknown },
  scheduling?: ToolSchedulingMetadata,
): ReadonlySet<CapabilityEffect> {
  const input = (call.input ?? {}) as Record<string, unknown>
  switch (call.name) {
    case 'read_file':
    case 'glob':
    case 'glob_search':
    case 'grep':
    case 'grep_search':
    case 'list_dir':
      return effects('fs:read')
    case 'write_file':
    case 'edit_file':
    case 'apply_patch':
    case 'notebook_edit':
      return effects('fs:read', 'fs:write')
    case 'bash':
      return readOnlyCommand(input.command)
        ? effects('fs:read', 'proc:exec')
        : effects('fs:read', 'fs:write', 'proc:exec')
    case 'pty': {
      if (input.action === 'status') return effects('pty:session')
      // The session tool calls typed data `input`. Even a single newline can submit a command.
      const empty = (input.data === undefined || input.data === '') && (input.input === undefined || input.input === '')
      if (input.action === 'write' && empty && input.enter === false) return effects('pty:session', 'fs:read')
      if (input.action === 'start' && empty && readOnlyCommand(input.command)) {
        return effects('pty:session', 'fs:read', 'proc:exec')
      }
      return effects('pty:session', 'fs:read', 'fs:write', 'proc:exec')
    }
    case 'web_fetch':
    case 'web_search':
      return effects('net:io')
    case 'ask_user':
      return effects('ui:prompt')
    case 'todo_write':
    case 'enter_plan_mode':
    case 'exit_plan_mode':
      return effects('context:mutate')
    default:
      if (call.name.startsWith('context_')) return effects('context:mutate')
      if (scheduling?.pure === true) {
        if (scheduling.resourceClass === 'interactive' || scheduling.resourceClass === 'browser') {
          return effects('fs:read', 'fs:write', 'proc:exec', 'net:io')
        }
        if (scheduling.resourceClass === 'network') return effects('net:io')
        if (scheduling.resourceClass === 'filesystem') return effects('fs:read')
        return effects('fs:read', 'proc:exec', 'net:io')
      }
      return effects('fs:read', 'fs:write', 'proc:exec', 'net:io')
  }
}

const exclusive: readonly CapabilityEffect[] = ['fs:write', 'pty:session', 'context:mutate', 'ui:prompt']

export function isEffectParallelCommutative(set: ReadonlySet<CapabilityEffect>): boolean {
  return set.size > 0 && !exclusive.some((effect) => set.has(effect))
}

function requires(condition: boolean): asserts condition {
  if (!condition) throw new Error('Concurrent calls require non-empty effect sets')
}

function ensures(condition: boolean): asserts condition {
  if (!condition) throw new Error('Concurrent calls must not hold exclusive effects')
}

/** A conflict is a normal serial barrier. An empty declaration violates the contract. */
export function canEffectsRunConcurrently(a: ReadonlySet<CapabilityEffect>, b: ReadonlySet<CapabilityEffect>): boolean {
  requires(a.size > 0 && b.size > 0)
  if (!isEffectParallelCommutative(a) || !isEffectParallelCommutative(b)) return false
  a.forEach((effect) => ensures(!exclusive.includes(effect)))
  b.forEach((effect) => ensures(!exclusive.includes(effect)))
  return true
}
