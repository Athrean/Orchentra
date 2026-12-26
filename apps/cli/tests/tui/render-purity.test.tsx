import { describe, expect, test } from 'bun:test'
import React from 'react'
import { Text } from 'ink'
import { render } from 'ink-testing-library'
import { ApiKeyInputCard } from '../../src/tui/components/ApiKeyInputCard'
import { useFlashThenComplete, type LoginCardResult } from '../../src/tui/components/login-shared'
import { ReasoningBlock } from '../../src/tui/components/ReasoningBlock'
import { TranscriptRowView } from '../../src/tui/transcript/TranscriptRowView'
import type { ReasoningRow, TranscriptRow } from '../../src/tui/types'

const DONE: LoginCardResult = { ok: true, message: 'connected' }

function Flash(props: { readonly onComplete: (r: LoginCardResult) => void }): React.ReactElement {
  useFlashThenComplete(DONE, props.onComplete)
  return <Text>done</Text>
}

describe('useFlashThenComplete', () => {
  test('completes once after the flash', async () => {
    const seen: LoginCardResult[] = []
    const view = render(<Flash onComplete={(r) => seen.push(r)} />)
    await Bun.sleep(750)
    expect(seen).toEqual([DONE])
    view.unmount()
  })

  test('unmounting cancels the pending completion', async () => {
    const seen: LoginCardResult[] = []
    const view = render(<Flash onComplete={(r) => seen.push(r)} />)
    await Bun.sleep(50)
    view.unmount()
    await Bun.sleep(750)
    expect(seen).toEqual([])
  })
})

test('ApiKeyInputCard spinner advances while saving', async () => {
  const view = render(<ApiKeyInputCard provider="openai" buffer="k" error={null} saving />)
  const first = view.lastFrame()
  await Bun.sleep(250)
  expect(view.lastFrame()).not.toBe(first)
  view.unmount()
})

test('ReasoningBlock first frame ignores the wall clock', async () => {
  const row: ReasoningRow = {
    kind: 'reasoning',
    id: 'first-frame-row',
    text: 'stale',
    startedAt: Date.now() - 5000,
    endedAt: null,
    expanded: false,
  }
  const view = render(<ReasoningBlock row={row} />)
  expect(view.lastFrame()).not.toMatch(/…\s+\d+s/)
  await Bun.sleep(50)
  expect(view.lastFrame()).toMatch(/…\s+\d+s/)
  view.unmount()
})

test('ReasoningBlock drops the idle counter as soon as a delta arrives', async () => {
  const row: ReasoningRow = {
    kind: 'reasoning',
    id: 'idle-row',
    text: 'stale',
    startedAt: Date.now() - 2500,
    endedAt: null,
    expanded: false,
  }
  const view = render(<ReasoningBlock row={row} />)
  await Bun.sleep(50)
  expect(view.lastFrame()).toMatch(/…\s+\d+s/)
  view.rerender(<ReasoningBlock row={{ ...row, text: 'stale and fresh' }} />)
  await Bun.sleep(200)
  expect(view.lastFrame()).not.toMatch(/…\s+\d+s/)
  view.unmount()
})

test('a memoized row re-lays out its table when the generation changes', async () => {
  const header = `| ${'alpha '.repeat(8)}| ${'beta '.repeat(8)}|`
  const row: TranscriptRow = { kind: 'assistant', id: 'table-row', text: `${header}\n|---|---|\n| 1 | 2 |\n` }
  const view = render(<TranscriptRowView row={row} generation="0:0" />)
  expect(view.lastFrame()).toMatch(/╭.*╮/)
  Object.defineProperty(view.stdout, 'columns', { get: () => 40 })
  view.rerender(<TranscriptRowView row={row} generation="0:1" />)
  await Bun.sleep(50)
  // Stale column widths would leave Ink to wrap the border across lines.
  expect(view.lastFrame()).toMatch(/╭.*╮/)
  view.unmount()
})
