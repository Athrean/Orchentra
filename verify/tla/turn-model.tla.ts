// Bounded model of one agent turn: provider step, loop detector, permission
// check, tool execution, compaction and completion gate. It is a hand-written
// abstraction of packages/cli-core/src/runtime/conversation.ts, compaction.ts
// and loop-detector.ts, so a pass covers the model, not that code itself.
//
// Bounds: 3 steps, loop threshold 2, 2 gate retries, up to 2 tool calls per
// turn, one fixed message history. Run with `bun run verify:tla`.

type Phase = 'STREAM' | 'TOOL_CHECK' | 'PERMISSION' | 'EXECUTE' | 'COMPACT' | 'GATE' | 'DONE' | 'ERROR'
type Decision = 'unset' | 'allow' | 'deny'
type DoneReason =
  | 'none'
  | 'stop'
  | 'max_steps'
  | 'loop_detected'
  | 'gate_failed'
  | 'quarantined'
  | 'max_output_tokens'
  | 'aborted'
  | 'error'
type Msg = 'user' | 'a1' | 't1' | 'a2' | 't2'

const MAX_STEPS = 3
const LOOP_THRESHOLD = 2
const MAX_GATE_RETRIES = 2

let phase: Phase = 'STREAM'
let step: 0 | 1 | 2 | 3 = 0
let pendingTools: 0 | 1 | 2 = 0
let permission: Decision = 'unset'
let executedThisCall = false
let decision: DoneReason = 'none'
let repeatCount: 0 | 1 | 2 = 0
let retries: 0 | 1 | 2 = 0
let history: Msg[] = ['user', 'a1', 't1', 'a2', 't2']

const terminal = (): boolean => phase === 'DONE' || phase === 'ERROR'
const nextStep = (): 0 | 1 | 2 | 3 => (step === 0 ? 1 : step === 1 ? 2 : 3)

// --- Provider turn (streaming -> tool requests) ---
export const streamText = (): void => {
  if (phase !== 'STREAM') return
  if (step >= MAX_STEPS) {
    phase = 'DONE'
    decision = 'max_steps'
    return
  }
  step = nextStep()
  if (step >= MAX_STEPS) {
    phase = 'DONE'
    decision = 'max_steps'
    return
  }
  phase = 'GATE'
}

export const streamTools = (toolCount: 1 | 2): void => {
  if (phase !== 'STREAM') return
  if (step >= MAX_STEPS) {
    phase = 'DONE'
    decision = 'max_steps'
    return
  }
  step = nextStep()
  pendingTools = toolCount
  permission = 'unset'
  executedThisCall = false
  phase = 'TOOL_CHECK'
}

export const streamError = (kind: 'error' | 'max_tokens' | 'aborted'): void => {
  if (phase !== 'STREAM') return
  if (kind === 'error') {
    phase = 'ERROR'
    decision = 'error'
  } else if (kind === 'max_tokens') {
    phase = 'DONE'
    decision = 'max_output_tokens'
  } else {
    phase = 'DONE'
    decision = 'aborted'
  }
}

// --- Tool-call boundary: loop-detector then permission/sandbox ---
export const checkLoop = (sameSignature: boolean): void => {
  if (phase !== 'TOOL_CHECK') return
  if (sameSignature && repeatCount >= 1) repeatCount = 2
  else repeatCount = 1
  if (repeatCount >= LOOP_THRESHOLD) {
    // The runtime answers the remaining calls with errors and stops.
    pendingTools = 0
    permission = 'unset'
    executedThisCall = false
    decision = 'loop_detected'
    phase = 'DONE'
    return
  }
  permission = 'unset'
  executedThisCall = false
  phase = 'PERMISSION'
}

export const decidePermission = (d: 'allow' | 'deny'): void => {
  if (phase !== 'PERMISSION') return
  permission = d
  if (d === 'deny') {
    // A denied call gets an error result and never executes.
    const remaining = pendingTools - 1
    pendingTools = remaining > 0 ? 1 : 0
    executedThisCall = false
    if (remaining > 0) {
      permission = 'unset'
      phase = 'TOOL_CHECK'
    } else {
      phase = 'COMPACT'
    }
    return
  }
  executedThisCall = false
  phase = 'EXECUTE'
}

export const executeTool = (): void => {
  if (phase !== 'EXECUTE' || permission !== 'allow' || executedThisCall) return
  executedThisCall = true
  const remaining = pendingTools - 1
  pendingTools = remaining > 0 ? 1 : 0
  if (remaining > 0) {
    permission = 'unset'
    executedThisCall = false
    phase = 'TOOL_CHECK'
  } else {
    phase = 'COMPACT'
  }
}

// --- Step-boundary compaction (pair-safe boundary) ---
export const compact = (keepRecent: 0 | 1 | 2 | 3): void => {
  if (phase !== 'COMPACT') return
  if (history.length <= keepRecent) return
  let dropIndex = history.length - keepRecent
  while (dropIndex > 0 && (history[dropIndex] === 't1' || history[dropIndex] === 't2')) dropIndex -= 1
  if (dropIndex <= 0) return
  const recent = history.slice(dropIndex)
  const next: Msg[] = ['user']
  for (const m of recent) next.push(m)
  history = next
}

export const beginNextStep = (): void => {
  if (phase !== 'COMPACT') return
  if (step >= MAX_STEPS) {
    phase = 'DONE'
    decision = 'max_steps'
    return
  }
  permission = 'unset'
  executedThisCall = false
  phase = 'STREAM'
}

// --- Completion gate retry/terminal path ---
export const gateDecision = (outcome: 'pass' | 'retry' | 'fail' | 'quarantine'): void => {
  if (phase !== 'GATE') return
  if (outcome === 'pass') {
    phase = 'DONE'
    decision = 'stop'
    return
  }
  if (outcome === 'retry') {
    if (retries >= MAX_GATE_RETRIES) {
      phase = 'DONE'
      decision = 'gate_failed'
      return
    }
    retries = retries === 0 ? 1 : 2
    if (step >= MAX_STEPS) {
      phase = 'DONE'
      decision = 'max_steps'
    } else {
      phase = 'STREAM'
    }
    return
  }
  phase = 'DONE'
  decision = outcome === 'quarantine' ? 'quarantined' : 'gate_failed'
}

export const abortRun = (from: 'stream' | 'tool' | 'compact'): void => {
  if (terminal()) return
  if (from === 'stream' && phase !== 'STREAM') return
  if (from === 'tool' && phase !== 'PERMISSION' && phase !== 'EXECUTE') return
  if (from === 'compact' && phase !== 'COMPACT') return
  pendingTools = 0
  executedThisCall = false
  permission = 'unset'
  phase = 'DONE'
  decision = 'aborted'
}

// --- Safety invariants ---
export const permissionDenyNeverExecutes = (): boolean =>
  !(executedThisCall && permission === 'deny') && (phase !== 'EXECUTE' || permission === 'allow')

export const terminalHasReason = (): boolean => (terminal() ? decision !== 'none' : decision === 'none')

export const loopDetectedIsTerminal = (): boolean =>
  decision !== 'loop_detected' || (phase === 'DONE' && pendingTools === 0 && !executedThisCall)

export const stepBudgetHolds = (): boolean => phase !== 'STREAM' || step < MAX_STEPS

export const pairsIntact = (): boolean => {
  let i = 0
  while (i < history.length) {
    if (history[i] === 't1' && (i === 0 || history[i - 1] !== 'a1')) return false
    if (history[i] === 't2' && (i === 0 || history[i - 1] !== 'a2')) return false
    if (history[i] === 'a1' && (i + 1 >= history.length || history[i + 1] !== 't1')) return false
    if (history[i] === 'a2' && (i + 1 >= history.length || history[i + 1] !== 't2')) return false
    i += 1
  }
  return true
}

/** @always */
export const terminalNeverLeaves = (before: { phase: Phase; decision: DoneReason }): boolean => {
  if (before.phase !== 'DONE' && before.phase !== 'ERROR') return true
  return phase === before.phase && decision === before.decision
}
