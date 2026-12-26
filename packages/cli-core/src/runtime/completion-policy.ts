import type { GateDecisionRecord, GateTrial, RunState, VerificationObligation } from './run-state'

export interface ReplayTrialResult {
  readonly passed: boolean
  readonly summary: string
  readonly traceId?: string
}

/** Host adapter for k replay trials. CLI tools implement this over sub-agent pool. */
export interface CompletionReplayExecutor {
  replay(input: { readonly state: RunState; readonly k: number }): Promise<readonly ReplayTrialResult[]>
}

export interface CompletionPolicyOptions {
  readonly obligations: readonly VerificationObligation[]
  readonly k?: number
  readonly maxRetries?: number
  readonly replay?: CompletionReplayExecutor
  /** Additional replay rounds allowed when 0 < passes < k (default 1). */
  readonly maxReplayRetries?: number
  /** Refuse to pass when no replay executor is configured (default false). */
  readonly requireReplay?: boolean
}

export interface AssertionResult {
  readonly passed: boolean
  readonly missingObligations: readonly string[]
}

/** Typed post-work policy: evidence first, then k independent replay decisions. */
export class CompletionPolicy {
  readonly obligations: readonly VerificationObligation[]
  readonly k: number
  readonly maxRetries: number
  readonly maxReplayRetries: number
  readonly requireReplay: boolean
  private readonly replay?: CompletionReplayExecutor

  constructor(options: CompletionPolicyOptions) {
    if (options.obligations.length === 0) throw new Error('CompletionPolicy needs at least one verification obligation')
    this.obligations = options.obligations.map((obligation) => ({
      ...obligation,
      evidenceKinds: [...obligation.evidenceKinds],
    }))
    this.k = options.k ?? 3
    this.maxRetries = options.maxRetries ?? 2
    this.maxReplayRetries = options.maxReplayRetries ?? 1
    this.requireReplay = options.requireReplay ?? false
    if (!Number.isInteger(this.k) || this.k < 1) throw new Error('CompletionPolicy k must be a positive integer')
    if (!Number.isInteger(this.maxRetries) || this.maxRetries < 0)
      throw new Error('CompletionPolicy maxRetries must be non-negative')
    if (!Number.isInteger(this.maxReplayRetries) || this.maxReplayRetries < 0)
      throw new Error('CompletionPolicy maxReplayRetries must be non-negative')
    this.replay = options.replay
  }

  assert(state: RunState): AssertionResult {
    const missingObligations = this.obligations
      .filter(
        (obligation) => !obligation.evidenceKinds.every((kind) => state.evidence.some((item) => item.kind === kind)),
      )
      .map((obligation) => obligation.id)
    return { passed: missingObligations.length === 0, missingObligations }
  }

  async decide(state: RunState, at: string): Promise<GateDecisionRecord> {
    const assertion = this.assert(state)
    if (!assertion.passed) {
      return {
        at,
        outcome: 'assert_failed',
        summary: `missing verification evidence for ${assertion.missingObligations.join(', ')}`,
        missingObligations: assertion.missingObligations,
        trials: [],
      }
    }
    if (!this.replay) return this.decideWithoutReplay(at)
    let replayed = await this.replay.replay({ state, k: this.k })
    let trials = normalizeTrials(replayed, this.k)
    let passes = countPasses(trials)
    let replayRetries = 0
    // A single partial pass can be a transient replay flake. Retry before
    // letting the caller convert a persistent partial pass into quarantine.
    while (passes > 0 && passes < this.k && replayRetries < this.maxReplayRetries) {
      replayRetries++
      replayed = await this.replay.replay({ state, k: this.k })
      trials = normalizeTrials(replayed, this.k)
      passes = countPasses(trials)
    }
    const rounds = replayRetries > 0 ? ` after ${replayRetries + 1} replay rounds` : ''
    return {
      at,
      outcome: passes === this.k ? 'pass' : 'gate_failed',
      summary: `${passes}/${this.k} replay trials passed${rounds}`,
      missingObligations: [],
      trials,
    }
  }

  private decideWithoutReplay(at: string): GateDecisionRecord {
    if (this.requireReplay) {
      return {
        at,
        outcome: 'gate_failed',
        summary: 'replay executor required but no replay executor is configured',
        missingObligations: [],
        trials: skippedTrials(this.k),
        replaySkipped: true,
      }
    }
    // Compatibility fallback for hosts that do not wire replay. Record that
    // replay was skipped instead of fabricating a k/k replay result.
    return {
      at,
      outcome: 'pass',
      summary: `verification evidence satisfied; ${this.k} replay trials skipped (no executor configured)`,
      missingObligations: [],
      trials: skippedTrials(this.k),
      replaySkipped: true,
    }
  }
}

function skippedTrials(k: number): readonly GateTrial[] {
  // A trial that never executed is not a pass, even though the evidence-only
  // fallback still allows the run to complete when replay is optional.
  return Array.from({ length: k }, (_, index) => ({
    index: index + 1,
    passed: false,
    skipped: true,
    summary: 'replay skipped: no replay executor configured',
  }))
}

function countPasses(trials: readonly GateTrial[]): number {
  return trials.filter((trial) => trial.passed).length
}

function normalizeTrials(results: readonly ReplayTrialResult[], k: number): readonly GateTrial[] {
  return Array.from({ length: k }, (_, index) => {
    const result = results[index]
    return result
      ? { index: index + 1, passed: result.passed, summary: result.summary, traceId: result.traceId }
      : { index: index + 1, passed: false, summary: 'replay trial did not return a result' }
  })
}
