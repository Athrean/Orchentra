import { describe, expect, test } from 'bun:test'
import { initialState, reducer } from '../../src/tui/reducer'
import type { TranscriptRow } from '../../src/tui/types'

const base = (): ReturnType<typeof initialState> => initialState({ model: 'claude-sonnet-4-20250514', mode: 'prompt' })

describe('tui reducer', () => {
  test('buffer/set clamps cursor', () => {
    const s = reducer(base(), { type: 'buffer/set', buffer: 'hello', cursor: 100 })
    expect(s.buffer).toBe('hello')
    expect(s.cursor).toBe(5)
  })

  test('buffer/kill stashes the removed text and buffer/yank brings it back at the cursor', () => {
    // ctrl+u from the middle of "hello world": kill "hello ", keep "world".
    let s = reducer(base(), { type: 'buffer/set', buffer: 'hello world', cursor: 6 })
    s = reducer(s, { type: 'buffer/kill', buffer: 'world', cursor: 0, killed: 'hello ' })
    expect(s.buffer).toBe('world')
    expect(s.cursor).toBe(0)
    expect(s.killRing).toBe('hello ')
    // ctrl+y re-inserts the killed text at the cursor.
    s = reducer(s, { type: 'buffer/yank' })
    expect(s.buffer).toBe('hello world')
    expect(s.cursor).toBe(6)
  })

  test('buffer/kill with an empty kill keeps the previous kill-ring', () => {
    let s = reducer(base(), { type: 'buffer/kill', buffer: 'x', cursor: 1, killed: 'prior' })
    s = reducer(s, { type: 'buffer/kill', buffer: 'x', cursor: 0, killed: '' })
    expect(s.killRing).toBe('prior')
  })

  test('buffer/yank is a no-op when nothing has been killed', () => {
    const s = reducer(base(), { type: 'buffer/yank' })
    expect(s.buffer).toBe('')
    expect(s.cursor).toBe(0)
  })

  test('transcript/system-update replaces a system row text and tone by id in place', () => {
    let s = reducer(base(), {
      type: 'transcript/push',
      row: { kind: 'system', id: 'hook-1', text: '⚙ hook pre · lint …', tone: 'info' },
    })
    s = reducer(s, { type: 'transcript/system-update', id: 'hook-1', text: '✗ hook pre · lint (failed)', tone: 'warn' })
    const row = s.transcript.find((r) => r.id === 'hook-1')
    expect(row).toMatchObject({ kind: 'system', text: '✗ hook pre · lint (failed)', tone: 'warn' })
    // No new row was appended — it updated in place.
    expect(s.transcript).toHaveLength(1)
  })

  test('transcript/system-update leaves non-matching and non-system rows untouched', () => {
    let s = reducer(base(), { type: 'transcript/push', row: { kind: 'user', id: 'u1', text: 'hi' } })
    s = reducer(s, { type: 'transcript/system-update', id: 'u1', text: 'nope' })
    expect(s.transcript.find((r) => r.id === 'u1')).toMatchObject({ kind: 'user', text: 'hi' })
  })

  test('history prev/next round-trips through draft', () => {
    let s = reducer(base(), { type: 'history/load', entries: ['first', 'second', 'third'] })
    s = reducer(s, { type: 'buffer/set', buffer: 'draft', cursor: 5 })
    s = reducer(s, { type: 'history/prev' })
    expect(s.buffer).toBe('third')
    expect(s.draft).toBe('draft')
    s = reducer(s, { type: 'history/prev' })
    expect(s.buffer).toBe('second')
    s = reducer(s, { type: 'history/next' })
    expect(s.buffer).toBe('third')
    s = reducer(s, { type: 'history/next' })
    expect(s.buffer).toBe('draft')
    expect(s.historyIndex).toBe(-1)
  })

  test('history/append dedupes consecutive duplicates', () => {
    let s = reducer(base(), { type: 'history/append', text: 'hello' })
    s = reducer(s, { type: 'history/append', text: 'hello' })
    s = reducer(s, { type: 'history/append', text: 'world' })
    expect(s.history).toEqual(['hello', 'world'])
  })

  describe('type-ahead queue', () => {
    test('enqueue appends trimmed messages in FIFO order and skips blanks', () => {
      let s = reducer(base(), { type: 'queue/enqueue', text: '  first  ' })
      s = reducer(s, { type: 'queue/enqueue', text: 'second' })
      s = reducer(s, { type: 'queue/enqueue', text: '   ' })
      expect(s.queued).toEqual(['first', 'second'])
    })

    test('shift drains from the front', () => {
      let s = reducer(base(), { type: 'queue/enqueue', text: 'a' })
      s = reducer(s, { type: 'queue/enqueue', text: 'b' })
      s = reducer(s, { type: 'queue/shift' })
      expect(s.queued).toEqual(['b'])
      s = reducer(s, { type: 'queue/shift' })
      expect(s.queued).toEqual([])
      // shifting an empty queue is a no-op
      expect(reducer(s, { type: 'queue/shift' }).queued).toEqual([])
    })

    test('clearing the session empties the queue', () => {
      let s = reducer(base(), { type: 'queue/enqueue', text: 'pending' })
      s = reducer(s, { type: 'session/clear-visible', noteId: 'n1' })
      expect(s.queued).toEqual([])
    })

    test('recall-last pulls the newest queued message into the buffer to edit', () => {
      let s = reducer(base(), { type: 'queue/enqueue', text: 'first' })
      s = reducer(s, { type: 'queue/enqueue', text: 'second' })
      s = reducer(s, { type: 'queue/recall-last' })
      expect(s.queued).toEqual(['first'])
      expect(s.buffer).toBe('second')
      expect(s.cursor).toBe('second'.length)
    })

    test('recall-last on an empty queue is a no-op', () => {
      const s = reducer(base(), { type: 'queue/recall-last' })
      expect(s.queued).toEqual([])
      expect(s.buffer).toBe('')
    })
  })

  describe('history reverse-search', () => {
    const seeded = (): ReturnType<typeof initialState> =>
      reducer(base(), { type: 'history/load', entries: ['git status', 'npm test', 'git push'] })

    test('open then typing matches the newest hit; accept fills the buffer', () => {
      let s = reducer(seeded(), { type: 'history-search/open' })
      expect(s.historySearch).toEqual({ query: '', matchIndex: null })
      s = reducer(s, { type: 'history-search/set-query', query: 'git' })
      expect(s.historySearch?.matchIndex).toBe(2) // 'git push'
      s = reducer(s, { type: 'history-search/accept' })
      expect(s.historySearch).toBeNull()
      expect(s.buffer).toBe('git push')
      expect(s.cursor).toBe('git push'.length)
    })

    test('cycle older/newer walks between matches', () => {
      let s = reducer(seeded(), { type: 'history-search/open' })
      s = reducer(s, { type: 'history-search/set-query', query: 'git' })
      s = reducer(s, { type: 'history-search/cycle', direction: 'older' })
      expect(s.historySearch?.matchIndex).toBe(0) // 'git status'
      s = reducer(s, { type: 'history-search/cycle', direction: 'older' }) // no older hit → parks
      expect(s.historySearch?.matchIndex).toBe(0)
      s = reducer(s, { type: 'history-search/cycle', direction: 'newer' })
      expect(s.historySearch?.matchIndex).toBe(2)
    })

    test('cancel closes search without touching the buffer', () => {
      let s = reducer(seeded(), { type: 'buffer/set', buffer: 'in progress', cursor: 11 })
      s = reducer(s, { type: 'history-search/open' })
      s = reducer(s, { type: 'history-search/set-query', query: 'git' })
      s = reducer(s, { type: 'history-search/cancel' })
      expect(s.historySearch).toBeNull()
      expect(s.buffer).toBe('in progress')
    })

    test('accept with no match just dismisses', () => {
      let s = reducer(seeded(), { type: 'buffer/set', buffer: 'keep', cursor: 4 })
      s = reducer(s, { type: 'history-search/open' })
      s = reducer(s, { type: 'history-search/set-query', query: 'zzz' })
      expect(s.historySearch?.matchIndex).toBeNull()
      s = reducer(s, { type: 'history-search/accept' })
      expect(s.historySearch).toBeNull()
      expect(s.buffer).toBe('keep')
    })
  })

  test('mode/cycle wraps through the Shift+Tab permission ladder', () => {
    let s = initialState({ model: 'claude-sonnet-4-20250514', mode: 'read-only' })
    expect(s.mode).toBe('read-only')
    s = reducer(s, { type: 'mode/cycle' })
    expect(s.mode).toBe('workspace-write')
    s = reducer(s, { type: 'mode/cycle' })
    expect(s.mode).toBe('danger-full-access')
    s = reducer(s, { type: 'mode/cycle' })
    expect(s.mode).toBe('prompt')
    s = reducer(s, { type: 'mode/cycle' })
    expect(s.mode).toBe('allow')
    s = reducer(s, { type: 'mode/cycle' })
    expect(s.mode).toBe('read-only')
  })

  test('suggestions move wraps and respects empty state', () => {
    const s0 = reducer(base(), { type: 'suggestions/move', delta: 1 })
    expect(s0.suggestions.selected).toBe(0)

    const opened = reducer(s0, {
      type: 'suggestions/set',
      state: {
        open: true,
        trigger: '/',
        query: '',
        items: [
          { value: '/help', label: 'help' },
          { value: '/exit', label: 'exit' },
        ],
        selected: 0,
        anchorStart: 0,
      },
    })
    const moved = reducer(opened, { type: 'suggestions/move', delta: -1 })
    expect(moved.suggestions.selected).toBe(1)
  })

  test('transcript stream begin/append/end maintains a single row', () => {
    let s = reducer(base(), { type: 'transcript/stream-begin', rowId: 'abc' })
    s = reducer(s, { type: 'transcript/stream-append', rowId: 'abc', delta: 'hello ' })
    s = reducer(s, { type: 'transcript/stream-append', rowId: 'abc', delta: 'world' })
    s = reducer(s, { type: 'transcript/stream-end' })
    expect(s.transcript).toHaveLength(1)
    const row = s.transcript[0]
    expect(row.kind).toBe('assistant')
    if (row.kind === 'assistant') expect(row.text).toBe('hello world')
    expect(s.streamingRowId).toBeNull()
  })

  test('session/clear-visible resets chat surface and leaves only the fresh note', () => {
    let s = reducer(base(), { type: 'buffer/set', buffer: 'draft', cursor: 5 })
    s = reducer(s, {
      type: 'suggestions/set',
      state: {
        open: true,
        trigger: '/',
        query: '',
        items: [{ value: '/help', label: 'help' }],
        selected: 0,
        anchorStart: 0,
      },
    })
    s = reducer(s, {
      type: 'card/open',
      card: {
        id: 'card-1',
        title: 'Status',
        activeTab: 0,
        sectionsByTab: [[{ rows: [{ key: 'Model', value: 'x' }] }]],
      },
    })
    s = reducer(s, { type: 'transcript/push', row: { kind: 'user', id: 'u1', text: 'hi' } })
    s = reducer(s, { type: 'transcript/stream-begin', rowId: 'a1' })

    const beforeGeneration = s.screenGeneration
    s = reducer(s, { type: 'session/clear-visible', note: 'Conversation cleared.', noteId: 'n1' })

    expect(s.buffer).toBe('')
    expect(s.cursor).toBe(0)
    expect(s.suggestions.open).toBe(false)
    expect(s.activeCard).toBeNull()
    expect(s.activeFlow).toBeNull()
    expect(s.streamingRowId).toBeNull()
    expect(s.screenGeneration).toBe(beforeGeneration + 1)
    expect(s.transcript).toEqual([{ kind: 'system', id: 'n1', text: 'Conversation cleared.', tone: 'info' }])
  })

  test('turn/start sets running and turn/end clears stream id', () => {
    let s = reducer(base(), { type: 'turn/start' })
    expect(s.turn.state).toBe('running')
    expect(s.turn.startedAt).toBeGreaterThan(0)
    s = reducer(s, { type: 'transcript/stream-begin', rowId: 'r1' })
    s = reducer(s, { type: 'turn/end' })
    expect(s.turn.state).toBe('idle')
    expect(s.streamingRowId).toBeNull()
  })

  test('verb/rotate replaces verb while running', () => {
    let s = reducer(base(), { type: 'turn/start' })
    const first = s.turn.verb
    s = reducer(s, { type: 'verb/rotate', verb: 'Smelting' })
    expect(s.turn.verb).toBe('Smelting')
    expect(s.turn.verb).not.toBe(first === 'Smelting' ? null : first)
  })

  test('verb/rotate is a no-op while idle', () => {
    const s = reducer(base(), { type: 'verb/rotate', verb: 'Smelting' })
    expect(s.turn.state).toBe('idle')
    expect(s.turn.verb).toBeNull()
  })

  test('tool-args-append creates a pending tool_call row on first delta', () => {
    const s = reducer(base(), {
      type: 'transcript/tool-args-append',
      toolUseId: 'tool-1',
      toolName: 'read_file',
      delta: '{"path',
    })
    expect(s.transcript).toHaveLength(1)
    const row = s.transcript[0]
    expect(row.kind).toBe('tool_call')
    if (row.kind === 'tool_call') {
      expect(row.toolUseId).toBe('tool-1')
      expect(row.name).toBe('read_file')
      expect(row.input).toBe('{"path')
      expect(row.streaming).toBe(true)
    }
  })

  test('tool-args-append appends concatenated partial JSON to the same row', () => {
    let s = reducer(base(), {
      type: 'transcript/tool-args-append',
      toolUseId: 'tool-1',
      toolName: 'read_file',
      delta: '{"path',
    })
    s = reducer(s, {
      type: 'transcript/tool-args-append',
      toolUseId: 'tool-1',
      toolName: 'read_file',
      delta: '":"/tmp/',
    })
    s = reducer(s, {
      type: 'transcript/tool-args-append',
      toolUseId: 'tool-1',
      toolName: 'read_file',
      delta: 'f.txt"}',
    })
    expect(s.transcript).toHaveLength(1)
    const row = s.transcript[0]
    expect(row.kind).toBe('tool_call')
    if (row.kind === 'tool_call') {
      expect(row.input).toBe('{"path":"/tmp/f.txt"}')
      expect(row.streaming).toBe(true)
    }
  })

  test('tool-args-finalize replaces partial input with finalized JSON and clears streaming', () => {
    let s = reducer(base(), {
      type: 'transcript/tool-args-append',
      toolUseId: 'tool-1',
      toolName: 'read_file',
      delta: '{"path":"/tmp/f.txt',
    })
    s = reducer(s, {
      type: 'transcript/tool-args-finalize',
      toolUseId: 'tool-1',
      input: '{"path":"/tmp/f.txt"}',
    })
    expect(s.transcript).toHaveLength(1)
    const row = s.transcript[0]
    expect(row.kind).toBe('tool_call')
    if (row.kind === 'tool_call') {
      expect(row.input).toBe('{"path":"/tmp/f.txt"}')
      expect(row.streaming).toBe(false)
    }
  })

  test('tool-args-finalize without a prior partial creates a finalized row', () => {
    const s = reducer(base(), {
      type: 'transcript/tool-args-finalize',
      toolUseId: 'tool-2',
      toolName: 'write_file',
      input: '{"path":"a"}',
    })
    expect(s.transcript).toHaveLength(1)
    const row = s.transcript[0]
    expect(row.kind).toBe('tool_call')
    if (row.kind === 'tool_call') {
      expect(row.toolUseId).toBe('tool-2')
      expect(row.name).toBe('write_file')
      expect(row.input).toBe('{"path":"a"}')
      expect(row.streaming).toBe(false)
    }
  })

  describe('turn/end settling cost', () => {
    const history: TranscriptRow[] = Array.from({ length: 10_000 }, (_, i) => ({
      kind: 'system',
      id: `old-${i}`,
      text: 'note',
    }))
    const prompt: TranscriptRow = { kind: 'user', id: 'prompt', text: 'go' }

    function counted(rows: readonly TranscriptRow[]): { rows: readonly TranscriptRow[]; reads: () => number } {
      let reads = 0
      const proxy = new Proxy(rows, {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) reads++
          return Reflect.get(target, key, receiver)
        },
      })
      return { rows: proxy, reads: () => reads }
    }

    test('only inspects the current turn and keeps the transcript identity when nothing is unsettled', () => {
      const transcript = counted([...history, prompt, { kind: 'assistant', id: 'a', text: 'done' }])
      const s = reducer({ ...base(), transcript: transcript.rows }, { type: 'turn/end' })
      expect(s.transcript).toBe(transcript.rows)
      expect(transcript.reads()).toBeLessThanOrEqual(2)
    })

    test('settles every unsettled row of the current turn and leaves earlier rows untouched', () => {
      const transcript: TranscriptRow[] = [
        ...history,
        prompt,
        { kind: 'system', id: 'hook', text: 'hook', pending: true },
        { kind: 'assistant', id: 'a', text: 'between' },
        { kind: 'tool_call', id: 't', toolUseId: 't', name: 'Read', input: '{', streaming: true },
      ]
      const s = reducer({ ...base(), transcript }, { type: 'turn/end' })
      expect(s.transcript).not.toBe(transcript)
      expect(s.transcript).toHaveLength(transcript.length)
      expect(s.transcript[history.length + 1]).toMatchObject({ pending: false })
      expect(s.transcript[history.length + 2]).toBe(transcript[history.length + 2])
      expect(s.transcript[history.length + 3]).toMatchObject({ streaming: false })
      expect(s.transcript[0]).toBe(transcript[0])
      expect(transcript[history.length + 1]).toMatchObject({ pending: true })
    })
  })
})
