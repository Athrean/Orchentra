/** Cap used when the host sets none, about 6k tokens. An explicit 0 turns trimming off. */
export const DEFAULT_TOOL_OUTPUT_BUDGET_CHARS = 24_000

export interface ToolOutputBudgetResult {
  /** What to send to the provider — trimmed when over budget, else the original. */
  content: string
  trimmed: boolean
  originalChars: number
  keptChars: number
}

// Cap an oversized tool result before it enters the provider-bound message so a
// huge output doesn't burn input tokens every later turn. Keeps head + tail
// (errors/summaries cluster at the ends) with a visible marker; the full result
// still flows to the display + session log, so nothing is lost.
//
// A failed command gives most of its budget to the tail: bash puts stderr last, and
// stack traces and test summaries end the output. Its tail is cut at the exact
// budget, since snapping to a newline can drop the end of a long error line.
//
// Char budget is a ~chars/4 token proxy — swap in a real tokenizer only if
// attribution accuracy ever matters more than the zero-dep simplicity.
export function budgetToolOutput(
  content: string,
  maxChars: number,
  recoveryPath?: string,
  failed = false,
): ToolOutputBudgetResult {
  const originalChars = content.length
  if (maxChars <= 0 || originalChars <= maxChars) {
    return { content, trimmed: false, originalChars, keptChars: originalChars }
  }
  const headChars = Math.ceil(maxChars / (failed ? 4 : 2))
  const tailChars = maxChars - headChars
  const headEnd = headCut(content, headChars)
  const tailIdeal = originalChars - tailChars
  const tailStart = failed ? safeTailStart(content, tailIdeal) : tailCut(content, tailIdeal)
  const head = content.slice(0, headEnd)
  const tail = content.slice(tailStart)
  const dropped = originalChars - head.length - tail.length
  let totalLines = 1
  for (let i = content.indexOf('\n'); i >= 0; i = content.indexOf('\n', i + 1)) totalLines++
  const marker = recoveryPath
    ? `\n… [${dropped} chars across ${totalLines} lines trimmed by tool-output budget — next_step: read_file(offset, limit) on ${recoveryPath} or grep it for the full result] …\n`
    : `\n… [${dropped} chars across ${totalLines} lines trimmed by tool-output budget — full result in session log] …\n`
  return {
    content: head + marker + tail,
    trimmed: true,
    originalChars,
    keptChars: maxChars,
  }
}

function headCut(content: string, ideal: number): number {
  if (ideal <= 0) return 0
  if (ideal >= content.length) return content.length
  const newline = content.lastIndexOf('\n', ideal)
  // A short exit-code header alone would hide the start of a long diagnostic.
  if (newline >= ideal / 2) return newline
  return safeHeadEnd(content, ideal)
}

function tailCut(content: string, ideal: number): number {
  if (ideal <= 0) return 0
  if (ideal >= content.length) return content.length
  if (content[ideal - 1] === '\n') return ideal
  const newline = content.indexOf('\n', ideal)
  // Snapping past one very long line would throw away most of the tail.
  const nearby = newline - ideal <= (content.length - ideal) / 2
  if (newline >= 0 && newline < content.length - 1 && nearby) return newline + 1
  return safeTailStart(content, ideal)
}

function safeHeadEnd(content: string, cut: number): number {
  if (cut <= 0) return 0
  const last = content.charCodeAt(cut - 1)
  // Do not leave a lone high surrogate at the end of the head slice.
  return last >= 0xd800 && last <= 0xdbff ? cut - 1 : cut
}

function safeTailStart(content: string, start: number): number {
  if (start >= content.length) return content.length
  const first = content.charCodeAt(start)
  // Do not start the tail slice on a lone low surrogate.
  return first >= 0xdc00 && first <= 0xdfff ? start + 1 : start
}
