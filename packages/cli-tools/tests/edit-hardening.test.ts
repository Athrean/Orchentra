import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { editFileInWorkspace, readFileInWorkspace, writeFileInWorkspace, contentHash } from '../src/file-ops'
import { fileEditTool } from '../src/tools/file-edit-tool'
import { fileReadTool } from '../src/tools/file-read-tool'
import { DefaultToolRegistry } from '../src/tool-registry'
import type { SharedToolState, ToolContext, ToolResult } from '@orchentra/cli-core'

function tempWorkspace(): string {
  return mkdtempSync(join(tmpdir(), 'edit-hardening-'))
}

function sharedState(): SharedToolState {
  return {
    taskStore: {
      create: () => {
        throw new Error('unused')
      },
      get: () => undefined,
      list: () => [],
      update: () => {},
      cancel: () => {},
    },
    todos: [],
    agentCounter: 0,
    planMode: false,
    fileReadHashes: new Map(),
  }
}

describe('unique-match rejection', () => {
  test('ambiguous old_string is rejected with the occurrence count', async () => {
    const cwd = tempWorkspace()
    writeFileSync(join(cwd, 'a.txt'), 'foo bar foo baz foo')

    await expect(editFileInWorkspace('a.txt', 'foo', 'qux', false, cwd)).rejects.toThrow(/matches 3 times/)
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('foo bar foo baz foo')
  })

  test('replace_all accepts multiple occurrences', async () => {
    const cwd = tempWorkspace()
    writeFileSync(join(cwd, 'a.txt'), 'foo bar foo')

    await editFileInWorkspace('a.txt', 'foo', 'qux', true, cwd)
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('qux bar qux')
  })

  test('unique match still edits', async () => {
    const cwd = tempWorkspace()
    writeFileSync(join(cwd, 'a.txt'), 'alpha beta gamma')

    await editFileInWorkspace('a.txt', 'beta', 'delta', false, cwd)
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('alpha delta gamma')
  })
})

describe('stale-read guard', () => {
  test('edit is rejected when the file changed since the recorded read', async () => {
    const cwd = tempWorkspace()
    const path = join(cwd, 'b.txt')
    writeFileSync(path, 'original content')
    const hashes = new Map<string, string>()

    await readFileInWorkspace('b.txt', cwd, undefined, undefined, hashes)
    writeFileSync(path, 'changed underneath')

    await expect(editFileInWorkspace('b.txt', 'changed', 'edited', false, cwd, hashes)).rejects.toThrow(/stale read/)
    expect(readFileSync(path, 'utf8')).toBe('changed underneath')
  })

  test('edit after a fresh read succeeds and re-arms for consecutive edits', async () => {
    const cwd = tempWorkspace()
    const path = join(cwd, 'c.txt')
    writeFileSync(path, 'one two three')
    const hashes = new Map<string, string>()

    await readFileInWorkspace('c.txt', cwd, undefined, undefined, hashes)
    await editFileInWorkspace('c.txt', 'one', '1', false, cwd, hashes)
    await editFileInWorkspace('c.txt', 'two', '2', false, cwd, hashes)
    expect(readFileSync(path, 'utf8')).toBe('1 2 three')
  })

  test('a write updates the recorded hash so a following edit is not stale', async () => {
    const cwd = tempWorkspace()
    const hashes = new Map<string, string>()

    await writeFileInWorkspace('d.txt', 'written fresh', cwd, hashes)
    await editFileInWorkspace('d.txt', 'fresh', 'anew', false, cwd, hashes)
    expect(readFileSync(join(cwd, 'd.txt'), 'utf8')).toBe('written anew')
  })

  test('no recorded hash means no guard (back-compat for unread files)', async () => {
    const cwd = tempWorkspace()
    writeFileSync(join(cwd, 'e.txt'), 'never read')

    await editFileInWorkspace('e.txt', 'never', 'not', false, cwd, new Map())
    expect(readFileSync(join(cwd, 'e.txt'), 'utf8')).toBe('not read')
  })

  test('read tool records the full-file hash into shared state; edit tool honors it', async () => {
    const cwd = tempWorkspace()
    const path = join(cwd, 'f.txt')
    writeFileSync(path, 'line1\nline2\nline3\n')
    const state = sharedState()
    const ctx: ToolContext = { sessionId: 'test', cwd, sharedState: state }

    // Partial read must still record the FULL file hash.
    await fileReadTool.execute({ path: 'f.txt', offset: 0, limit: 1 }, ctx)
    expect(state.fileReadHashes!.get(path)).toBe(contentHash('line1\nline2\nline3\n'))

    writeFileSync(path, 'line1\nCHANGED\nline3\n')
    const result = await fileEditTool.execute({ path: 'f.txt', old_string: 'line3', new_string: 'line4' }, ctx)
    expect(result.isError).toBe(true)
    expect(result.content).toContain('stale read')
  })
})

describe('atomic writes', () => {
  test('no temp files remain after writes and edits', async () => {
    const cwd = tempWorkspace()
    await writeFileInWorkspace('g.txt', 'v1', cwd)
    await editFileInWorkspace('g.txt', 'v1', 'v2', false, cwd)

    expect(readFileSync(join(cwd, 'g.txt'), 'utf8')).toBe('v2')
    expect(readdirSync(cwd)).toEqual(['g.txt'])
  })
})

describe('edit_file batches', () => {
  const registry = new DefaultToolRegistry()

  function fixture(original: string): {
    path: string
    hashes: Map<string, string>
    run: (fields: Record<string, unknown>) => Promise<ToolResult>
  } {
    const cwd = tempWorkspace()
    const path = join(cwd, 'batch.txt')
    const state = sharedState()
    const hashes = state.fileReadHashes!
    const ctx: ToolContext = { sessionId: 'test', cwd, sharedState: state }
    writeFileSync(path, original)
    hashes.set(path, contentHash(original))
    const run = (fields: Record<string, unknown>): Promise<ToolResult> =>
      registry.execute('edit_file', { path: 'batch.txt', ...fields }, ctx)
    return { path, hashes, run }
  }

  test('applies ordered edits in one write and reports the net diff', async () => {
    const middle = Array.from({ length: 8 }, (_, i) => `line ${i + 1}`).join('\n')
    const { path, hashes, run } = fixture(`alpha\n${middle}\nomega\n`)
    const final = `first\n${middle}\nlast\n`
    const write = spyOn(Bun, 'write')
    try {
      const result = await run({
        edits: [
          { old_string: 'alpha', new_string: 'intermediate' },
          { old_string: 'intermediate', new_string: 'first' },
          { old_string: 'omega', new_string: 'last' },
        ],
      })

      expect(result.isError).toBe(false)
      expect(write).toHaveBeenCalledTimes(1)
      expect(write.mock.calls[0]?.[1]).toBe(final)
      expect(readFileSync(path, 'utf8')).toBe(final)
      expect(hashes.get(path)).toBe(contentHash(final))
      expect(result.artifacts).toEqual([{ uri: path, kind: 'file', action: 'modified' }])
      expect(result.evidence).toEqual([
        {
          kind: 'diff',
          summary: `2 hunk(s) applied to ${path}`,
          detail: [
            {
              oldStart: 1,
              oldLines: 4,
              newStart: 1,
              newLines: 4,
              lines: ['-alpha', '+first', ' line 1', ' line 2', ' line 3'],
            },
            {
              oldStart: 7,
              oldLines: 5,
              newStart: 7,
              newLines: 5,
              lines: [' line 6', ' line 7', ' line 8', '-omega', '+last', ' '],
            },
          ],
        },
      ])
    } finally {
      write.mockRestore()
    }
  })

  test('reports a first-edit failure without suggesting there were preceding edits', async () => {
    const { run } = fixture('alpha')
    const result = await run({ edits: [{ old_string: 'missing', new_string: 'first' }] })
    expect(result.content).toContain('edits[0]: old_string not found')
    expect(result.content).toContain('no edits were written')
    expect(result.content).not.toContain('preceding')
  })

  test('explains shifted line numbers after rolling back a multiline insertion', async () => {
    const original = 'alpha\nreturn currentValue\n'
    const { path, run } = fixture(original)
    const result = await run({
      edits: [
        { old_string: 'alpha', new_string: 'alpha\ninserted one\ninserted two' },
        { old_string: 'return curentValue', new_string: 'return nextValue' },
      ],
    })

    expect(result.isError).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(original)
    expect(result.content).toContain('edits[1]: old_string not found')
    expect(result.content).toContain('3|inserted two\n4|return currentValue')
    expect(result.content).toContain('no edits were written')
    expect(result.content).toContain('line numbers and context reflect preceding in-memory edits')
    expect(result.content).toContain('resend the full batch')
  })

  test('rejects edits that cancel each other without writing', async () => {
    const { run } = fixture('alpha')
    const write = spyOn(Bun, 'write')
    try {
      const result = await run({
        edits: [
          { old_string: 'alpha', new_string: 'beta' },
          { old_string: 'beta', new_string: 'alpha' },
        ],
      })
      expect(result.isError).toBe(true)
      expect(result.content).toContain('edits produced no changes')
      expect(write).not.toHaveBeenCalled()
    } finally {
      write.mockRestore()
    }
  })

  test('a missing second match reports its seven-line window and rolls back the batch', async () => {
    const original = 'alpha\none\ntwo\nthree\nreturn currentValue\nfive\nsix\nseven\neight\n'
    const { path, hashes, run } = fixture(original)
    const write = spyOn(Bun, 'write')
    try {
      const result = await run({
        edits: [
          { old_string: 'alpha', new_string: 'first' },
          { old_string: 'return curentValue', new_string: 'return nextValue' },
        ],
      })

      expect(result.isError).toBe(true)
      expect(result.content).toContain('edits[1]: old_string not found')
      expect(result.content).toContain('2|one\n3|two\n4|three\n5|return currentValue\n6|five\n7|six\n8|seven')
      expect(write).not.toHaveBeenCalled()
      expect(readFileSync(path, 'utf8')).toBe(original)
      expect(hashes.get(path)).toBe(contentHash(original))
      expect(result.evidence).toBeUndefined()
      expect(result.artifacts).toBeUndefined()
    } finally {
      write.mockRestore()
    }
  })

  test('preserves CRLF and literal dollar replacements', async () => {
    const { path, run } = fixture('alpha\r\nbeta\r\nrepeat\r\nrepeat\r\n')
    const result = await run({
      edits: [
        { old_string: 'alpha\nbeta', new_string: '$&\nfirst' },
        { old_string: 'repeat', new_string: '$$', replace_all: true },
      ],
    })

    expect(result.isError).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe('$&\r\nfirst\r\n$$\r\n$$\r\n')
  })

  test('retains CRLF when an intermediate edit removes all line endings', async () => {
    const { path, run } = fixture('alpha\r\nbeta\r\n')
    const result = await run({
      edits: [
        { old_string: 'alpha\nbeta\n', new_string: 'intermediate' },
        { old_string: 'intermediate', new_string: 'first\nsecond\n' },
      ],
    })

    expect(result.isError).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe('first\r\nsecond\r\n')
  })

  test.each([
    ['edits[1]: old_string matches 2 times', { old_string: 'repeat', new_string: 'updated' }],
    ['edits[1]: old_string must be a non-empty string', { old_string: '', new_string: 'updated' }],
    ['edits[1]: new_string must be a string', { old_string: 'repeat' }],
    ["edits[1]: unknown field 'path'", { old_string: 'repeat', new_string: 'updated', path: 'other.txt' }],
  ])('rejects an invalid second edit with %s', async (message, edit) => {
    const original = 'alpha\nrepeat\nrepeat\n'
    const { path, hashes, run } = fixture(original)
    const result = await run({ edits: [{ old_string: 'alpha', new_string: 'first' }, edit] })

    expect(result.isError).toBe(true)
    expect(result.content).toContain(message)
    expect(result.content).toContain('2|repeat')
    expect(readFileSync(path, 'utf8')).toBe(original)
    expect(hashes.get(path)).toBe(contentHash(original))
  })

  test.each([
    [{}, 'provide old_string and new_string or a non-empty edits array'],
    [{ edits: [] }, 'edits must be a non-empty array'],
    [
      { old_string: 'alpha', new_string: 'first', edits: [{ old_string: 'alpha', new_string: 'other' }] },
      'cannot combine edits with old_string, new_string, or replace_all',
    ],
    [
      { replace_all: false, edits: [{ old_string: 'alpha', new_string: 'other' }] },
      'cannot combine edits with old_string, new_string, or replace_all',
    ],
  ])('rejects conflicting or missing forms for %j', async (fields, message) => {
    const { path, run } = fixture('alpha')
    const result = await run(fields)

    expect(result.isError).toBe(true)
    expect(result.content).toContain(message)
    expect(readFileSync(path, 'utf8')).toBe('alpha')
  })

  test('honors the stale-read guard for batches', async () => {
    const { path, hashes, run } = fixture('alpha')
    writeFileSync(path, 'alpha changed')
    const result = await run({ edits: [{ old_string: 'alpha', new_string: 'first' }] })

    expect(result.isError).toBe(true)
    expect(result.content).toContain('stale read')
    expect(readFileSync(path, 'utf8')).toBe('alpha changed')
    expect(hashes.get(path)).toBe(contentHash('alpha'))
  })
})
