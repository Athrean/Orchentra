import { afterEach, describe, expect, test } from 'bun:test'
import { THEME, modeAccent, setActiveTheme, statusGlyph } from '../src/tui/theme'
import { DEFAULT_THEME, THEMES } from '../src/tui/theme-registry'

describe('THEME tokens', () => {
  test('exposes a single brand-green hex used everywhere', () => {
    expect(THEME.brand).toMatch(/^#[0-9a-f]{6}$/i)
  })

  test('the default theme is the terracotta claude palette', () => {
    expect(DEFAULT_THEME).toBe('claude')
    expect(THEMES[DEFAULT_THEME].brand).toBe('#D97757')
  })

  test('dark theme uses the marketing green', () => {
    expect(THEMES.dark.brand).toBe('#10A37F')
  })

  test('spinner frames are non-empty single-char strings', () => {
    expect(THEME.spinner.length).toBeGreaterThan(0)
    for (const f of THEME.spinner) expect(f.length).toBe(1)
  })

  test('separator and rule chars are single-cell glyphs', () => {
    expect(THEME.separator.length).toBe(1)
    expect(THEME.rule.length).toBe(1)
  })
})

describe('modeAccent', () => {
  test('maps each PermissionMode to a colour name or hex', () => {
    expect(modeAccent('read-only')).toBeDefined()
    expect(modeAccent('workspace-write')).toBe(THEME.brand)
    expect(modeAccent('allow')).toBe(THEME.warn)
    expect(modeAccent('danger-full-access')).toBe(THEME.danger)
    expect(modeAccent('prompt')).toBeDefined()
  })
})

describe('setActiveTheme', () => {
  // Always restore the default so the module-global THEME does not leak a
  // non-default palette into the other suites.
  afterEach(() => setActiveTheme(DEFAULT_THEME))

  test('swaps the live THEME binding so every consumer restyles', () => {
    expect(THEME.brand).toBe(THEMES[DEFAULT_THEME].brand)
    setActiveTheme('high-contrast')
    expect(THEME.brand).toBe(THEMES['high-contrast'].brand)
    expect(THEME.danger).toBe(THEMES['high-contrast'].danger)
  })

  test('restores cleanly to dark', () => {
    setActiveTheme('solarized-dark')
    setActiveTheme('dark')
    expect(THEME.brand).toBe(THEMES.dark.brand)
    expect(THEME.brand).toBe('#10A37F')
  })
})

describe('statusGlyph', () => {
  test('idle/running/cancelling each return a glyph', () => {
    expect(statusGlyph('idle').length).toBeGreaterThan(0)
    expect(statusGlyph('running').length).toBeGreaterThan(0)
    expect(statusGlyph('cancelling').length).toBeGreaterThan(0)
  })
})
