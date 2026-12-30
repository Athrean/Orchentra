import type { ToolArtifact, ToolEffectStep, ToolEvidence, ToolResultPayload } from './events'

/** States in the long-horizon harness loop. Terminal states never re-enter PLAN. */
export type HarnessState = 'PLAN' | 'EXECUTE' | 'OBSERVE' | 'ASSERT' | 'GATE' | 'EMIT' | 'DONE' | 'QUARANTINE'

/** A claim the harness must prove before a verifiable run can complete. */
export interface VerificationObligation {
  readonly id: string
  readonly description: string
  /** At least one successful evidence item of each kind is required. */
  readonly evidenceKinds: readonly string[]
}

export interface OwnedRunResources {
  readonly processes: readonly string[]
  readonly browserSession: string | null
}

export interface GateTrial {
  readonly index: number
  readonly passed: boolean
  readonly summary: string
  readonly traceId?: string
  /** Replay was not executed (e.g. no replay executor is configured). */
  readonly skipped?: boolean
}

export interface GateDecisionRecord {
  readonly at: string
  readonly outcome: 'pass' | 'assert_failed' | 'gate_failed' | 'quarantined'
  readonly summary: string
  readonly missingObligations: readonly string[]
  readonly trials: readonly GateTrial[]
  /** True when the gate passed on evidence alone without replay trials. */
  readonly replaySkipped?: boolean
}

export interface RunRetryCounters {
  readonly assertion: number
  readonly gate: number
  readonly recovery: Readonly<Record<string, number>>
}

/**
 * Durable state for one autonomous objective. Tool ownership, proof, and
 * retry limits live here instead of being split between browser/process code.
 * The shape is deliberately JSON-only so a session event can restore it after
 * an interrupted process.
 */
export interface RunState {
  readonly version: 1
  readonly goal: string
  readonly state: HarnessState
  readonly verificationObligations: readonly VerificationObligation[]
  readonly ownedResources: OwnedRunResources
  readonly evidence: readonly ToolEvidence[]
  readonly artifacts: readonly ToolArtifact[]
  readonly retryCounters: RunRetryCounters
  readonly gateDecisions: readonly GateDecisionRecord[]
  readonly updatedAt: string
}

export function createRunState(
  goal: string,
  verificationObligations: readonly VerificationObligation[] = [],
  at = new Date().toISOString(),
): RunState {
  return {
    version: 1,
    goal,
    state: 'PLAN',
    verificationObligations: verificationObligations.map(copyObligation),
    ownedResources: { processes: [], browserSession: null },
    evidence: [],
    artifacts: [],
    retryCounters: { assertion: 0, gate: 0, recovery: {} },
    gateDecisions: [],
    updatedAt: at,
  }
}

export function isVerifiableRun(state: RunState): boolean {
  return state.verificationObligations.length > 0
}

export function transitionRunState(state: RunState, next: HarnessState, at: string): RunState {
  return { ...state, state: next, updatedAt: at }
}

export function recordToolResult(state: RunState, result: ToolResultPayload, at: string): RunState {
  const orderedSteps = effectStepsFor(result)
  if (orderedSteps && orderedSteps.length > 0) {
    let evidence = state.evidence
    let artifacts = state.artifacts
    let ownedResources = state.ownedResources
    let anyStepMutated = false
    for (const step of orderedSteps) {
      const stepResult: ToolResultPayload = {
        id: result.id,
        content: '',
        isError: step.isError === true,
        ...(step.images && step.images.length > 0 ? { images: [...step.images] } : {}),
        ...(step.evidence ? { evidence: [...step.evidence] } : {}),
        ...(step.artifacts ? { artifacts: [...step.artifacts] } : {}),
        ...(step.mutatesWorkspace === true ? { mutatesWorkspace: true } : {}),
      }
      const mutation = resultMutatesWorkspace(stepResult)
      if (mutation) anyStepMutated = true
      // Replay ordered nested effects: each mutation invalidates prior
      // evidence, and verification after the last mutation survives.
      const priorEvidence = mutation ? [] : evidence
      evidence = stepResult.isError
        ? priorEvidence
        : mergeEvidence(priorEvidence, acceptedEvidence(stepResult, mutation))
      artifacts = stepResult.isError ? artifacts : mergeArtifacts(artifacts, stepResult.artifacts ?? [])
      ownedResources = inferOwnedResources(ownedResources, stepResult)
    }
    // A composite result can also carry an explicit top-level mutation not
    // attributed to a step; treat it as occurring after the recorded steps.
    const topLevelMutates = result.mutatesWorkspace === true || dataEffects(result)?.mutatesWorkspace === true
    if (topLevelMutates && !anyStepMutated) evidence = []
    return { ...state, evidence, artifacts, ownedResources, updatedAt: at }
  }
  const mutation = resultMutatesWorkspace(result)
  // A workspace edit invalidates earlier verification evidence; the agent
  // must verify again after its last edit.
  const priorEvidence = mutation ? [] : state.evidence
  const evidence = result.isError ? priorEvidence : mergeEvidence(priorEvidence, acceptedEvidence(result, mutation))
  const artifacts = result.isError ? state.artifacts : mergeArtifacts(state.artifacts, result.artifacts ?? [])
  const ownedResources = inferOwnedResources(state.ownedResources, result)
  return { ...state, evidence, artifacts, ownedResources, updatedAt: at }
}

export function recordGateDecision(state: RunState, decision: GateDecisionRecord): RunState {
  return {
    ...state,
    gateDecisions: [...state.gateDecisions, copyGateDecision(decision)],
    updatedAt: decision.at,
  }
}

export function incrementRetry(state: RunState, kind: 'assertion' | 'gate' | string, at: string): RunState {
  const retryCounters = state.retryCounters
  if (kind === 'assertion' || kind === 'gate') {
    return {
      ...state,
      retryCounters: { ...retryCounters, [kind]: retryCounters[kind] + 1 },
      updatedAt: at,
    }
  }
  return {
    ...state,
    retryCounters: {
      ...retryCounters,
      recovery: { ...retryCounters.recovery, [kind]: (retryCounters.recovery[kind] ?? 0) + 1 },
    },
    updatedAt: at,
  }
}

/** Defensive restore for session records written by an older or partial process. */
export function restoreRunState(value: unknown): RunState | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (raw.version !== 1 || typeof raw.goal !== 'string' || !isHarnessState(raw.state)) return null
  if (!Array.isArray(raw.verificationObligations) || !Array.isArray(raw.evidence) || !Array.isArray(raw.artifacts))
    return null
  const obligations = raw.verificationObligations.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const entry = item as Record<string, unknown>
    if (typeof entry.id !== 'string' || typeof entry.description !== 'string' || !Array.isArray(entry.evidenceKinds))
      return []
    if (!entry.evidenceKinds.every((kind) => typeof kind === 'string')) return []
    return [{ id: entry.id, description: entry.description, evidenceKinds: entry.evidenceKinds as string[] }]
  })
  if (obligations.length !== raw.verificationObligations.length) return null
  const owned = raw.ownedResources as Record<string, unknown> | undefined
  const retries = raw.retryCounters as Record<string, unknown> | undefined
  if (
    !owned ||
    !Array.isArray(owned.processes) ||
    (owned.browserSession !== null && typeof owned.browserSession !== 'string')
  )
    return null
  if (!retries || typeof retries.assertion !== 'number' || typeof retries.gate !== 'number') return null
  const recovery =
    retries.recovery && typeof retries.recovery === 'object' ? (retries.recovery as Record<string, number>) : {}
  const decisions = Array.isArray(raw.gateDecisions) ? raw.gateDecisions : []
  return {
    version: 1,
    goal: raw.goal,
    state: raw.state,
    verificationObligations: obligations,
    ownedResources: {
      processes: owned.processes.filter((id): id is string => typeof id === 'string'),
      browserSession: owned.browserSession as string | null,
    },
    evidence: raw.evidence as ToolEvidence[],
    artifacts: raw.artifacts as ToolArtifact[],
    retryCounters: { assertion: retries.assertion, gate: retries.gate, recovery },
    gateDecisions: decisions as GateDecisionRecord[],
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  }
}

function copyObligation(obligation: VerificationObligation): VerificationObligation {
  return { ...obligation, evidenceKinds: [...obligation.evidenceKinds] }
}

function copyGateDecision(decision: GateDecisionRecord): GateDecisionRecord {
  return {
    ...decision,
    missingObligations: [...decision.missingObligations],
    trials: decision.trials.map((trial) => ({ ...trial })),
  }
}

function dataEffects(result: ToolResultPayload): {
  readonly steps: readonly ToolEffectStep[] | undefined
  readonly mutatesWorkspace?: boolean
} | null {
  const data = result.data
  if (!data || typeof data !== 'object') return null
  const effects = (data as { effects?: unknown }).effects
  if (!effects || typeof effects !== 'object') return null
  const record = effects as Record<string, unknown>
  if (!Array.isArray(record.images) || !Array.isArray(record.evidence) || !Array.isArray(record.artifacts)) {
    return null
  }
  const steps = Array.isArray(record.steps) ? (record.steps as ToolEffectStep[]) : undefined
  if (steps && steps.length > 0) {
    return {
      steps,
      ...(record.mutatesWorkspace === true ? { mutatesWorkspace: true } : {}),
    }
  }
  const hasFlatEffects =
    record.mutatesWorkspace === true ||
    record.images.length > 0 ||
    record.evidence.length > 0 ||
    record.artifacts.length > 0
  if (!hasFlatEffects) return null
  return {
    steps: [
      {
        ...(record.images.length > 0 ? { images: record.images as ToolEffectStep['images'] } : {}),
        ...(record.evidence.length > 0 ? { evidence: record.evidence as ToolEffectStep['evidence'] } : {}),
        ...(record.artifacts.length > 0 ? { artifacts: record.artifacts as ToolEffectStep['artifacts'] } : {}),
        ...(record.mutatesWorkspace === true ? { mutatesWorkspace: true } : {}),
      },
    ],
    ...(record.mutatesWorkspace === true ? { mutatesWorkspace: true } : {}),
  }
}

function effectStepsFor(result: ToolResultPayload): readonly ToolEffectStep[] | undefined {
  if (result.effectSteps && result.effectSteps.length > 0) return result.effectSteps
  return dataEffects(result)?.steps
}

export function artifactsMutateWorkspace(artifacts?: readonly ToolArtifact[]): boolean {
  return (artifacts ?? []).some(
    (artifact) =>
      artifact.kind !== 'url' &&
      (artifact.action === 'created' || artifact.action === 'modified' || artifact.action === 'deleted'),
  )
}

export function resultMutatesWorkspace(result: ToolResultPayload): boolean {
  if (result.mutatesWorkspace === true) return true
  if (result.isError) return false
  return artifactsMutateWorkspace(result.artifacts)
}

function acceptedEvidence(result: ToolResultPayload, mutation: boolean): readonly ToolEvidence[] {
  if (result.isError) return []
  const incoming = result.evidence ?? []
  if (!mutation) return incoming
  // An explicitly mutating call is not its own independent verification. For
  // artifact-based edits keep non-verification proof (diff hunks, child proof)
  // but never accept an exit-status emitted by the mutating call itself.
  if (result.mutatesWorkspace === true) return []
  return incoming.filter((item) => item.kind !== 'exit-status')
}

function mergeEvidence(existing: readonly ToolEvidence[], incoming: readonly ToolEvidence[]): readonly ToolEvidence[] {
  const out = [...existing]
  for (const item of incoming) {
    const duplicate = out.some((old) => old.kind === item.kind && old.summary === item.summary)
    if (!duplicate) out.push(item)
  }
  return out
}

function mergeArtifacts(existing: readonly ToolArtifact[], incoming: readonly ToolArtifact[]): readonly ToolArtifact[] {
  const out = [...existing]
  for (const item of incoming) {
    if (!out.some((old) => old.uri === item.uri && old.action === item.action)) out.push(item)
  }
  return out
}

function inferOwnedResources(resources: OwnedRunResources, result: ToolResultPayload): OwnedRunResources {
  const processes = [...resources.processes]
  let browserSession = resources.browserSession
  for (const item of result.evidence ?? []) {
    if (item.kind.startsWith('browser-')) browserSession ??= 'active'
    const detail = item.detail
    if (item.kind === 'background-process' && detail && typeof detail === 'object') {
      const id = (detail as Record<string, unknown>).id
      if (typeof id === 'string' && !processes.includes(id)) processes.push(id)
    }
  }
  return { processes, browserSession }
}

function isHarnessState(value: unknown): value is HarnessState {
  return (
    typeof value === 'string' &&
    ['PLAN', 'EXECUTE', 'OBSERVE', 'ASSERT', 'GATE', 'EMIT', 'DONE', 'QUARANTINE'].includes(value)
  )
}
