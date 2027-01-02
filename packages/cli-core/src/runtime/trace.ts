import { mkdir, appendFile, writeFile, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { RuntimeEvent, UsageTotals, DoneReason, ToolCall, ToolArtifact } from './events'
import type { ImageContent } from './image'
import type { ChatMessage } from './provider'
import type { QuirkKind } from './quirks'
import type { ConsoleErrorEntry, FailedRequestEntry } from './browser'
import type { GateDecisionRecord } from './run-state'
import type { ExecutionProfile } from './execution-profile'
import { redactSecrets } from '../memory/failure-signature'
import type { OptimizationMetrics } from './optimization'
import { runMigrations } from './migrations'

/** Browser session summary for the manifest — populated once browser ops run. */
export interface BrowserStateSummary {
  /** Last URL the run navigated to; null when nothing navigated. */
  lastUrl: string | null
  navigations: number
}

/** A command whose exit status the run recorded (test/typecheck/repro runs). */
export interface TestResultEntry {
  command: string
  exitCode: number
  passed: boolean
}

/**
 * Trace-only checkpoint of the exact provider-bound transcript at run end.
 *
 * Replaying streamed events is useful for older traces and live consumers,
 * but it cannot recover prior-turn context, signed thinking blocks, or the
 * trimmed copy of an oversized tool result exactly. This final checkpoint is
 * therefore the authoritative reconstruction record. It is written to the
 * trace only; it is not emitted to the UI or duplicated in the session log.
 */
export interface TranscriptSnapshotEvent {
  kind: 'transcript_snapshot'
  messages: ChatMessage[]
}

export type TraceEvent = RuntimeEvent | TranscriptSnapshotEvent

/**
 * Per-run trace: every runtime event plus trace-only checkpoints appended as JSONL while the run streams,
 * plus a manifest written when the run finishes. The trace is the audit
 * surface — a run must be reconstructable from it alone (M1 exit criterion,
 * proven by {@link reconstructTranscript}), and the manifest is where honest
 * accounting (usage split, cost, quirk counters) becomes visible per task.
 *
 * Fields the harness cannot produce yet are typed `null` — a stub is an
 * explicit "not yet", never fabricated data: browser fields land with M2,
 * gate decisions with M4, grader results with M3, and retries when the
 * provider clients start surfacing retry counts.
 */

export interface TraceManifest {
  /** Absent on pre-SG5 manifests; readers normalize through parseTraceManifest. */
  schemaVersion?: 2
  optimization?: OptimizationMetrics | null
  traceId: string
  sessionId: string
  /** The user message that started the run. */
  task: string
  model: string
  /** Provider backend name; null when the host did not identify it. */
  provider: string | null
  /** Harness (CLI) version; null when the host did not supply it. */
  harnessVersion: string | null
  /** Inference architecture used for this run. */
  executionProfile: ExecutionProfile
  /** sha256 (first 12 hex chars) of the static system prompt. */
  systemPromptVersion: string
  /** Independent hashes keep cache/trust partition changes attributable. */
  promptPartitionHashes: {
    static: string
    trustedDynamic: string
    untrustedReference: string
  }
  /** sha256 (first 12 hex chars) of the advertised tool schemas JSON. */
  toolDefinitionsHash: string
  startedAt: string
  endedAt: string
  /** Wall-clock run duration; 0 when timestamps are not parseable. */
  latencyMs: number
  doneReason: DoneReason
  steps: number
  usage: UsageTotals
  billedTokens: number
  cachedTokens: number
  /** Undefined when the model has no published pricing. */
  estimatedCostUsd: number | undefined
  /** Provider-visible context size (input + cache tokens) per model call. */
  contextSizeCurve: number[]
  modelCallLatenciesMs: number[]
  /** Classified retry counts — not instrumented yet. */
  retries: null
  loopDetections: number
  compactions: { droppedMessageCount: number; tokensSaved: number }[]
  /** Trace ids of sub-agent runs spawned by this run (their own trace dirs). */
  subAgentTraceIds: string[]
  /** File/directory artifacts reported by tool results, deduped. */
  filesChanged: ToolArtifact[]
  quirks: Record<string, Partial<Record<QuirkKind, number>>>
  eventCounts: Record<string, number>
  /**
   * M2 browser evidence. `null` means no browser op ran; once one does,
   * console/network carry `[]` (browser ran, clean) vs a populated list. Test
   * results are the exit-status commands the run executed.
   */
  browserState: BrowserStateSummary | null
  screenshots: string[] | null
  consoleErrors: ConsoleErrorEntry[] | null
  networkFailures: FailedRequestEntry[] | null
  testResults: TestResultEntry[] | null
  /** M4 completion decisions; null only for a non-verifiable run. */
  gateDecisions: readonly GateDecisionRecord[] | null
  /** M3 placeholder — no eval grader exists yet. */
  graderResult: null
  /** doneReason when the run did not end cleanly; null on 'stop'. */
  failureCategory: string | null
}

export function parseTraceManifest(value: unknown): TraceManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid trace manifest')
  const migrated = runMigrations<TraceManifest>(value as Record<string, unknown>, {
    current: 2,
    versionKey: 'schemaVersion',
    migrations: { 1: (old) => ({ ...old, optimization: null }) },
  })
  if (typeof migrated.traceId !== 'string' || !migrated.usage || typeof migrated.usage !== 'object') {
    throw new Error('invalid trace manifest identity or usage')
  }
  return migrated
}

export interface TraceSink {
  append(event: TraceEvent): void | Promise<void>
  finalize(manifest: TraceManifest): void | Promise<void>
}

/**
 * One directory per run under `.orchentra/traces/<run-id>/` holds `events.jsonl` (the full
 * stream, append-only — traces escape the 256KB session rotation by design),
 * `manifest.json` (the run record), and `artifacts/` (screenshots, dumps,
 * diffs; populated from M2 on). The run id is the trace id.
 */
export function traceDir(cwd: string, traceId: string): string {
  return join(cwd, '.orchentra', 'traces', traceId)
}

export function traceEventsPath(cwd: string, traceId: string): string {
  return join(traceDir(cwd, traceId), 'events.jsonl')
}

export function traceManifestPath(cwd: string, traceId: string): string {
  return join(traceDir(cwd, traceId), 'manifest.json')
}

export function traceArtifactsDir(cwd: string, traceId: string): string {
  return join(traceDir(cwd, traceId), 'artifacts')
}

export class FileTraceSink implements TraceSink {
  private dirReady = false
  private sequence = 0
  private pending: Promise<void> = Promise.resolve()

  constructor(
    private readonly cwd: string,
    private readonly traceId: string,
  ) {}

  append(event: TraceEvent): Promise<void> {
    const stamped = { ...event, traceVersion: 2, sequence: ++this.sequence, traceId: this.traceId }
    const line = JSON.stringify(redactTraceEvent(stamped))
    this.pending = this.pending.then(async () => {
      const path = traceEventsPath(this.cwd, this.traceId)
      if (!this.dirReady) {
        await mkdir(dirname(path), { recursive: true })
        this.dirReady = true
      }
      await appendFile(path, `${line}\n`, 'utf8')
    })
    return this.pending
  }

  async finalize(manifest: TraceManifest): Promise<void> {
    await this.pending
    const path = traceManifestPath(this.cwd, this.traceId)
    if (!this.dirReady) {
      await mkdir(dirname(path), { recursive: true })
      this.dirReady = true
    }
    // The artifacts directory is part of the documented layout even while
    // nothing writes into it yet — an empty dir means "no artifacts", which
    // is distinct from "layout not yet migrated".
    await mkdir(traceArtifactsDir(this.cwd, this.traceId), { recursive: true })
    await writeFile(
      `${path}.tmp`,
      `${JSON.stringify(redactPersistedData({ ...manifest, schemaVersion: 2, optimization: manifest.optimization ?? null }), null, 2)}\n`,
      'utf8',
    )
    await rename(`${path}.tmp`, path)
  }
}

/** Redact strings and secret-shaped object fields immediately before disk I/O. */
export function redactPersistedData(value: unknown, key?: string): unknown {
  if (key && isSensitiveKey(key)) return '<REDACTED>'
  if (typeof value === 'string') return redactSecrets(value)
  if (Array.isArray(value)) return value.map((item) => redactPersistedData(item))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([entryKey, entryValue]) => [
        entryKey,
        redactPersistedData(entryValue, entryKey),
      ]),
    )
  }
  return value
}

/**
 * Redacts an event for disk, then puts back the base64 of its image
 * attachments: secret patterns can match it by chance and corrupt the image.
 * Only these known fields are exempt, never look-alike objects elsewhere.
 */
function redactTraceEvent(event: TraceEvent): unknown {
  const safe = redactPersistedData(event) as TraceEvent
  if (event.kind === 'user_message') {
    keepImageData(event, safe)
  } else if (event.kind === 'tool_result' && safe.kind === 'tool_result') {
    keepImageData(event.result, safe.result)
  } else if (event.kind === 'transcript_snapshot' && safe.kind === 'transcript_snapshot') {
    event.messages.forEach((message, i) => keepImageData(message, safe.messages[i]!))
  }
  return safe
}

function keepImageData(source: object, redacted: object): void {
  const { images } = source as { images?: unknown }
  if (!Array.isArray(images)) return
  const safe = (redacted as { images: Record<string, unknown>[] }).images
  images.forEach((image, i) => {
    if (isImage(image)) {
      safe[i]!.data = image.data
    }
  })
}

function isImage(value: unknown): value is ImageContent {
  const { mediaType, data } = (value ?? {}) as Partial<ImageContent>
  return (
    typeof mediaType === 'string' &&
    /^image\/(png|jpeg|webp|gif)$/.test(mediaType) &&
    typeof data === 'string' &&
    data.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(data)
  )
}

/** Persisted JSON is untrusted: keeps well-formed images, omitting the field when none remain. */
export function imageField(images: unknown): { images?: ImageContent[] } {
  const valid = Array.isArray(images) ? images.filter(isImage) : []
  return valid.length > 0 ? { images: valid } : {}
}

function withValidImages(message: ChatMessage): ChatMessage {
  if (!('images' in message)) return message
  const { images, ...rest } = message
  return { ...rest, ...imageField(images) }
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
  const parts = normalized.split(/[^a-z0-9]+/).filter(Boolean)
  const tail = parts[parts.length - 1]
  return (
    tail === 'key' ||
    tail === 'token' ||
    tail === 'secret' ||
    tail === 'password' ||
    tail === 'passwd' ||
    tail === 'pwd' ||
    tail === 'authorization' ||
    tail === 'cookie' ||
    tail === 'credential' ||
    tail === 'credentials'
  )
}

/**
 * Rebuild the run's message transcript from its trace events alone — the
 * proof behind "a full run is reconstructable from its trace". Mirrors the
 * runtime's own transcript assembly: streamed text becomes the assistant
 * message, tool_use events its tool calls, tool_result events the tool
 * messages, and a compacted event replays the same splice the runtime made.
 */
export function reconstructTranscript(events: readonly TraceEvent[]): ChatMessage[] {
  // New traces carry an exact terminal checkpoint. Prefer it over inferred
  // replay so prior context, thinking signatures, and provider-bound trimmed
  // tool content survive a cold reconstruction byte-for-byte.
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!
    if (event.kind === 'transcript_snapshot') return event.messages.map(withValidImages)
  }

  const messages: ChatMessage[] = []
  let text = ''
  let toolCalls: ToolCall[] = []

  const flushAssistant = (): void => {
    if (text.length > 0 || toolCalls.length > 0) {
      messages.push({
        role: 'assistant',
        content: text,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      })
      text = ''
      toolCalls = []
    }
  }

  for (const ev of events) {
    if (ev.kind === 'user_message') {
      flushAssistant()
      const { images } = ev as { images?: unknown }
      messages.push({ role: 'user', content: ev.content, ...imageField(images) })
    } else if (ev.kind === 'text') {
      text += ev.delta
    } else if (ev.kind === 'tool_use') {
      toolCalls.push(ev.call)
    } else if (ev.kind === 'tool_result') {
      flushAssistant()
      const { id, content, images } = ev.result
      messages.push({ role: 'tool', content, toolCallId: id, ...imageField(images) })
    } else if (ev.kind === 'compacted') {
      flushAssistant()
      messages.splice(0, ev.droppedMessageCount, {
        role: 'user',
        content: `[context-compacted] earlier turns summarized:\n${ev.summary}`,
      })
    }
  }
  flushAssistant()
  return messages
}
