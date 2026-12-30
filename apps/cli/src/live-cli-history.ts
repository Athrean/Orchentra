import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type {
  ChatMessage,
  RewindFilePreview,
  RunState,
  SessionRecord,
  TerseMode,
  ToolCall,
  UndoFileEditResult,
  UndoFileEditsResult,
} from '@orchentra/cli-core'
import { UsageTracker, lineDiffStats, restoreRunState } from '@orchentra/cli-core'

interface FileUndoSnapshot {
  readonly path: string
  readonly existed: boolean
  readonly content: string
}

/** File contents captured before each write/edit, so the latest turn can be undone. */
export class FileUndoLog {
  private pending = new Map<string, FileUndoSnapshot>()
  private currentTurn: FileUndoSnapshot[] | null = null
  private lastTurn: FileUndoSnapshot[] = []

  clear(): void {
    this.pending.clear()
    this.currentTurn = null
    this.lastTurn = []
  }

  beginTurn(): void {
    this.pending.clear()
    this.currentTurn = []
  }

  endTurn(): void {
    this.lastTurn = this.currentTurn ?? []
    this.currentTurn = null
    this.pending.clear()
  }

  async capture(call: ToolCall, cwd: string): Promise<void> {
    if (call.name !== 'write_file' && call.name !== 'edit_file') return
    const path = toolInputPath(call.input)
    if (!path) return
    const absolutePath = resolveToolPath(cwd, path)
    if (!isWithinRoot(absolutePath, cwd)) return

    try {
      const content = await readFile(absolutePath, 'utf8')
      this.pending.set(call.id, { path: absolutePath, existed: true, content })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.pending.set(call.id, { path: absolutePath, existed: false, content: '' })
      }
    }
  }

  record(toolCallId: string, isError: boolean): void {
    const snapshot = this.pending.get(toolCallId)
    if (!snapshot) return
    this.pending.delete(toolCallId)
    if (!isError) this.currentTurn?.push(snapshot)
  }

  async undoLast(): Promise<UndoFileEditsResult> {
    const edits = this.lastTurn
    if (edits.length === 0) return { kind: 'empty' }

    const applied: UndoFileEditResult[] = []
    try {
      for (const edit of edits.slice().reverse()) {
        if (edit.existed) {
          await mkdir(dirname(edit.path), { recursive: true })
          await writeFile(edit.path, edit.content)
          applied.push({ path: edit.path, action: 'restored' })
        } else {
          await unlink(edit.path).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error
          })
          applied.push({ path: edit.path, action: 'deleted' })
        }
      }
      this.lastTurn = []
      return { kind: 'applied', files: applied }
    } catch (error) {
      return {
        kind: 'error',
        message: error instanceof Error ? error.message : String(error),
        files: applied,
      }
    }
  }

  /** What undoLast would change, as line counts against the files on disk now. */
  async previewLast(): Promise<RewindFilePreview[]> {
    const files: RewindFilePreview[] = []
    for (const edit of this.lastTurn) {
      const current = await readFile(edit.path, 'utf8').catch(() => '')
      const target = edit.existed ? edit.content : ''
      const { added, removed } = lineDiffStats(current, target)
      files.push({
        path: edit.path,
        action: edit.existed ? 'restore' : 'delete',
        linesAdded: added,
        linesRemoved: removed,
      })
    }
    return files
  }
}

/** Rebuild messages and usage from a persisted transcript. */
export function hydrateSessionRecords(
  records: readonly SessionRecord[],
  terseMode: TerseMode,
): {
  messages: ChatMessage[]
  tracker: UsageTracker
  toolCalls: number
  contextComplete: boolean
} {
  const messages: ChatMessage[] = []
  const tracker = new UsageTracker()
  let assistantText = ''
  let assistantToolCalls: ToolCall[] = []
  let toolCalls = 0
  let userMessages = 0

  const flushAssistant = (): void => {
    if (assistantText.length === 0 && assistantToolCalls.length === 0) return
    messages.push({
      role: 'assistant',
      content: assistantText,
      toolCalls: assistantToolCalls.length > 0 ? assistantToolCalls : undefined,
    })
    assistantText = ''
    assistantToolCalls = []
  }

  for (const record of records) {
    const event = record.event
    switch (event.kind) {
      case 'user_message':
        flushAssistant()
        messages.push({ role: 'user', content: event.content })
        userMessages++
        break
      case 'text':
        assistantText += event.delta
        break
      case 'tool_use':
        assistantToolCalls.push(event.call)
        toolCalls++
        break
      case 'tool_result':
        flushAssistant()
        messages.push({ role: 'tool', content: event.result.content, toolCallId: event.result.id })
        break
      case 'usage':
        tracker.record(event.turn, terseMode)
        break
      case 'compacted':
        tracker.recordCompaction(event.tokensSaved)
        break
      case 'tool_output_budgeted':
        tracker.recordToolOutputTrim(event.droppedChars)
        break
    }
  }
  flushAssistant()

  return {
    messages,
    tracker,
    toolCalls,
    contextComplete: userMessages > 0,
  }
}

/** Newest valid autonomous checkpoint in the transcript, if any. */
export function restoreLatestRunState(records: readonly SessionRecord[]): RunState | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const event = records[index]!.event
    if (event.kind !== 'run_state') continue
    const restored = restoreRunState(event.state)
    if (restored) return restored
  }
  return null
}

export function defaultVerificationObligations(): readonly RunState['verificationObligations'][number][] {
  return [
    {
      id: 'executable-verification',
      description: 'run a relevant command and collect its exit status',
      evidenceKinds: ['exit-status'],
    },
  ]
}

export function renderResumeInstruction(state: RunState): string {
  const retries = `assert=${state.retryCounters.assertion}, gate=${state.retryCounters.gate}`
  const obligations = state.verificationObligations.map((item) => item.description).join('; ')
  return `Resume autonomous objective: ${state.goal}\nCheckpoint: ${state.state}; retries ${retries}.\nRequired verification: ${obligations}\nContinue from this checkpoint; do not repeat completed destructive work.`
}

function toolInputPath(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const path = (input as { path?: unknown }).path
  return typeof path === 'string' && path.length > 0 ? path : null
}

function resolveToolPath(cwd: string, path: string): string {
  return resolve(cwd, path)
}

function isWithinRoot(path: string, root: string): boolean {
  const normalizedRoot = resolve(root)
  const normalizedPath = resolve(path)
  const rootWithSlash = normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`
  return normalizedPath === normalizedRoot || normalizedPath.startsWith(rootWithSlash)
}
