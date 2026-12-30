import { describe, expect, test } from 'bun:test'
import React from 'react'
import { render } from 'ink-testing-library'
import { WelcomeBanner } from '../src/render/banner'
import { mascotLines, mascotWidth } from '../src/render/logo'

describe('welcome card layout', () => {
  test('keeps the marks compact and sizes them by their widest row', () => {
    expect(mascotLines('small')).toHaveLength(3)
    expect(mascotLines('compact')).toHaveLength(5)
    expect(mascotLines('full').length).toBeGreaterThanOrEqual(5)
    expect(mascotLines('full').length).toBeLessThanOrEqual(6)
    for (const size of ['small', 'compact', 'full'] as const) {
      expect(mascotWidth(size)).toBe(Math.max(...mascotLines(size).map((line) => Bun.stringWidth(line))))
    }
  })

  test('fits the greeting, metadata and command hints in ten aligned rows', () => {
    const { lastFrame, unmount } = render(
      <WelcomeBanner
        cliName="orchentra"
        cliVersion="1.2.3"
        model="claude-sonnet-4-6"
        providerName="anthropic"
        cwd={`/projects/${'a'.repeat(80)}/cli`}
        username="Sam"
        permissionMode="workspace-write"
        forceBordered
      />,
    )
    const card = Bun.stripANSI(lastFrame() ?? '')
    unmount()
    const lines = card.split('\n')
    expect(lines).toHaveLength(10)
    expect(lines[0]).toStartWith('╭─── ✻ Orchentra v1.2.3 ')
    for (const line of lines) expect(Bun.stringWidth(line)).toBe(Bun.stringWidth(lines[0]!))
    expect(card).toContain('Welcome back, Sam!')
    expect(card).toContain('Sonnet 4.6 · anthropic')
    expect(card).toContain('/cli')
    expect(card).toContain('Tips for getting started')
    for (const command of ['/help', '/model', '/status', '/review']) expect(card).toContain(command)
  })
})
