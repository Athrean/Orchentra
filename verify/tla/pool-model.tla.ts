// Bounded model of the sub-agent pool and the worktree batch that runs on it:
// concurrency limit, rate-limit requeues, merging and worktree cleanup. It is a
// hand-written abstraction of packages/cli-tools/src/tools/subagent-pool.ts and
// the batch path of agent-tool.ts, so a pass covers the model, not that code.
//
// Bounds: 2 tasks, limit 1, 2 requeues. Cancellation is an environment event,
// and removing a worktree always succeeds. Run with `bun run verify:tla`.

type TaskState = 'queued' | 'backoff' | 'running' | 'done' | 'failed' | 'cancelled'
type BatchPhase = 'run' | 'overlap_check' | 'merging' | 'cleanup' | 'finished'

const LIMIT = 1
const MAX_REQUEUES = 2

const tasks: TaskState[] = ['queued', 'queued']
const requeues: number[] = [0, 0]
const merged: boolean[] = [false, false]
const worktrees: ('active' | 'removed')[] = ['active', 'active']
let batchPhase: BatchPhase = 'run'
let overlapSeen = false

const runningCount = (): number => (tasks[0] === 'running' ? 1 : 0) + (tasks[1] === 'running' ? 1 : 0)
const isTerminal = (task: TaskState): boolean => task === 'done' || task === 'failed' || task === 'cancelled'
const allTerminal = (): boolean => isTerminal(tasks[0]) && isTerminal(tasks[1])

// Pool: workers pick queued jobs while under the concurrency limit.
export const startTask = (i: 0 | 1): void => {
  if (tasks[i] !== 'queued') return
  if (runningCount() >= LIMIT) return
  tasks[i] = 'running'
}

// Pool: opts.run returns; rate-limited values requeue with backoff up to cap.
export const finishTask = (i: 0 | 1, outcome: 'ok' | 'rate_limited' | 'error'): void => {
  if (tasks[i] !== 'running') return
  if (outcome === 'rate_limited' && requeues[i] < MAX_REQUEUES) {
    requeues[i] += 1
    tasks[i] = 'backoff'
    return
  }
  tasks[i] = outcome === 'ok' ? 'done' : 'failed'
}

// Pool: sleep(eligibleAt - now) resolves; requeued job rejoins FIFO queue.
export const wakeTask = (i: 0 | 1): void => {
  if (tasks[i] !== 'backoff') return
  tasks[i] = 'queued'
}

// Environment: a running task is aborted. It is never requeued or merged.
export const cancelTask = (i: 0 | 1): void => {
  if (tasks[i] !== 'running') return
  tasks[i] = 'cancelled'
}

// Batch: after pool settles, slice files and check ownership overlap.
export const checkOverlap = (overlap: boolean): void => {
  if (batchPhase !== 'run' || !allTerminal()) return
  overlapSeen = overlap
  batchPhase = overlap ? 'cleanup' : 'merging'
}

// Batch: merge only gated, non-overlapping, completed slices.
export const mergeSlice = (i: 0 | 1): void => {
  if (batchPhase !== 'merging') return
  if (tasks[i] !== 'done' || merged[i]) return
  if (worktrees[i] !== 'active') return
  merged[i] = true
}

export const finishMerging = (): void => {
  if (batchPhase !== 'merging') return
  batchPhase = 'cleanup'
}

// Batch finally: remove every throwaway worktree.
export const removeWorktree = (i: 0 | 1): void => {
  if (batchPhase !== 'cleanup' || worktrees[i] !== 'active') return
  if (tasks[i] === 'running') return
  worktrees[i] = 'removed'
}

export const finishBatch = (): void => {
  if (batchPhase !== 'cleanup') return
  if (worktrees[0] !== 'removed' || worktrees[1] !== 'removed') return
  batchPhase = 'finished'
}

// --- Safety invariants ---
export const concurrencyCap = (): boolean => runningCount() <= LIMIT

export const requeueCap = (): boolean => requeues[0] <= MAX_REQUEUES && requeues[1] <= MAX_REQUEUES

/** @always */
export const noRequeueAfterTerminal = (before: { tasks: TaskState[] }): boolean =>
  (!isTerminal(before.tasks[0]) || tasks[0] === before.tasks[0]) &&
  (!isTerminal(before.tasks[1]) || tasks[1] === before.tasks[1])

export const noRunningWithoutWorktree = (): boolean =>
  (tasks[0] !== 'running' || worktrees[0] === 'active') && (tasks[1] !== 'running' || worktrees[1] === 'active')

export const noOrphanedWorktree = (): boolean =>
  batchPhase !== 'finished' || (worktrees[0] === 'removed' && worktrees[1] === 'removed')

export const noMergeOnOverlap = (): boolean => !overlapSeen || (!merged[0] && !merged[1])

export const mergeOnlyCompletedSlice = (): boolean =>
  (!merged[0] || tasks[0] === 'done') && (!merged[1] || tasks[1] === 'done')

export const cleanupOnlyWhenQuiescent = (): boolean => batchPhase !== 'cleanup' || allTerminal()
