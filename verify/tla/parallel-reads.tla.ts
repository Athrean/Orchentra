// Bounded model of the tool calls of one turn: read-only batches, permission
// checks, approval prompts, serial barriers, abort, a throwing call and iterator
// close. It is a hand-written abstraction of
// packages/cli-core/src/runtime/parallel-reads.ts, tool-dispatch.ts,
// program-scheduler.ts and the tool loop of conversation.ts, so a pass covers the
// model, not that code itself.
//
// Bounds: 5 calls in the six mixes below, at most 2 running (the runtime allows
// 4). Typing each entry of `kinds` as any of the three kinds checks all 243
// mixes, in about a minute.
// A tool error is an ordinary result; only errors that escape the runtime count
// as a throw. Left out: hooks, plan mode, the loop detector, and a call whose
// real permission check differs from the dry run. Run with `bun run verify:tla`.

type CallState =
  | 'waiting' // not dispatched yet
  | 'queued' // in a batch, no slot
  | 'checking' // past the first abort check, permission check pending
  | 'prompting'
  | 'running'
  | 'done'
  | 'refused' // error result without running: aborted first, or denied
  | 'dropped' // the batch stopped first; nothing may read this result
  | 'threw'
type Turn = 'active' | 'closing' | 'ended'

const CALLS = 5
const MAX_CONCURRENCY = 2

// No initial value: the check starts from each of these mixes.
let kinds:
  | ['read', 'read', 'read', 'read', 'write'] // two reads wait for a slot, a write waits for the batch
  | ['read', 'read', 'write', 'read', 'read'] // a batch on each side of a write
  | ['read', 'read', 'gated', 'read', 'read'] // a batch on each side of a prompt
  | ['write', 'read', 'read', 'read', 'gated'] // a batch between two barriers
  | ['read', 'gated', 'write', 'read', 'read'] // a lone read, then back-to-back barriers
  | ['read', 'gated', 'read', 'write', 'read'] // nothing to batch
const calls: CallState[] = ['waiting', 'waiting', 'waiting', 'waiting', 'waiting']
let occupiedSlots = 0
/** Batch calls whose result has not been taken yet, in call order. */
const started: number[] = []
let callIndex = 0
/** The call each emitted result belongs to. */
const emitted: number[] = []
let aborted = false
let batchStopped = false
let turn: Turn = 'active'
/** A throw or a closed iterator ended the turn before every call had a result. */
let cutShort = false

const isExecuting = (state: CallState): boolean => state === 'checking' || state === 'prompting' || state === 'running'
const isInFlight = (state: CallState): boolean => isExecuting(state) || state === 'queued'
const isSettled = (state: CallState): boolean => state !== 'waiting' && !isInFlight(state)

// Hands the slot to the next queued call, or frees it when none can start. A call
// checks for a stop as soon as it gets a slot: only microtasks run in between, so
// no user abort can land there.
const releaseSlot = (): void => {
  let next = calls.indexOf('queued')
  while (next >= 0 && (batchStopped || aborted)) {
    calls[next] = batchStopped ? 'dropped' : 'refused'
    next = calls.indexOf('queued')
  }
  if (next >= 0) calls[next] = 'checking'
  else occupiedSlots -= 1
}

// The runtime's last abort check, between the permission check and the tool.
const clearForExecution = (i: number): void => {
  if (!aborted) {
    calls[i] = 'running'
    return
  }
  calls[i] = 'refused'
  if (started.includes(i)) releaseSlot()
}

const beginClose = (early: boolean): void => {
  batchStopped = true
  cutShort = early
  turn = 'closing'
}

// Tool loop: launch the reads at the head of the remaining calls, or run one call alone.
export const dispatch = (): void => {
  if (turn !== 'active' || started.length > 0) return
  if (callIndex >= CALLS || calls[callIndex] !== 'waiting') return
  let end = callIndex
  while (end < CALLS && kinds[end] === 'read') end += 1
  if (end - callIndex >= 2) {
    for (let i = callIndex; i < end; i += 1) {
      started.push(i)
      if (aborted) calls[i] = 'refused'
      else if (occupiedSlots < MAX_CONCURRENCY) {
        occupiedSlots += 1
        calls[i] = 'checking'
      } else calls[i] = 'queued'
    }
    return
  }
  if (aborted) calls[callIndex] = 'refused'
  else calls[callIndex] = 'checking'
}

// An abort may land while the check is pending, and a gated call still prompts.
export const finishPermissionCheck = (i: 0 | 1 | 2 | 3 | 4): void => {
  if (calls[i] !== 'checking') return
  if (kinds[i] === 'gated') calls[i] = 'prompting'
  else clearForExecution(i)
}

export const answerPrompt = (choice: 'allow' | 'deny'): void => {
  const i = calls.indexOf('prompting')
  if (i < 0) return
  if (choice === 'allow') clearForExecution(i)
  else calls[i] = 'refused'
}

export const finishCall = (i: 0 | 1 | 2 | 3 | 4, outcome: 'result' | 'throw'): void => {
  if (calls[i] !== 'running') return
  calls[i] = outcome === 'result' ? 'done' : 'threw'
  // A batch call is still in `started`: its result is taken only once it settles.
  if (!started.includes(i)) return
  if (outcome === 'throw') batchStopped = true
  releaseSlot()
}

// Tool loop: take the next result in call order, however the calls finished.
export const emitResult = (): void => {
  if (turn !== 'active' || callIndex >= CALLS) return
  const id = started.length > 0 ? started[0] : callIndex
  if (!isSettled(calls[id])) return
  if (calls[id] === 'threw') {
    beginClose(true)
    return
  }
  if (started.length > 0) started.shift()
  emitted.push(id)
  callIndex += 1
}

export const completeTurn = (): void => {
  if (turn !== 'active' || callIndex < CALLS) return
  beginClose(false)
}

// Environment: the user aborts. Running calls may ignore it, and results still flow.
// Once the turn is closing the batch has already stopped, so an abort adds nothing.
export const abort = (): void => {
  if (turn !== 'active') return
  aborted = true
}

// Environment: the consumer stops iterating. The loop only sees this between
// events, so never while it waits for a call that runs alone.
export const closeIterator = (): void => {
  if (turn !== 'active' || callIndex >= CALLS) return
  if (started.length === 0 && isExecuting(calls[callIndex])) return
  beginClose(true)
}

// The turn ends only after the batch has drained.
export const finishClose = (): void => {
  if (turn !== 'closing' || calls.some(isInFlight)) return
  turn = 'ended'
}

// --- Safety invariants ---
export const boundedConcurrency = (): boolean => calls.filter(isExecuting).length <= MAX_CONCURRENCY

/** Every occupied slot belongs to exactly one batch call, so none is lost or shared. */
export const slotsMatchBatchCalls = (): boolean => occupiedSlots === started.filter((i) => isExecuting(calls[i])).length

/** A write or gated call, prompt included, never overlaps any other call. */
export const barrierIsolation = (): boolean =>
  calls.every((call, i) => kinds[i] === 'read' || !isExecuting(call) || calls.filter(isInFlight).length === 1)

/** A write or gated call waits for every earlier call, and every later call waits for it. */
export const barrierKeepsCallOrder = (): boolean =>
  calls.every(
    (call, i) =>
      call === 'waiting' ||
      calls.every((earlier, j) => j >= i || isSettled(earlier) || (kinds[i] === 'read' && kinds[j] === 'read')),
  )

/**
 * The rules on single steps, in one property because tla-ts takes most of a
 * second for each:
 * - after an abort, a throw or a close, no call that was still waiting is dispatched;
 * - after an abort no tool starts executing, however far its permission check got;
 * - an ended turn stays ended.
 * @always
 */
export const safeSteps = (before: { calls: CallState[]; aborted: boolean; turn: Turn }): boolean =>
  (!before.aborted || calls.every((call, i) => call !== 'running' || before.calls[i] === 'running')) &&
  ((!before.aborted && !before.calls.includes('threw') && before.turn === 'active') ||
    calls.every((call, i) => !isExecuting(call) || isExecuting(before.calls[i]))) &&
  (before.turn !== 'ended' || turn === 'ended')

export const emittedInCallOrder = (): boolean => emitted.every((id, position) => id === position)

/** Only finished or refused calls have a result; a dropped one is never read. */
export const emittedResultsAreReal = (): boolean =>
  emitted.every((id) => calls[id] === 'done' || calls[id] === 'refused')

/** Aborted or not, a turn that runs to its end answers every call. */
export const completedTurnAnswersEveryCall = (): boolean => turn === 'active' || cutShort || emitted.length === CALLS

export const noLeakedCalls = (): boolean => turn !== 'ended' || (!calls.some(isInFlight) && occupiedSlots === 0)
