import { createHash } from 'node:crypto'
import { constants, lstatSync, realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export interface ToolResultPathOptions {
  /** Explicit recovery root override; defaults to a temp dir outside the repo. */
  rootDir?: string
}

function recoveryRoot(): string {
  return join(tmpdir(), 'orchentra-tool-output')
}

function sanitizeSegment(value: string): string {
  const sanitized = value.replace(/[^a-zA-Z0-9._-]/g, '_')
  if (sanitized.length === 0 || sanitized === '.' || sanitized === '..') return '_'
  return sanitized
}

// Sanitizing alone maps `run:1` and `run_1` to one folder; the hash of the raw id keeps them apart.
function sessionSegment(sessionId: string): string {
  const hash = createHash('sha256').update(sessionId).digest('hex').slice(0, 12)
  return `${sanitizeSegment(sessionId)}-${hash}`
}

// Deterministic from ids alone so a caller can compute it before deciding
// whether a write is actually needed (only on trim, not on every tool call).
// Defaults outside the repo working tree so recovery files never dirty
// `git status`; pass a root override to opt into a custom location.
export function toolResultPath(
  _cwd: string,
  sessionId: string,
  toolCallId: string,
  root: ToolResultPathOptions | string = {},
): string {
  const override = typeof root === 'string' ? root : root.rootDir
  const base = override ?? recoveryRoot()
  return join(base, sessionSegment(sessionId), 'tool-results', `${sanitizeSegment(toolCallId)}.txt`)
}

/**
 * The folder of a `toolResultPath` result, or null when it is missing or any
 * part from the recovery root down is a symlink, which could lead into another
 * session or out of the root.
 */
export function verifiedRecoveryDir(path: string): string | null {
  const dir = dirname(path)
  const session = dirname(dir)
  const base = dirname(session)
  try {
    if (lstatSync(base).isSymbolicLink()) return null
    return realpathSync(dir) === join(realpathSync(base), basename(session), basename(dir)) ? dir : null
  } catch {
    return null
  }
}

export async function persistOriginalToolOutput(path: string, content: string): Promise<void> {
  const dir = dirname(path)
  const session = dirname(dir)
  const base = dirname(session)
  await mkdir(dirname(base), { recursive: true, mode: 0o700 })
  // One level at a time: a recursive mkdir would create folders inside a symlink's target before any check ran.
  for (const segment of [base, session, dir]) {
    await mkdir(segment, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    if (lstatSync(segment).isSymbolicLink()) throw new Error(`recovery dir is reached through a symlink: ${segment}`)
  }
  // O_NOFOLLOW: a symlink planted at the file itself fails the open instead of overwriting its target.
  const flag = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW
  await writeFile(path, content, { encoding: 'utf8', flag })
}
