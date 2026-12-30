import { afterEach, describe, expect, test } from 'bun:test'
import React from 'react'
import { render } from 'ink-testing-library'
import { setActiveTheme, THEME } from '../src/tui/theme'
import { DEFAULT_THEME, themeNames } from '../src/tui/theme-registry'
import { TranscriptRowView } from '../src/tui/transcript/TranscriptRowView'
import type { TranscriptRow } from '../src/tui/types'

function renderRow(row: TranscriptRow, dim = false): string {
  const { lastFrame, unmount } = render(<TranscriptRowView row={row} dim={dim} />)
  const frame = Bun.stripANSI(lastFrame() ?? '')
  unmount()
  return frame.trim()
}

describe('transcript styling', () => {
  afterEach(() => setActiveTheme(DEFAULT_THEME))

  test('the warm palette uses the same prompt and tool dot for live and dimmed calls', () => {
    expect(themeNames()).toContain('claude')
    setActiveTheme('claude')
    expect(THEME.brand).toBe('#D97757')
    expect(THEME.heading).toBe('#E89A7E')
    expect(renderRow({ kind: 'user', id: '1', text: 'hello' })).toBe('❯ hello')
    const call = { kind: 'tool_call', id: '2', name: 'Read', input: '{"path":"foo"}' } as const
    expect(renderRow(call)).toBe('● Read(path=foo)')
    expect(renderRow({ ...call, completedAt: 100 }, true)).toBe('● Read(path=foo)')
  })

  test('counts changes across the whole preview, excluding file headers even when collapsed', () => {
    const preview = `--- a/file\n+++ b/file\n@@ -1 +1,4 @@\n-old\n+new\n${' context\n'.repeat(45)}+a\n+b\n+c`
    for (const expanded of [false, true]) {
      const result = renderRow({ kind: 'tool_result', id: '3', preview, isError: false, expanded })
      expect(result.split('\n')[0]).toBe('⎿  diff (+4, -1)')
    }
  })
})
