import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Runs `run` with a PATH that holds only the named shell. */
export function withOnlyShell<T>(shell: 'bash' | 'sh', run: () => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'orchentra-path-'))
  const path = process.env.PATH
  try {
    symlinkSync('/bin/sh', join(dir, shell))
    process.env.PATH = dir
    return run()
  } finally {
    process.env.PATH = path
    rmSync(dir, { recursive: true, force: true })
  }
}
