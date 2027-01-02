import type { PermissionMode, TerseMode } from '@orchentra/cli-core'
import { emptyUsage } from '@orchentra/cli-core'
import { pickVerb } from './components/loading-verbs'
import { findAdjacentMatch, findLatestMatch } from './input/history-search'
import { PERMISSION_MODE_CYCLE, type SuggestionState, type TranscriptRow, type TuiAction, type TuiState } from './types'

export const HISTORY_CAP = 5000

export function initialState(args: {
  model: string
  mode: PermissionMode
  terseMode?: TerseMode
  history?: readonly string[]
}): TuiState {
  return {
    buffer: '',
    cursor: 0,
    killRing: '',
    draft: '',
    historyIndex: -1,
    history: args.history ?? [],
    historySearch: null,
    queued: [],
    suggestions: emptySuggestions(),
    transcript: [],
    turn: { state: 'idle', startedAt: null, tokens: emptyUsage(), verb: null },
    mode: args.mode,
    terseMode: args.terseMode ?? 'off',
    model: args.model,
    pastes: {},
    exitHintUntil: null,
    exitHintKey: null,
    streamingRowId: null,
    screenGeneration: 0,
    activeCard: null,
    activeFlow: null,
  }
}

export function emptySuggestions(): SuggestionState {
  return { open: false, trigger: null, query: '', items: [], selected: 0, anchorStart: 0 }
}

export function reducer(state: TuiState, action: TuiAction): TuiState {
  switch (action.type) {
    case 'buffer/set':
      return { ...state, buffer: action.buffer, cursor: clampCursor(action.cursor, action.buffer) }

    case 'buffer/kill':
      // Stash the removed text so ctrl+y can bring it back; an empty kill (e.g.
      // ctrl+w at column 0) leaves the existing kill-ring untouched.
      return {
        ...state,
        buffer: action.buffer,
        cursor: clampCursor(action.cursor, action.buffer),
        killRing: action.killed.length > 0 ? action.killed : state.killRing,
      }

    case 'buffer/yank': {
      if (state.killRing.length === 0) return state
      const buffer = state.buffer.slice(0, state.cursor) + state.killRing + state.buffer.slice(state.cursor)
      return { ...state, buffer, cursor: state.cursor + state.killRing.length }
    }

    case 'history/load':
      return { ...state, history: action.entries.slice(-HISTORY_CAP) }

    case 'history/prev': {
      if (state.history.length === 0) return state
      const nextIndex = Math.min(state.historyIndex + 1, state.history.length - 1)
      if (nextIndex === state.historyIndex) return state
      const draft = state.historyIndex === -1 ? state.buffer : state.draft
      const next = state.history[state.history.length - 1 - nextIndex] ?? ''
      return { ...state, historyIndex: nextIndex, draft, buffer: next, cursor: next.length }
    }

    case 'history/next': {
      if (state.historyIndex === -1) return state
      const nextIndex = state.historyIndex - 1
      if (nextIndex === -1) {
        return { ...state, historyIndex: -1, buffer: state.draft, cursor: state.draft.length }
      }
      const next = state.history[state.history.length - 1 - nextIndex] ?? ''
      return { ...state, historyIndex: nextIndex, buffer: next, cursor: next.length }
    }

    case 'history/append': {
      const trimmed = action.text.trim()
      if (trimmed.length === 0) return state
      const last = state.history[state.history.length - 1]
      if (last === trimmed) return state
      const merged = [...state.history, trimmed]
      const trimmedHistory = merged.length > HISTORY_CAP ? merged.slice(merged.length - HISTORY_CAP) : merged
      return { ...state, history: trimmedHistory }
    }

    case 'history-search/open':
      // Opening closes any open suggestion popup so the search prompt owns the
      // input row alone.
      return { ...state, historySearch: { query: '', matchIndex: null }, suggestions: emptySuggestions() }

    case 'history-search/set-query': {
      const matchIndex = findLatestMatch(state.history, action.query)
      return { ...state, historySearch: { query: action.query, matchIndex } }
    }

    case 'history-search/cycle': {
      const search = state.historySearch
      if (!search || search.matchIndex === null) return state
      const next = findAdjacentMatch(state.history, search.query, search.matchIndex, action.direction)
      if (next === search.matchIndex) return state
      return { ...state, historySearch: { ...search, matchIndex: next } }
    }

    case 'history-search/accept': {
      const search = state.historySearch
      if (!search || search.matchIndex === null) {
        // No match to accept — just dismiss, leaving the buffer as it was.
        return { ...state, historySearch: null }
      }
      const chosen = state.history[search.matchIndex] ?? ''
      return { ...state, historySearch: null, historyIndex: -1, buffer: chosen, cursor: chosen.length }
    }

    case 'history-search/cancel':
      return { ...state, historySearch: null }

    case 'queue/enqueue': {
      const trimmed = action.text.trim()
      if (trimmed.length === 0) return state
      return { ...state, queued: [...state.queued, trimmed] }
    }

    case 'queue/shift': {
      if (state.queued.length === 0) return state
      return { ...state, queued: state.queued.slice(1) }
    }

    case 'queue/recall-last': {
      if (state.queued.length === 0) return state
      const last = state.queued[state.queued.length - 1]
      return { ...state, queued: state.queued.slice(0, -1), buffer: last, cursor: last.length }
    }

    case 'suggestions/set':
      return { ...state, suggestions: action.state }

    case 'suggestions/close':
      return { ...state, suggestions: emptySuggestions() }

    case 'suggestions/move': {
      if (!state.suggestions.open || state.suggestions.items.length === 0) return state
      const len = state.suggestions.items.length
      const next = (state.suggestions.selected + action.delta + len) % len
      return { ...state, suggestions: { ...state.suggestions, selected: next } }
    }

    case 'transcript/push':
      return { ...state, transcript: [...state.transcript, action.row] }

    case 'transcript/system-update': {
      const next = state.transcript.map((row) => {
        if (row.id !== action.id || row.kind !== 'system') return row
        return { ...row, pending: false, text: action.text, tone: action.tone ?? row.tone }
      })
      return { ...state, transcript: next }
    }

    case 'transcript/clear':
      return { ...state, transcript: [], streamingRowId: null, screenGeneration: state.screenGeneration + 1 }

    case 'session/clear-visible': {
      const transcript: TranscriptRow[] = action.note
        ? [{ kind: 'system', id: action.noteId, text: action.note, tone: 'info' }]
        : []
      return {
        ...state,
        buffer: '',
        cursor: 0,
        draft: '',
        historyIndex: -1,
        historySearch: null,
        queued: [],
        suggestions: emptySuggestions(),
        transcript,
        pastes: {},
        exitHintUntil: null,
        exitHintKey: null,
        streamingRowId: null,
        screenGeneration: state.screenGeneration + 1,
        activeCard: null,
        activeFlow: null,
      }
    }

    case 'transcript/stream-begin': {
      const row: TranscriptRow = { kind: 'assistant', id: action.rowId, text: '' }
      return { ...state, transcript: [...state.transcript, row], streamingRowId: action.rowId }
    }

    case 'transcript/stream-append':
      return appendDelta(state, 'assistant', action.rowId, action.delta)

    case 'transcript/stream-end':
      return { ...state, streamingRowId: null }

    case 'transcript/system-stream-begin': {
      const row: TranscriptRow = { kind: 'stream', id: action.rowId, text: '', label: action.label }
      return { ...state, transcript: [...state.transcript, row], streamingRowId: action.rowId }
    }

    case 'transcript/system-stream-append':
      return appendDelta(state, 'stream', action.rowId, action.delta)

    case 'transcript/system-stream-end':
      return { ...state, streamingRowId: null }

    case 'transcript/reasoning-begin': {
      const row: TranscriptRow = {
        kind: 'reasoning',
        id: action.rowId,
        text: '',
        startedAt: action.startedAt,
        endedAt: null,
        expanded: false,
      }
      return { ...state, transcript: [...state.transcript, row], streamingRowId: action.rowId }
    }

    case 'transcript/reasoning-append':
      return appendDelta(state, 'reasoning', action.rowId, action.delta)

    case 'transcript/reasoning-end': {
      const next = state.transcript.map((row) => {
        if (row.id !== action.rowId || row.kind !== 'reasoning') return row
        return { ...row, endedAt: action.endedAt }
      })
      return { ...state, transcript: next, streamingRowId: null }
    }

    case 'transcript/tool-args-append': {
      const existingIdx = findToolCallByUseId(state.transcript, action.toolUseId)
      if (existingIdx === -1) {
        const row: TranscriptRow = {
          kind: 'tool_call',
          id: action.toolUseId,
          toolUseId: action.toolUseId,
          name: action.toolName,
          input: action.delta,
          streaming: true,
        }
        return { ...state, transcript: [...state.transcript, row] }
      }
      const row = state.transcript[existingIdx]
      if (row.kind !== 'tool_call') return state
      const next = state.transcript.slice()
      next[existingIdx] = { ...row, input: row.input + action.delta, streaming: true }
      return { ...state, transcript: next }
    }

    case 'transcript/tool-args-finalize': {
      const existingIdx = findToolCallByUseId(state.transcript, action.toolUseId)
      const completedAt = Date.now()
      if (existingIdx === -1) {
        if (!action.input || !action.toolName) return state
        const row: TranscriptRow = {
          kind: 'tool_call',
          id: action.toolUseId,
          toolUseId: action.toolUseId,
          name: action.toolName,
          input: action.input,
          streaming: false,
          completedAt,
        }
        return { ...state, transcript: [...state.transcript, row] }
      }
      const next = state.transcript.map((row, i) => {
        if (i !== existingIdx || row.kind !== 'tool_call') return row
        return {
          ...row,
          input: action.input ?? row.input,
          streaming: false,
          completedAt,
        }
      })
      return { ...state, transcript: next }
    }

    case 'reasoning/toggle': {
      const next = state.transcript.map((row) => {
        if (row.id !== action.rowId || row.kind !== 'reasoning') return row
        return { ...row, expanded: !row.expanded }
      })
      return { ...state, transcript: next }
    }

    case 'reasoning/toggle-last': {
      let lastIdx = -1
      for (let i = state.transcript.length - 1; i >= 0; i--) {
        if (state.transcript[i].kind === 'reasoning') {
          lastIdx = i
          break
        }
      }
      if (lastIdx === -1) return state
      const next = state.transcript.map((row, i) => {
        if (i !== lastIdx || row.kind !== 'reasoning') return row
        return { ...row, expanded: !row.expanded }
      })
      return { ...state, transcript: next }
    }

    case 'tool_result/toggle': {
      const next = state.transcript.map((row) => {
        if (row.id !== action.rowId || row.kind !== 'tool_result') return row
        return { ...row, expanded: !row.expanded }
      })
      return { ...state, transcript: next }
    }

    case 'tool_result/toggle-last': {
      let lastIdx = -1
      for (let i = state.transcript.length - 1; i >= 0; i--) {
        if (state.transcript[i].kind === 'tool_result') {
          lastIdx = i
          break
        }
      }
      if (lastIdx === -1) return state
      const next = state.transcript.map((row, i) => {
        if (i !== lastIdx || row.kind !== 'tool_result') return row
        return { ...row, expanded: !row.expanded }
      })
      return { ...state, transcript: next }
    }

    case 'collapsible/toggle-last': {
      let lastIdx = -1
      for (let i = state.transcript.length - 1; i >= 0; i--) {
        const k = state.transcript[i].kind
        if (k === 'tool_result' || k === 'reasoning') {
          lastIdx = i
          break
        }
      }
      if (lastIdx === -1) return state
      const next = state.transcript.map((row, i) => {
        if (i !== lastIdx) return row
        if (row.kind !== 'tool_result' && row.kind !== 'reasoning') return row
        return { ...row, expanded: !row.expanded }
      })
      return { ...state, transcript: next }
    }

    case 'turn/start':
      return {
        ...state,
        turn: {
          state: 'running',
          startedAt: Date.now(),
          tokens: emptyUsage(),
          verb: pickVerb(),
        },
      }

    case 'turn/cancelling':
      return { ...state, turn: { ...state.turn, state: 'cancelling' } }

    case 'turn/end':
      // A hook or tool call interrupted by an abort never reports back; a row
      // left unfinished would hold itself and everything after it out of scrollback forever.
      return {
        ...state,
        transcript: settlePendingRows(state.transcript),
        streamingRowId: null,
        turn: {
          state: 'idle',
          startedAt: null,
          tokens: state.turn.tokens,
          verb: null,
          ...(action.succeeded && state.turn.state === 'running' ? { succeeded: true } : {}),
        },
      }

    case 'verb/rotate':
      if (state.turn.state === 'idle') return state
      return { ...state, turn: { ...state.turn, verb: action.verb } }

    case 'tokens/set':
      return { ...state, turn: { ...state.turn, tokens: action.usage } }

    case 'mode/cycle': {
      const idx = PERMISSION_MODE_CYCLE.indexOf(state.mode)
      const next = PERMISSION_MODE_CYCLE[(idx + 1) % PERMISSION_MODE_CYCLE.length]
      return { ...state, mode: next }
    }

    case 'mode/set':
      return { ...state, mode: action.mode }

    case 'terse/set':
      return { ...state, terseMode: action.mode }

    case 'model/set':
      return { ...state, model: action.model }

    case 'paste/add':
      return { ...state, pastes: { ...state.pastes, [action.chip.id]: action.chip } }

    case 'exit-hint/show':
      return { ...state, exitHintUntil: action.until, exitHintKey: action.key }

    case 'exit-hint/clear':
      return { ...state, exitHintUntil: null, exitHintKey: null }

    case 'card/open':
      return { ...state, activeCard: action.card }

    case 'card/set-tab': {
      if (!state.activeCard) return state
      const tabs = state.activeCard.tabs
      if (!tabs || tabs.items.length === 0) return state
      const len = tabs.items.length
      const next = ((action.index % len) + len) % len
      return { ...state, activeCard: { ...state.activeCard, activeTab: next } }
    }

    case 'card/dismiss': {
      if (!state.activeCard) return state
      const card = state.activeCard
      const sections = card.sectionsByTab[card.activeTab] ?? []
      const tabName = card.tabs?.items[card.activeTab]
      const subtitle = tabName ? `${card.subtitle ? card.subtitle + ' · ' : ''}${tabName}` : card.subtitle
      const row: TranscriptRow = {
        kind: 'card',
        id: card.id,
        title: card.title,
        subtitle,
        sections,
      }
      return { ...state, activeCard: null, transcript: [...state.transcript, row] }
    }

    case 'flow/start':
      return { ...state, activeFlow: action.flow }

    case 'flow/end':
      return { ...state, activeFlow: null }
  }
}

// Every turn opens with its `user` row and earlier turns were settled by their own
// `turn/end`, so only the tail back to that prompt can hold unfinished rows.
// Returns `rows` itself when nothing needs settling.
function settlePendingRows(rows: readonly TranscriptRow[]): readonly TranscriptRow[] {
  let next: TranscriptRow[] | null = null
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]
    if (row.kind === 'user') break
    const settled = settleRow(row)
    if (settled === row) continue
    next ??= rows.slice()
    next[i] = settled
  }
  return next ?? rows
}

function settleRow(row: TranscriptRow): TranscriptRow {
  if (row.kind === 'system' && row.pending === true) return { ...row, pending: false }
  if (row.kind === 'tool_call' && row.streaming === true) return { ...row, streaming: false }
  if (row.kind === 'reasoning' && row.endedAt === null) return { ...row, endedAt: Date.now() }
  return row
}

function clampCursor(cursor: number, buffer: string): number {
  if (cursor < 0) return 0
  if (cursor > buffer.length) return buffer.length
  return cursor
}

// Deltas usually target the last row, but tool events may interleave.
// Copy the array once without invoking a callback for every historical row.
function appendDelta(state: TuiState, kind: 'assistant' | 'stream' | 'reasoning', id: string, delta: string): TuiState {
  for (let i = state.transcript.length - 1; i >= 0; i--) {
    const row = state.transcript[i]
    if (row.id !== id || row.kind !== kind) continue
    const transcript = state.transcript.slice()
    transcript[i] = { ...row, text: row.text + delta }
    return { ...state, transcript }
  }
  return state
}

// Locate the streaming `tool_call` row that matches the Anthropic `tool_use_id`
// arriving on each delta. Scans backward because the live one is almost
// always near the tail of the transcript.
function findToolCallByUseId(rows: readonly TranscriptRow[], toolUseId: string): number {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]
    if (row.kind === 'tool_call' && row.toolUseId === toolUseId) return i
  }
  return -1
}
