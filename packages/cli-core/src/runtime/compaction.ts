import type { ChatMessage } from './provider'
import { maskStaleToolResults, toolInputHint } from './summary-compression'

export interface CompactionInput {
  messages: ChatMessage[]
  contextWindowTokens: number
  thresholdRatio: number
  keepRecent: number
  estimator?: TokenEstimator
}

export interface CompactionResult {
  messages: ChatMessage[]
  summary: string
  tokensSaved: number
  droppedCount: number
  compacted: boolean
}

export type TokenEstimator = (text: string) => number

/**
 * Turns a bounded digest of the dropped turns into a concise prose summary.
 * Injected (never imported) so `compaction.ts` stays provider-agnostic and the
 * runtime supplies a real LLM-backed one; it must resolve to a string and may
 * reject — callers fall back to the deterministic summary on any failure.
 */
export type LlmSummarizer = (digest: string) => Promise<string>

// Bounds keep the summarization pass cheap and the resulting prefix small.
// MAX_DIGEST_CHARS caps what we send to the model; MAX_SUMMARY_CHARS caps what
// we splice back into history so a chatty model can't re-inflate the context.
const MAX_DIGEST_CHARS = 6000
const MAX_SUMMARY_CHARS = 2000
// Fixed conservative estimate per image block; base64 bytes are not tokens.
const IMAGE_TOKEN_ESTIMATE = 1000
// When pair-safe walkback reaches index 0 (short history dominated by a huge
// tool result) fall back to trimming oversized tool bodies in place.
const MIN_INPLACE_TOOL_CHARS = 200
const MAX_INPLACE_TOOL_CHARS = 2000
// Room for saved-image paths in the omission notice, newest first.
const MAX_NOTICE_PATH_CHARS = 800
const OMISSION_NOTICE = /^(\d+) image\(s\) omitted from compacted history(?:; saved files: (.+))?$/gm
const SAVED_PATH = /\bsaved (?:to|at|as) ([^\r\n]+?)(?: \(\d+ bytes\)|[.,;]?$)/gm

export function shouldCompact(
  messages: ChatMessage[],
  contextWindowTokens: number,
  thresholdRatio: number,
  estimator: TokenEstimator = defaultEstimator,
): boolean {
  const used = estimateMessagesTokens(messages, estimator)
  return used >= Math.floor(contextWindowTokens * thresholdRatio)
}

export function compact(input: CompactionInput): CompactionResult {
  const plan = planCompaction(input)
  if (!plan) return noop(input)
  if (plan.kind === 'trim') return finalizeTrim(input, plan)
  return finalize(input, plan, summarize(plan.dropped))
}

/**
 * Like {@link compact}, but runs a bounded LLM-summarization pass over the
 * dropped turns for a higher-fidelity summary. The retained (live-zone) recent
 * messages are never rewritten or reordered, and the summary is produced once
 * per compaction event, so this keeps the prefix-cache guarantee that
 * `compact` has. Falls back to the deterministic summary when no summarizer is
 * supplied or the call fails/returns blank.
 */
export async function compactWithSummary(
  input: CompactionInput,
  summarizer?: LlmSummarizer,
): Promise<CompactionResult> {
  const plan = planCompaction(input)
  if (!plan) return noop(input)
  if (plan.kind === 'trim') return finalizeTrim(input, plan)
  return finalize(input, plan, await resolveSummary(plan, summarizer))
}

interface DropPlan {
  kind: 'drop'
  dropped: ChatMessage[]
  digestMessages: ChatMessage[]
  recent: ChatMessage[]
}

type CompactionPlan = DropPlan | { kind: 'trim'; messages: ChatMessage[]; trimmedCount: number }

function planCompaction(input: CompactionInput): CompactionPlan | null {
  const keep = Math.max(0, input.keepRecent)
  if (input.messages.length <= keep) return null
  let dropIndex = input.messages.length - keep
  // Pair-safe boundary: the retained window must never open on tool results
  // whose owning assistant tool-call turn was dropped — providers reject the
  // orphaned tool_result. Walk back to keep the whole pair group; keeping
  // more is always safe, dropping the results instead would orphan the
  // assistant's dangling tool calls.
  while (dropIndex > 0 && input.messages[dropIndex]?.role === 'tool') {
    dropIndex--
  }
  if (dropIndex <= 0) return planInPlaceTrim(input)
  // Explicit compaction can run below threshold. Only rewrite observations
  // under pressure, leaving room for more turns before the next rewrite.
  const { messages, contextWindowTokens, thresholdRatio, estimator } = input
  const masked = shouldCompact(messages, contextWindowTokens, thresholdRatio, estimator)
    ? maskStaleToolResults(messages, dropIndex)
    : null
  if (masked && !shouldCompact(masked.messages, contextWindowTokens, thresholdRatio * 0.8, estimator)) {
    return { kind: 'trim', ...masked }
  }
  const dropped = messages.slice(0, dropIndex)
  return {
    kind: 'drop',
    dropped,
    // Keep buried diagnostics in the LLM digest and raw excerpts in the fallback.
    digestMessages: masked ? masked.messages.slice(0, dropIndex) : dropped,
    recent: messages.slice(dropIndex),
  }
}

function planInPlaceTrim(input: CompactionInput): CompactionPlan | null {
  const cap = inPlaceToolCharCap(input)
  let trimmedCount = 0
  const messages = input.messages.map((m) => {
    if (m.role !== 'tool' || m.content.length <= cap) return m
    const content = trimToolResultInPlace(m.content, cap)
    if (content.length >= m.content.length) return m
    trimmedCount++
    return { ...m, content }
  })
  if (trimmedCount === 0) return null
  return { kind: 'trim', messages, trimmedCount }
}

function inPlaceToolCharCap(input: CompactionInput): number {
  const targetTokens = Math.floor(input.contextWindowTokens * input.thresholdRatio)
  return Math.min(MAX_INPLACE_TOOL_CHARS, Math.max(MIN_INPLACE_TOOL_CHARS, targetTokens))
}

function trimToolResultInPlace(content: string, cap: number): string {
  const marker = `\n… [context-compacted] tool result trimmed from ${content.length} chars to fit the retained window …\n`
  const keep = Math.max(cap - marker.length, 20)
  const headChars = Math.ceil(keep / 2)
  const tailChars = keep - headChars
  return content.slice(0, headChars) + marker + content.slice(content.length - tailChars)
}

function finalize(input: CompactionInput, plan: DropPlan, summary: string): CompactionResult {
  const estimate = input.estimator ?? defaultEstimator
  const before = estimateMessagesTokens(input.messages, estimate)
  const summaryMsg: ChatMessage = {
    role: 'user',
    content: `[context-compacted] earlier turns summarized:\n${summary}`,
  }
  const next = [summaryMsg, ...plan.recent]
  const after = estimateMessagesTokens(next, estimate)
  return {
    messages: next,
    summary,
    tokensSaved: Math.max(0, before - after),
    droppedCount: plan.dropped.length,
    compacted: true,
  }
}

function finalizeTrim(input: CompactionInput, plan: CompactionPlan & { kind: 'trim' }): CompactionResult {
  const estimate = input.estimator ?? defaultEstimator
  const before = estimateMessagesTokens(input.messages, estimate)
  const after = estimateMessagesTokens(plan.messages, estimate)
  return {
    messages: plan.messages,
    summary: `[context-compacted] trimmed ${plan.trimmedCount} oversized tool result(s) in place`,
    tokensSaved: Math.max(0, before - after),
    droppedCount: 0,
    compacted: true,
  }
}

function noop(input: CompactionInput): CompactionResult {
  return { messages: input.messages, summary: '', tokensSaved: 0, droppedCount: 0, compacted: false }
}

async function resolveSummary({ dropped, digestMessages }: DropPlan, summarizer?: LlmSummarizer): Promise<string> {
  const deterministic = summarize(dropped)
  if (!summarizer) return deterministic
  try {
    const notice = imageOmissionNotice(dropped)
    const llm = (await summarizer(buildDigest(digestMessages, notice))).trim()
    if (!llm) return deterministic
    // The model may drop or reword the notice, so it is appended verbatim.
    return notice ? appendNotice(llm, notice) : clip(llm, MAX_SUMMARY_CHARS)
  } catch {
    return deterministic
  }
}

/** Clips the body, never the notice, so both fit the summary budget. */
function appendNotice(body: string, notice: string): string {
  // Two spare chars: the joining newline and the ellipsis `clip` adds.
  return [clip(body, MAX_SUMMARY_CHARS - notice.length - 2), notice].filter(Boolean).join('\n')
}

/**
 * One line accounting for the images lost with the dropped turns, including
 * those an earlier compaction already recorded in its summary message.
 */
function imageOmissionNotice(dropped: ChatMessage[]): string {
  let count = 0
  const paths = new Set<string>()
  for (const m of dropped) {
    if (m.role === 'user' && m.content.startsWith('[context-compacted]')) {
      const earlier = Array.from(m.content.matchAll(OMISSION_NOTICE)).pop()
      count += Number(earlier?.[1] ?? 0)
      for (const path of earlier?.[2]?.split(', ') ?? []) paths.add(path)
    }
    if (!m.images?.length) continue
    count += m.images.length
    for (const match of Array.from(m.content.matchAll(SAVED_PATH))) paths.add(match[1]!)
  }
  if (count === 0) return ''
  // Only whole paths: a truncated one points nowhere.
  let saved = ''
  for (const path of Array.from(paths).reverse()) {
    const next = saved ? `${path}, ${saved}` : path
    if (next.length <= MAX_NOTICE_PATH_CHARS) saved = next
  }
  return `${count} image(s) omitted from compacted history${saved ? `; saved files: ${saved}` : ''}`
}

function buildDigest(messages: ChatMessage[], notice: string): string {
  const lines: string[] = []
  for (const m of messages) {
    const body = m.content.trim() || toolCallLabel(m)
    if (!body) continue
    lines.push(`${m.role}: ${body}`)
  }
  const full = lines.join('\n')
  // The notice's room is reserved up front, so clipping never reaches it.
  const suffix = notice ? `\n${notice}` : ''
  const max = MAX_DIGEST_CHARS - suffix.length
  if (full.length <= max) return full + suffix
  // Keep the head (goal/spec) and the newest tail (latest discoveries, edits,
  // failures) rather than truncating forward and losing the recent work.
  const marker = '\n… [earlier dropped turns elided] …\n'
  const budget = Math.max(0, max - marker.length)
  const headBudget = Math.floor(budget * 0.4)
  const tailBudget = budget - headBudget
  const head = clipDigestHead(full, headBudget)
  const tail = clipDigestTail(full, tailBudget)
  return `${head}${marker}${tail}${suffix}`
}

function clipDigestHead(text: string, max: number): string {
  if (text.length <= max) return text
  const newline = text.lastIndexOf('\n', max)
  const cut = newline > 0 ? newline : max
  return text.slice(0, cut)
}

function clipDigestTail(text: string, max: number): string {
  if (text.length <= max) return text
  const ideal = text.length - max
  const newline = text.indexOf('\n', ideal)
  const start = newline >= 0 && newline < text.length - 1 ? newline + 1 : ideal
  return text.slice(start)
}

function toolCallLabel(m: ChatMessage): string {
  if (m.role === 'assistant' && m.toolCalls?.length) {
    return `called ${m.toolCalls.map((t) => t.name).join(', ')}`
  }
  if (m.role === 'tool') return `tool result ${m.toolCallId ?? '?'}`
  return ''
}

function summarize(messages: ChatMessage[]): string {
  const toolNames = new Map<string, string>()
  const toolCalls: string[] = []
  const toolResults: string[] = []
  const userSnippets: string[] = []
  const assistantSnippets: string[] = []
  for (const m of messages) {
    if (m.role === 'user') {
      const text = m.content.trim()
      if (text) userSnippets.push(clip(text, 200))
    } else if (m.role === 'assistant') {
      const text = m.content.trim()
      if (text) assistantSnippets.push(clip(text, 200))
      for (const t of m.toolCalls ?? []) {
        toolNames.set(t.id, t.name)
        const hint = toolInputHint(t)
        toolCalls.push(`${t.name}[${t.id}]${hint ? ` ${hint}` : ''}`)
      }
    } else if (m.role === 'tool') {
      const id = m.toolCallId ?? '?'
      const name = toolNames.get(id) ?? 'tool'
      const body = clip(m.content.trim().replace(/\s+/g, ' '), 160)
      toolCalls.push(`${name}[${id}]`)
      toolResults.push(`${name}[${id}]: ${body || 'ok'}`)
    }
  }
  const parts: string[] = []
  if (userSnippets.length > 0) parts.push(`user asks: ${userSnippets.join(' | ')}`)
  if (assistantSnippets.length > 0) parts.push(`assistant replied: ${assistantSnippets.join(' | ')}`)
  if (toolCalls.length > 0) parts.push(`tool calls: ${toolCalls.join(', ')}`)
  if (toolResults.length > 0) parts.push(`tool results: ${toolResults.join(' | ')}`)
  const notice = imageOmissionNotice(messages)
  return notice ? appendNotice(parts.join('\n'), notice) : parts.join('\n')
}

function clip(s: string, max: number): string {
  if (s.length <= max) return s
  return `${s.slice(0, max)}…`
}

export function estimateMessagesTokens(messages: ChatMessage[], estimator: TokenEstimator = defaultEstimator): number {
  let total = 0
  for (const m of messages) {
    total += estimator(m.content) + 4
    if (m.toolCalls?.length) total += estimator(serializeToolCalls(m.toolCalls))
    if (m.images?.length) total += m.images.length * IMAGE_TOKEN_ESTIMATE
  }
  return total
}

function serializeToolCalls(toolCalls: NonNullable<ChatMessage['toolCalls']>): string {
  try {
    return JSON.stringify(toolCalls) ?? ''
  } catch {
    return toolCalls.map((t) => `${t.name}:${String(t.input)}`).join('\n')
  }
}

export function defaultEstimator(text: string): number {
  return Math.ceil(text.length / 4)
}
