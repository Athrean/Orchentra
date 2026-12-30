import { expect, test } from 'bun:test'
import React from 'react'
import { render } from 'ink-testing-library'
import { Transcript } from '../../src/tui/components/Transcript'
import { initialState, reducer } from '../../src/tui/reducer'
import type { TranscriptRow } from '../../src/tui/types'
import { LIVE_HISTORY_ROWS, transcriptWindow } from '../../src/tui/transcript/window'

function notes(count: number): TranscriptRow[] {
  return Array.from({ length: count }, (_, i) => ({ kind: 'system', id: String(i), text: `note-${i}` }))
}

const result: TranscriptRow = { kind: 'tool_result', id: 'result', preview: 'output', expanded: false, isError: false }

test('old result does not pin a long session; subsequent deltas only inspect the live suffix', () => {
  const rows: TranscriptRow[] = [result, ...notes(9998), { kind: 'assistant', id: 'answer', text: 'hello' }]
  const { end } = transcriptWindow(rows, 0, 'answer', 100)
  expect(end).toBe(9999)
  let reads = 0
  const measured = new Proxy(rows, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++
      return Reflect.get(target, key, receiver)
    },
  })
  for (let i = 0; i < 100; i++) expect(transcriptWindow(measured, end, 'answer', i).end).toBe(end)
  expect(reads).toBe(100)
  expect(transcriptWindow([result, ...notes(LIVE_HISTORY_ROWS - 1)], 0, null, 0).end).toBe(0)
})

test('unfinished rows and tool dimming hold all subsequent rows in order across the window boundary', () => {
  const tail = notes(100)
  const tool = { kind: 'tool_call', id: 'tool', name: 'Read', input: '{}', completedAt: 100 } as const
  expect(transcriptWindow([tool, ...tail], 0, null, 5100)).toEqual({ end: 0, expires: 5101 })
  expect(transcriptWindow([tool, ...tail], 0, null, 5101).end).toBe(101)
  expect(transcriptWindow([{ ...tool, streaming: true }, ...tail], 0, null, 6000).end).toBe(0)
  expect(
    transcriptWindow([{ kind: 'system', pending: true, text: 'running', id: 'hook' }, ...tail], 0, null, 0).end,
  ).toBe(0)
  expect(transcriptWindow([{ kind: 'assistant', id: 'a', text: 'pending' }, ...tail], 0, 'a', 0).end).toBe(0)
})

test('streaming across a scrollback commit prints each settled row once and clear starts a fresh cursor', () => {
  let state = initialState({ model: 'test', mode: 'prompt' })
  const view = (): React.ReactElement => (
    <Transcript generation={state.screenGeneration} rows={state.transcript} streamingRowId={state.streamingRowId} />
  )
  const { lastFrame, rerender, unmount } = render(view())
  state = reducer(state, { type: 'transcript/push', row: { kind: 'user', id: 'u', text: 'first-question' } })
  state = reducer(state, { type: 'transcript/stream-begin', rowId: 'a' })
  rerender(view())
  state = reducer(state, { type: 'transcript/stream-append', rowId: 'a', delta: 'first-' })
  rerender(view())
  state = reducer(state, { type: 'transcript/push', row: { kind: 'system', id: 'n', text: 'later-note' } })
  state = reducer(state, { type: 'transcript/stream-append', rowId: 'a', delta: 'answer' })
  state = reducer(state, { type: 'transcript/stream-end' })
  state = reducer(state, { type: 'transcript/push', row: { kind: 'user', id: 'v', text: 'next-question' } })
  rerender(view())
  // Ink testing frames include the accumulated Static output, like a screen snapshot.
  expect(lastFrame()?.match(/first-question|first-answer|later-note|next-question/g)).toEqual([
    'first-question',
    'first-answer',
    'later-note',
    'next-question',
  ])
  state = reducer(state, { type: 'transcript/clear' })
  state = reducer(state, { type: 'transcript/push', row: { kind: 'user', id: 'w', text: 'fresh-question' } })
  rerender(view())
  expect(lastFrame()?.match(/first-question|first-answer|later-note|next-question|fresh-question/g)).toEqual([
    'fresh-question',
  ])
  unmount()
})

test('narrow terminal keeps wrapped scrollback and the live tail readable', () => {
  const { stdout, rerender, lastFrame, unmount } = render(<Transcript generation={0} rows={[]} streamingRowId={null} />)
  Object.defineProperty(stdout, 'columns', { value: 32 })
  const rows: TranscriptRow[] = [
    { kind: 'user', id: 'u', text: 'question with enough words to wrap onto another line' },
    { kind: 'assistant', id: 'a', text: 'live reply' },
  ]
  rerender(<Transcript generation={1} rows={rows} streamingRowId="a" />)
  const frame = Bun.stripANSI(lastFrame() ?? '')
  expect(frame.replace(/\s+/g, ' ')).toContain('question with enough words to wrap onto another line')
  expect(frame).toContain('live reply')
  for (const line of frame.split('\n')) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(32)
  unmount()
})

test('turn end releases interrupted hook rows while completed rows are left as they were', () => {
  let state = initialState({ model: 'test', mode: 'prompt' })
  state = reducer(state, { type: 'turn/start' })
  state = reducer(state, { type: 'transcript/push', row: { kind: 'system', id: 'done', pending: true, text: 'a …' } })
  state = reducer(state, { type: 'transcript/system-update', id: 'done', text: '✓ a' })
  state = reducer(state, { type: 'transcript/push', row: { kind: 'system', id: 'cut', pending: true, text: 'b …' } })
  state = reducer(state, { type: 'transcript/push', row: { kind: 'system', id: 'later', text: 'later-note' } })
  const completed = state.transcript[0]

  // The barrier holds for as long as the turn is live, including while aborting.
  state = reducer(state, { type: 'transcript/stream-end' })
  state = reducer(state, { type: 'turn/cancelling' })
  expect(transcriptWindow(state.transcript, 0, state.streamingRowId, 0).end).toBe(1)

  state = reducer(state, { type: 'turn/end' })
  expect(state.transcript[0]).toBe(completed)
  expect(state.transcript[1]).toEqual({ kind: 'system', id: 'cut', pending: false, text: 'b …' })
  expect(transcriptWindow(state.transcript, 0, state.streamingRowId, 0).end).toBe(3)

  const settled = state.transcript
  expect(reducer(state, { type: 'turn/end' }).transcript).toBe(settled)
})

test('turn end settles an interrupted streaming tool call so scrollback advances', () => {
  let state = initialState({ model: 'test', mode: 'prompt' })
  state = reducer(state, { type: 'turn/start' })
  state = reducer(state, { type: 'transcript/tool-args-append', toolUseId: 't', toolName: 'Read', delta: '{"pa' })
  state = reducer(state, { type: 'transcript/push', row: { kind: 'system', id: 'later', text: 'later-note' } })
  expect(transcriptWindow(state.transcript, 0, null, 0).end).toBe(0)

  state = reducer(state, { type: 'turn/end' })
  expect(state.transcript[0]).toMatchObject({ kind: 'tool_call', streaming: false, input: '{"pa' })
  expect(transcriptWindow(state.transcript, 0, state.streamingRowId, 0).end).toBe(2)
})

test('turn end settles an aborted reasoning row so it never holds back scrollback', () => {
  let state = initialState({ model: 'test', mode: 'prompt' })
  state = reducer(state, { type: 'turn/start' })
  state = reducer(state, { type: 'transcript/reasoning-begin', rowId: 'r', startedAt: 1 })
  state = reducer(state, { type: 'transcript/reasoning-append', rowId: 'r', delta: 'half a thought' })
  // Enough later rows to push the reasoning row out of the collapsible window.
  for (const row of notes(LIVE_HISTORY_ROWS)) state = reducer(state, { type: 'transcript/push', row })
  expect(transcriptWindow(state.transcript, 0, null, 0).end).toBe(0)

  const before = Date.now()
  state = reducer(state, { type: 'turn/end' })
  const row = state.transcript[0]
  if (row.kind !== 'reasoning') throw new Error('expected a reasoning row')
  expect(row.endedAt).toBeGreaterThanOrEqual(before)
  expect(row.endedAt).toBeLessThanOrEqual(Date.now())
  expect(row.text).toBe('half a thought')
  expect(transcriptWindow(state.transcript, 0, state.streamingRowId, 0).end).toBe(state.transcript.length)
})
