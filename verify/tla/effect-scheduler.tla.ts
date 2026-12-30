// Bounded model of parallel-reads.ts and the tool loop in conversation.ts.
// All 625 mixes of four calls, two slots. Permissions and hooks allow dispatch;
// abort and early close are covered separately in parallel-reads.tla.ts.
// Run with `bun run verify:tla`.

type Profile = 'ReadFs' | 'ReadExec' | 'WriteFs' | 'PtyMutate' | 'UiPrompt'
type CallState = 'waiting' | 'queued' | 'running' | 'done'

const MAX_CONCURRENCY = 2
let profiles: [Profile, Profile, Profile, Profile]
const calls: CallState[] = ['waiting', 'waiting', 'waiting', 'waiting']
const started: number[] = []
const emitted: number[] = []

const commutative = (profile: Profile): boolean => profile === 'ReadFs' || profile === 'ReadExec'

// Start the leading batch of reads, or one serial call. A batch drains before
// the loop can reach the next barrier.
export const dispatch = (): void => {
  if (started.length > 0 || emitted.length === calls.length) return
  const first = emitted.length
  let end = first
  while (end < calls.length && commutative(profiles[end])) end += 1
  if (end === first) end += 1
  for (let i = first; i < end; i += 1) {
    calls[i] = started.length < MAX_CONCURRENCY ? 'running' : 'queued'
    started.push(i)
  }
}

// Completion can race ahead of emission. Hand the slot to the next queued read.
export const finish = (i: 0 | 1 | 2 | 3): void => {
  if (calls[i] !== 'running') return
  calls[i] = 'done'
  const next = calls.indexOf('queued')
  if (next >= 0) calls[next] = 'running'
}

export const emit = (): void => {
  if (started.length === 0 || calls[started[0]] !== 'done') return
  emitted.push(started[0])
  started.shift()
}

export const boundedConcurrency = (): boolean => calls.filter((state) => state === 'running').length <= MAX_CONCURRENCY

// A queued call waits only while every slot is busy, so a finished call must
// hand its slot to the next queued call rather than leave it stranded.
export const noStrandedQueue = (): boolean =>
  !calls.includes('queued') || calls.filter((s) => s === 'running').length === MAX_CONCURRENCY

// WriteFs has fs:write, PtyMutate has pty:session and fs:write, UiPrompt has ui:prompt.
export const noWriteOverlap = (): boolean =>
  calls.every(
    (state, i) =>
      state !== 'running' ||
      (profiles[i] !== 'WriteFs' && profiles[i] !== 'PtyMutate' && profiles[i] !== 'UiPrompt') ||
      calls.filter((other) => other === 'running').length === 1,
  )

export const orderPreserved = (): boolean => emitted.every((id, position) => id === position && calls[id] === 'done')

// Every dispatched call still has a place in the result stream, even if it
// finished before the call at the head of the batch.
export const noLostResults = (): boolean =>
  calls.every((state, i) => state === 'waiting' || emitted.includes(i) || started.includes(i))
