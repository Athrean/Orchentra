import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolContext } from '@orchentra/cli-core'
import { detectDefaultDiagnosticsCommand, parseDiagnostics, diagnosticsReport } from '../src/diagnostics'
import { diagnosticsTool } from '../src/tools/diagnostics-tool'

describe('parseDiagnostics', () => {
  test('parses a tsc error line into a structured diagnostic', () => {
    const raw = "src/foo.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'."
    expect(parseDiagnostics(raw)).toEqual([
      {
        file: 'src/foo.ts',
        line: 12,
        col: 5,
        severity: 'error',
        message: "TS2322: Type 'string' is not assignable to type 'number'.",
      },
    ])
  })

  test('parses warnings and a generic file:line:col form, ignoring noise', () => {
    const raw = [
      'Compiling...',
      'src/a.ts(2,1): warning TS6133: unused.',
      'src/b.ts:7:3: error: Unexpected token',
      '',
      'Found 2 errors.',
    ].join('\n')
    expect(parseDiagnostics(raw)).toEqual([
      { file: 'src/a.ts', line: 2, col: 1, severity: 'warning', message: 'TS6133: unused.' },
      { file: 'src/b.ts', line: 7, col: 3, severity: 'error', message: 'Unexpected token' },
    ])
  })
})

describe('compiler output', () => {
  test('clears a pending header on blank lines', () => {
    const raw = ['error: unrelated header', '', '  --> src/other.ts:1:2'].join('\n')
    expect(parseDiagnostics(raw)).toEqual([])
  })

  test('pairs each header with its primary location only', () => {
    const raw = [
      'error[E0308]: mismatched types',
      '  --> src/main.blood:14:9',
      '   |',
      '  --> src/other.blood:10:1',
      'warning: unused variable `x`',
      '  --> src/lib.rs:8:5',
      'error: aborting due to previous error',
      'other output',
      '  --> unrelated.rs:1:2',
    ].join('\r\n')
    expect(parseDiagnostics(raw)).toEqual([
      { file: 'src/main.blood', line: 14, col: 9, severity: 'error', message: 'mismatched types' },
      { file: 'src/lib.rs', line: 8, col: 5, severity: 'warning', message: 'unused variable `x`' },
    ])
  })

  test('parses colored compiler blocks and replaces a header without a location', () => {
    const raw = [
      'error: build failed',
      '\x1b[33mwarning[unused]\x1b[0m: unused binding',
      '  \x1b[34m-->\x1b[0m src/lib.rs:3:2',
    ].join('\n')
    expect(parseDiagnostics(raw)).toEqual([
      { file: 'src/lib.rs', line: 3, col: 2, severity: 'warning', message: 'unused binding' },
    ])
  })

  test('parses cargo short and go vet diagnostics alongside multiline output', () => {
    const report = diagnosticsReport(
      'src/lib.rs:8:5: error[E0308]: mismatched types\nerror[E0308]: mismatched types\n --> src/lib.rs:8:5\n' +
        '# example\n./main.go:4:3: unreachable code',
    )
    expect(report.diagnostics).toEqual([
      { file: 'src/lib.rs', line: 8, col: 5, severity: 'error', message: 'mismatched types' },
      { file: './main.go', line: 4, col: 3, severity: 'error', message: 'unreachable code' },
    ])
  })

  test('parses go vet lines with an optional vet prefix', () => {
    expect(parseDiagnostics('vet: ./pkg/main.go:4:3: unreachable code')).toEqual([
      { file: './pkg/main.go', line: 4, col: 3, severity: 'error', message: 'unreachable code' },
    ])
  })
})

describe('workspace diagnostics command', () => {
  let cwd: string
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'diagnostics-'))
  })
  afterEach(() => rmSync(cwd, { recursive: true, force: true }))

  test('explicit root markers take priority over loose Blood sources', () => {
    expect(detectDefaultDiagnosticsCommand(cwd)).toBe('tsc --noEmit')
    mkdirSync(join(cwd, 'src'))
    for (const [file, command] of [
      ['src/main.blood', 'blood check'],
      ['go.mod', 'go vet ./...'],
      ['Cargo.toml', 'cargo check --message-format=short'],
      ['tsconfig.json', 'tsc --noEmit'],
      ['Blood.toml', 'blood check'],
    ]) {
      writeFileSync(join(cwd, file), '')
      expect(detectDefaultDiagnosticsCommand(cwd)).toBe(command)
    }
  })

  test('empty and omitted commands use detection and still pass through validation', async () => {
    writeFileSync(join(cwd, 'lib.blood'), '')
    expect(detectDefaultDiagnosticsCommand(cwd)).toBe('blood check')
    writeFileSync(join(cwd, 'Cargo.toml'), '')
    const ctx: ToolContext = { sessionId: 'diag-test', cwd, permissionMode: 'read-only' }
    for (const args of [{}, { command: '  ' }]) {
      const result = await diagnosticsTool.execute(args, ctx)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('cargo')
    }
    const override = await diagnosticsTool.execute({ command: 'echo "file.go:1:1: bad"' }, ctx)
    expect(override.content).toContain('file.go:1:1: error: bad')
  })

  test('non-zero exit with no parsed diagnostics is an error with the output tail', async () => {
    const ctx: ToolContext = { sessionId: 'diag-test', cwd, permissionMode: 'workspace-write' }
    const result = await diagnosticsTool.execute(
      { command: "echo 'linker error: missing symbol' >&2; exit 3" },
      ctx,
    )
    expect(result.isError).toBe(true)
    expect(result.content).toContain('exited with code 3')
    expect(result.content).toContain('linker error: missing symbol')
    expect(result.content).not.toBe('no diagnostics')
  })
})

describe('diagnosticsReport', () => {
  test('dedupes, orders errors before warnings, and summarizes', () => {
    const raw = [
      'src/a.ts(2,1): warning TS6133: unused.',
      'src/b.ts(5,3): error TS2322: bad type.',
      'src/b.ts(5,3): error TS2322: bad type.',
    ].join('\n')
    const r = diagnosticsReport(raw)
    expect(r.errors).toBe(1)
    expect(r.warnings).toBe(1)
    expect(r.diagnostics.map((d) => d.severity)).toEqual(['error', 'warning'])
    expect(r.text).toContain('src/b.ts:5:3: error: TS2322: bad type.')
    expect(r.text).toContain('1 error, 1 warning')
  })

  test('reports a clean run', () => {
    expect(diagnosticsReport('Compiling...\nDone.').text).toBe('no diagnostics')
  })

  test('caps the rendered list and notes how many are hidden', () => {
    const lines = Array.from({ length: 5 }, (_, i) => `src/f${i}.ts(1,1): error TSX: msg${i}.`)
    const r = diagnosticsReport(lines.join('\n'), 3)
    expect(r.errors).toBe(5)
    expect((r.text.match(/ error: /g) ?? []).length).toBe(3)
    expect(r.text).toContain('+2 more')
  })
})

describe('diagnosticsTool permission gate', () => {
  const ctx = (permissionMode?: 'read-only' | 'workspace-write'): ToolContext => ({
    sessionId: 'diag-test',
    cwd: '/tmp',
    permissionMode,
  })

  test('blocks a write command override in read-only mode', async () => {
    const result = await diagnosticsTool.execute({ command: 'rm -rf build' }, ctx('read-only'))
    expect(result.isError).toBe(true)
    expect(result.content).toContain('blocked')
  })

  test('blocks a write redirection override in read-only mode', async () => {
    const result = await diagnosticsTool.execute({ command: 'tsc --noEmit > /tmp/out' }, ctx('read-only'))
    expect(result.isError).toBe(true)
    expect(result.content).toContain('blocked')
  })

  test('a read-only override still runs', async () => {
    const result = await diagnosticsTool.execute({ command: 'echo "src/a.ts(1,1): error TS1: bad."' }, ctx('read-only'))
    expect(result.isError).toBe(false)
    expect(result.content).toContain('error')
  })
})
