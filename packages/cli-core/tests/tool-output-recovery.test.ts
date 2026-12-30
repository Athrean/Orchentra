import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { persistOriginalToolOutput, toolResultPath } from '../src/runtime/tool-output-recovery'

// Session folders carry a hash of the raw id, so sanitizing cannot merge two ids.
const sessionDir = (name: string, raw: string): string =>
  `${name}-${createHash('sha256').update(raw).digest('hex').slice(0, 12)}`

describe('toolResultPath', () => {
  test('is deterministic and defaults outside the repo working tree', () => {
    const path = toolResultPath('/repo', 'session-1', 'call-1')
    expect(path).toBe(toolResultPath('/repo', 'session-1', 'call-1'))
    expect(path).toBe(
      join(tmpdir(), 'orchentra-tool-output', sessionDir('session-1', 'session-1'), 'tool-results', 'call-1.txt'),
    )
    expect(path.startsWith('/repo')).toBe(false)
    expect(path).not.toContain(join('/repo', '.orchentra'))
  })

  test('sanitizes session and tool-call ids before constructing the path', () => {
    const path = toolResultPath('/repo', 'session/1', 'call:../../evil\nid')
    expect(path).toBe(
      join(
        tmpdir(),
        'orchentra-tool-output',
        sessionDir('session_1', 'session/1'),
        'tool-results',
        'call_.._.._evil_id.txt',
      ),
    )
    expect(path.startsWith(join(tmpdir(), 'orchentra-tool-output'))).toBe(true)
    expect(path).not.toContain('/repo')
    const dotDot = toolResultPath('/repo', '..', '..')
    expect(dotDot).toBe(join(tmpdir(), 'orchentra-tool-output', sessionDir('_', '..'), 'tool-results', '_.txt'))
  })

  test('gives distinct session ids distinct folders when they sanitize alike', () => {
    expect(toolResultPath('/repo', 'run:1', 'c1')).not.toBe(toolResultPath('/repo', 'run_1', 'c1'))
  })

  test('honors an explicit root override', () => {
    expect(toolResultPath('/repo', 's1', 'c1', { rootDir: '/custom/root' })).toBe(
      join('/custom/root', sessionDir('s1', 's1'), 'tool-results', 'c1.txt'),
    )
    expect(toolResultPath('/repo', 's1', 'c1', '/custom/root')).toBe(
      join('/custom/root', sessionDir('s1', 's1'), 'tool-results', 'c1.txt'),
    )
  })
})

describe('persistOriginalToolOutput', () => {
  test('writes the full untrimmed content to the computed path, creating parent dirs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tool-output-recovery-'))
    try {
      const path = toolResultPath('/repo', 'session-1', 'call-1', { rootDir: root })
      const original = 'H'.repeat(50) + 'M'.repeat(900) + 'T'.repeat(50)
      await persistOriginalToolOutput(path, original)
      const written = await readFile(path, 'utf8')
      expect(written).toBe(original)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('creates recovery dirs readable by the owner only', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tool-output-recovery-'))
    try {
      const path = toolResultPath('/repo', 's1', 'c1', { rootDir: join(root, 'base') })
      await persistOriginalToolOutput(path, 'x')
      for (const dir of [dirname(path), dirname(dirname(path)), join(root, 'base')]) {
        expect((await stat(dir)).mode & 0o777).toBe(0o700)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('overwrites an existing recovery file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tool-output-recovery-'))
    try {
      const path = toolResultPath('/repo', 's1', 'c1', { rootDir: root })
      await persistOriginalToolOutput(path, 'a longer first output')
      await persistOriginalToolOutput(path, 'second')
      expect(await readFile(path, 'utf8')).toBe('second')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  for (const exists of [true, false]) {
    test(`refuses to write through a symlinked recovery file (target ${exists ? 'exists' : 'missing'})`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'tool-output-recovery-'))
      try {
        const path = toolResultPath('/repo', 's1', 'c1', { rootDir: join(root, 'base') })
        const target = join(root, 'target.txt')
        if (exists) await writeFile(target, 'untouched')
        await mkdir(dirname(path), { recursive: true })
        await symlink(target, path)
        await expect(persistOriginalToolOutput(path, 'secret')).rejects.toThrow('ELOOP')
        if (exists) expect(await readFile(target, 'utf8')).toBe('untouched')
        else expect(await readdir(root)).not.toContain('target.txt')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    })
  }

  for (const linked of ['base', 'session', 'tool-results'] as const) {
    test(`refuses to write through a symlinked ${linked} dir`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'tool-output-recovery-'))
      try {
        const path = toolResultPath('/repo', 's1', 'c1', { rootDir: join(root, 'base') })
        const link = { base: join(root, 'base'), session: dirname(dirname(path)), 'tool-results': dirname(path) }[
          linked
        ]
        const elsewhere = join(root, 'elsewhere')
        await mkdir(elsewhere)
        await mkdir(dirname(link), { recursive: true })
        await symlink(elsewhere, link)
        await expect(persistOriginalToolOutput(path, 'secret')).rejects.toThrow('symlink')
        expect(await readdir(elsewhere)).toEqual([])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    })
  }
})
