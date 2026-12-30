// Workspace diagnostics: parse a type/lint command's output into structured,
// deduped, capped findings. The diagnostics tool pipes command output through
// diagnosticsReport to show errors and warnings without compiler noise.

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

function hasBloodSource(dir: string): boolean {
  try {
    return readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isFile() && entry.name.endsWith('.blood'))
  } catch {
    return false
  }
}

export function detectDefaultDiagnosticsCommand(cwd: string): string {
  if (existsSync(join(cwd, 'Blood.toml'))) return 'blood check'
  if (existsSync(join(cwd, 'tsconfig.json'))) return 'tsc --noEmit'
  if (existsSync(join(cwd, 'Cargo.toml'))) return 'cargo check --message-format=short'
  if (existsSync(join(cwd, 'go.mod'))) return 'go vet ./...'
  if (hasBloodSource(cwd) || hasBloodSource(join(cwd, 'src'))) return 'blood check'
  return 'tsc --noEmit'
}

export type Severity = 'error' | 'warning'

export interface Diagnostic {
  file: string
  line: number
  col?: number
  severity: Severity
  message: string
}

// tsc:      src/foo.ts(12,5): error TS2322: message
const TSC_RE = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(.+)$/
// generic:  src/b.ts:7:3: error: message   (gcc/clang/eslint-unix style)
const COLON_RE = /^(.+?):(\d+):(\d+):\s+(error|warning):\s+(.+)$/

const HEADER_RE = /^(error|warning)(?:\[[^\]]+\])?:\s+(.+)$/
const LOCATION_RE = /^-->\s+(.+):(\d+):(\d+)$/
const CARGO_SHORT_RE = /^(.+?):(\d+):(\d+):\s+(error|warning)\[[^\]]+\]:\s+(.+)$/
const GO_VET_RE = /^(?:vet:\s+)?(.+?\.go):(\d+):(\d+):\s+(.+)$/

export function parseDiagnostics(raw: string): Diagnostic[] {
  const out: Diagnostic[] = []
  let pending: Pick<Diagnostic, 'severity' | 'message'> | undefined
  for (const lineText of stripVTControlCharacters(raw).split('\n')) {
    const line = lineText.trim()
    if (!line) {
      pending = undefined
      continue
    }
    if (pending) {
      const loc = LOCATION_RE.exec(line)
      if (loc) out.push({ ...pending, file: loc[1]!, line: Number(loc[2]), col: Number(loc[3]) })
      pending = undefined
      if (loc) continue
    }
    const header = HEADER_RE.exec(line)
    if (header) {
      pending = { severity: header[1] as Severity, message: header[2]! }
      continue
    }
    const m = TSC_RE.exec(line) ?? COLON_RE.exec(line) ?? CARGO_SHORT_RE.exec(line)
    if (m) {
      out.push({
        file: m[1]!,
        line: Number(m[2]),
        col: Number(m[3]),
        severity: m[4] as Severity,
        message: m[5]!,
      })
      continue
    }
    const vet = GO_VET_RE.exec(line)
    if (vet) out.push({ file: vet[1]!, line: Number(vet[2]), col: Number(vet[3]), severity: 'error', message: vet[4]! })
  }
  return out
}

export interface DiagnosticsReport {
  /** Deduped, errors-first, NOT capped. */
  diagnostics: Diagnostic[]
  errors: number
  warnings: number
  /** Formatted for display, capped at `max` lines with a "+N more" note. */
  text: string
}

function key(d: Diagnostic): string {
  return `${d.file}:${d.line}:${d.col ?? ''}:${d.severity}:${d.message}`
}

function render(d: Diagnostic): string {
  const loc = d.col === undefined ? `${d.file}:${d.line}` : `${d.file}:${d.line}:${d.col}`
  return `${loc}: ${d.severity}: ${d.message}`
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

/** Parse → dedupe → order errors-first → cap → format. The substance of the `diagnostics` tool. */
export function diagnosticsReport(raw: string, max = 50): DiagnosticsReport {
  const seen = new Set<string>()
  const deduped: Diagnostic[] = []
  for (const d of parseDiagnostics(raw)) {
    const k = key(d)
    if (seen.has(k)) continue
    seen.add(k)
    deduped.push(d)
  }
  deduped.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1))

  const errors = deduped.filter((d) => d.severity === 'error').length
  const warnings = deduped.length - errors

  if (deduped.length === 0) {
    return { diagnostics: deduped, errors, warnings, text: 'no diagnostics' }
  }

  const shown = deduped.slice(0, max).map(render)
  const hidden = deduped.length - shown.length
  if (hidden > 0) shown.push(`… +${hidden} more`)
  shown.push(`${plural(errors, 'error')}, ${plural(warnings, 'warning')}`)

  return { diagnostics: deduped, errors, warnings, text: shown.join('\n') }
}
