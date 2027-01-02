import { describe, expect, test } from 'bun:test'
import React from 'react'
import { render as inkRender } from 'ink-testing-library'
import { renderBannerFrame, WelcomeBanner } from '../src/render/banner'
import { ORCA_POSES, ORCA_ROWS, ORCA_WIDTH, orcaCells } from '../src/render/logo'
import { Transcript } from '../src/tui/components/Transcript'
import type { TranscriptRow } from '../src/tui/types'

describe('WelcomeBanner', () => {
  const baseOpts = {
    cliName: 'orchentra',
    cliVersion: '0.1.0',
    model: 'claude-sonnet-4-6',
    permissionMode: 'workspace-write' as const,
    cwd: '/tmp/example',
  }

  test('produces multi-line output including the product name and version', () => {
    const out = runWith({ NO_COLOR: '1' }, () => renderFrame(baseOpts))
    const lines = out.trim().split('\n')
    expect(lines.length).toBeGreaterThanOrEqual(3)
    expect(out).toContain('Orchentra')
    expect(out).toContain('v0.1.0')
  })

  test('puts the orca beside three lines: name, model, folder', () => {
    const lines = runWith({ NO_COLOR: '1' }, () => renderFrame(baseOpts))
      .split('\n')
      .filter((l) => l.trim())
    expect(lines).toHaveLength(ORCA_ROWS)
    expect(lines[1]).toMatch(/█.*Orchentra v0\.1\.0/)
    expect(lines[2]).toMatch(/█.*Sonnet 4\.6 · anthropic/)
    expect(lines[3]).toContain('/tmp/example')
  })

  test('a narrow terminal drops the orca and keeps every line inside it', async () => {
    const cwd = `/projects/${'a'.repeat(80)}/cli`
    const out = Bun.stripANSI(await withStdoutSize(40, 40, () => renderBannerFrame({ ...baseOpts, cwd })))
    expect(out).not.toContain('█')
    expect(out).toContain('Orchentra v0.1.0')
    expect(out).toContain('/cli')
    for (const line of out.split('\n')) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(40)
  })

  test('a transient one-column terminal has no negative widths or overflowing title', async () => {
    const out = Bun.stripANSI(await withStdoutSize(1, 40, () => renderBannerFrame(baseOpts)))
    for (const line of out.split('\n')) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(1)
  })

  test('a white patch never touches open water, where it would leak a white cell', () => {
    for (const pixels of ORCA_POSES) {
      for (const row of pixels) expect(row).toHaveLength(ORCA_WIDTH)
      for (const cell of orcaCells(pixels).flat()) if (cell.patch) expect(cell.glyph).toMatch(/[▀▄]/)
    }
  })

  test('reduced motion commits the resting mascot immediately and shows a readable model', () => {
    const app = runWith({ ORCHENTRA_REDUCED_MOTION: '1' }, () =>
      inkRender(
        <Transcript
          generation={0}
          streamingRowId={null}
          banner={{ ...baseOpts, model: 'gpt-6.3-astra', providerName: 'openai', effort: 'medium' }}
          intro
          rows={[]}
        />,
      ),
    )
    try {
      const frame = Bun.stripANSI(app.lastFrame() ?? '')
      expect(frame).toContain('█')
      expect(frame).toContain('GPT-6.3 Astra · OpenAI · medium')
    } finally {
      app.unmount()
    }
  })

  test('the entrance swims in, then commits the banner exactly once', async () => {
    const view = (rows: TranscriptRow[]): React.ReactElement => (
      <Transcript generation={0} streamingRowId={null} banner={baseOpts} intro rows={rows} />
    )
    const app = runWith({ TERM: 'xterm-256color' }, () => inkRender(view([])))
    const first = app.lastFrame() ?? ''
    expect(first).toContain('v0.1.0')
    expect(first).not.toContain('█')
    await Bun.sleep(1600)
    expect(app.lastFrame()).toContain('█')
    app.rerender(view([{ kind: 'user', id: 'u', text: 'hello' }]))
    const settled = app.lastFrame() ?? ''
    expect(settled.split('v0.1.0')).toHaveLength(2)
    expect(settled.indexOf('v0.1.0')).toBeLessThan(settled.indexOf('hello'))
    app.unmount()
  })

  test('sending a message during the entrance keeps the banner above it', () => {
    const view = (rows: TranscriptRow[]): React.ReactElement => (
      <Transcript generation={0} streamingRowId={null} banner={baseOpts} intro rows={rows} />
    )
    const app = runWith({ TERM: 'xterm-256color' }, () => inkRender(view([])))
    app.rerender(view([{ kind: 'user', id: 'u', text: 'hello' }]))
    const out = app.lastFrame() ?? ''
    expect(out.split('v0.1.0')).toHaveLength(2)
    expect(out).toContain('█')
    expect(out.indexOf('v0.1.0')).toBeLessThan(out.indexOf('hello'))
    app.unmount()
  })

  test('shows the human-readable model name and provider on the meta line', () => {
    const out = runWith({ NO_COLOR: '1' }, () => renderFrame({ ...baseOpts, providerName: 'anthropic' }))
    expect(out).toContain('Sonnet 4.6')
    expect(out).not.toContain('claude-sonnet-4-6')
    expect(out).toContain('anthropic')
  })

  test('appends the effort tier to the meta line when set', () => {
    const out = runWith({ NO_COLOR: '1', TERM_PROGRAM: 'vscode' }, () => renderFrame({ ...baseOpts, effort: 'high' }))
    expect(out).toContain('Sonnet 4.6 · anthropic · high')
  })

  test('falls back to the raw id when the model is unknown', () => {
    const out = runWith({ NO_COLOR: '1' }, () =>
      renderFrame({ ...baseOpts, model: 'self-hosted-llama-7b', providerName: 'local' }),
    )
    expect(out).toContain('self-hosted-llama-7b')
  })

  test('shortens the home directory to ~ in the cwd line', () => {
    const home = process.env.HOME ?? '/home/u'
    const out = runWith({ NO_COLOR: '1', HOME: home }, () => renderFrame({ ...baseOpts, cwd: `${home}/projects/foo` }))
    expect(out).toContain('~/projects/foo')
    expect(out).not.toContain(home)
  })
})

function renderFrame(opts: Parameters<typeof WelcomeBanner>[0]): string {
  const { lastFrame } = inkRender(<WelcomeBanner {...opts} />)
  return lastFrame() ?? ''
}

async function withStdoutSize<T>(columns: number, rows: number, fn: () => Promise<T>): Promise<T> {
  const descColumns = Object.getOwnPropertyDescriptor(process.stdout, 'columns')
  const descRows = Object.getOwnPropertyDescriptor(process.stdout, 'rows')
  Object.defineProperty(process.stdout, 'columns', { value: columns, configurable: true })
  Object.defineProperty(process.stdout, 'rows', { value: rows, configurable: true })
  try {
    return await fn()
  } finally {
    if (descColumns) Object.defineProperty(process.stdout, 'columns', descColumns)
    if (descRows) Object.defineProperty(process.stdout, 'rows', descRows)
  }
}

function runWith<T>(env: Record<string, string>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {}
  const touched = ['ORCHENTRA_REDUCED_MOTION', 'NO_COLOR', 'FORCE_COLOR', 'COLORTERM', 'TERM', 'TERM_PROGRAM', 'HOME']
  for (const key of touched) saved[key] = process.env[key]
  for (const key of touched) delete process.env[key]
  for (const [k, v] of Object.entries(env)) process.env[k] = v
  try {
    return fn()
  } finally {
    for (const key of touched) {
      const prev = saved[key]
      if (prev === undefined) delete process.env[key]
      else process.env[key] = prev
    }
  }
}
