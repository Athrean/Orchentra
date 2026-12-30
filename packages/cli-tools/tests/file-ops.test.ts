import { describe, expect, test } from 'bun:test'
import { chmodSync, lstatSync, mkdirSync, readdirSync, readlinkSync, statSync, symlinkSync } from 'node:fs'
import {
  writeFile,
  readFile,
  editFile,
  globSearch,
  globSearchInWorkspace,
  grepSearch,
  grepSearchInWorkspace,
  expandBraces,
  isSymlinkEscape,
  editFileInWorkspace,
  patchFileInWorkspace,
  readFileInWorkspace,
  writeFileInWorkspace,
} from '../src/file-ops'
import { grepTool } from '../src/tools/grep-tool'

function tempPath(name: string): string {
  const unique = Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  return `/tmp/orchentra-test-${name}-${unique}`
}

describe('writeFile + readFile', () => {
  test('writes and reads a file', async () => {
    const path = tempPath('read-write.txt')
    const writeOutput = await writeFile(path, 'one\ntwo\nthree')
    expect(writeOutput.type).toBe('create')

    const readOutput = await readFile(path, 1, 1)
    expect(readOutput.file.content).toBe('two')
  })

  test('updates existing file', async () => {
    const path = tempPath('update.txt')
    await writeFile(path, 'original')
    const writeOutput = await writeFile(path, 'updated')
    expect(writeOutput.type).toBe('update')
    expect(writeOutput.originalFile).toBe('original')
  })

  test('rejects binary files on read', async () => {
    const path = tempPath('binary.bin')
    await Bun.write(path, Buffer.from([0x00, 0x01, 0x02, 0x03]))
    expect(readFile(path)).rejects.toThrow('binary')
  })
})

describe('editFile', () => {
  test('edits file contents', async () => {
    const path = tempPath('edit.txt')
    await writeFile(path, 'alpha beta alpha')
    const output = await editFile(path, 'alpha', 'omega', true)
    expect(output.replaceAll).toBe(true)

    const readBack = await readFile(path)
    expect(readBack.file.content).toBe('omega beta omega')
  })

  test('rejects identical old and new strings', async () => {
    const path = tempPath('edit-same.txt')
    await writeFile(path, 'content')
    expect(editFile(path, 'content', 'content', false)).rejects.toThrow('must differ')
  })

  test('rejects missing old string', async () => {
    const path = tempPath('edit-missing.txt')
    await writeFile(path, 'hello world')
    expect(editFile(path, 'not found', 'replacement', false)).rejects.toThrow('not found')
  })

  test.each(['\n', '\r\n'])('matches across newline styles and writes the original EOL (%p)', async (eol) => {
    const path = tempPath('edit-eol.txt')
    const otherEol = eol === '\n' ? '\r\n' : '\n'
    const original = ['first', 'second', 'third'].join(eol)
    const expected = ['first', 'updated', 'inserted', 'third'].join(eol)
    await Bun.write(path, original)
    const { sha256 } = await readFile(path)

    const output = await editFile(
      path,
      ['second', 'third'].join(otherEol),
      ['updated', 'inserted', 'third'].join(otherEol),
      false,
      sha256,
    )
    expect(output.originalFile).toBe(original)
    expect(output.updatedFile).toBe(expected)
    expect(await Bun.file(path).text()).toBe(expected)
  })

  test('counts mixed-EOL matches without changing untouched line endings', async () => {
    const path = tempPath('edit-mixed-eol.txt')
    const original = 'start\r\nalpha\nbeta\r\ngap\nalpha\r\nbeta\nend\r\n'
    await Bun.write(path, original)

    await expect(editFile(path, 'alpha\nbeta', 'one\ntwo', false)).rejects.toThrow(/matches 2 times/)
    expect(await Bun.file(path).text()).toBe(original)
    await editFile(path, 'alpha\nbeta', 'one\ntwo', true)
    expect(await Bun.file(path).text()).toBe('start\r\none\r\ntwo\r\ngap\none\r\ntwo\nend\r\n')
  })

  test('rejects replacements that differ only by newline style', async () => {
    const path = tempPath('edit-eol-noop.txt')
    await Bun.write(path, 'alpha\r\nbeta')
    await expect(editFile(path, 'alpha\r\nbeta', 'alpha\nbeta', false)).rejects.toThrow('must differ')
    expect(await Bun.file(path).text()).toBe('alpha\r\nbeta')
  })

  test('keeps the supplied EOL when the file has no line endings', async () => {
    const path = tempPath('edit-single-line.txt')
    await Bun.write(path, 'alpha')
    await editFile(path, 'alpha', 'alpha\r\nbeta', false)
    expect(await Bun.file(path).text()).toBe('alpha\r\nbeta')
  })

  test('shows the closest line and snippet without applying a fuzzy edit', async () => {
    const path = tempPath('edit-mismatch.txt')
    const original = [
      'setup()',
      '  return cachedValue',
      'finish()',
      'setup()',
      '  return currentValue',
      'cleanup()',
      'footer',
    ].join('\r\n')
    await Bun.write(path, original)

    await expect(editFile(path, 'setup()\n\treturn curentValue\ncleanup()', 'replacement', false)).rejects.toThrow(
      /old_string not found.*line 4/,
    )
    expect(await Bun.file(path).text()).toBe(original)
  })

  /** The numbered lines of the mismatch error, without the sentence above them. */
  async function mismatchWindow(name: string, content: string, oldString: string): Promise<string[]> {
    const path = tempPath(name)
    await Bun.write(path, content)
    const error = await editFile(path, oldString, 'replacement', false).then(
      () => null,
      (e: Error) => e,
    )
    expect(error?.message).toContain('old_string not found')
    return error!.message.split('\n').slice(1)
  }

  const numbered = Array.from({ length: 40 }, (_, i) => `\tvalue${i + 1} = compute(${i + 1})`)

  test('a mismatch shows three exact lines either side, enough to retry without a read', async () => {
    const shown = await mismatchWindow('edit-window.txt', numbered.join('\n'), '    value20 = compute(20)')
    expect(shown).toEqual(numbered.slice(16, 23).map((line, i) => `${17 + i}|${line}`))

    const path = tempPath('edit-window-retry.txt')
    await Bun.write(path, numbered.join('\n'))
    const line = shown[3]!.slice(shown[3]!.indexOf('|') + 1)
    await editFile(path, line, '\tvalue20 = 0', false)
    expect(await Bun.file(path).text()).toContain('\tvalue20 = 0\n')
  })

  test('the window centres on the first line that differs, not on the start of a long old_string', async () => {
    const old = [...numbered.slice(4, 29), '\tvalue30 = wrong(30)', '\tvalue31 = compute(31)'].join('\n')
    const shown = await mismatchWindow('edit-window-block.txt', numbered.join('\n'), old)
    expect(shown[0]).toBe('27|\tvalue27 = compute(27)')
    expect(shown).toContain('30|\tvalue30 = compute(30)')
    expect(shown).toHaveLength(7)
  })

  test('the window stops at the edges of the file', async () => {
    expect(await mismatchWindow('edit-window-top.txt', 'alpha one\nbeta\ngamma', 'alpha two')).toEqual([
      '1|alpha one',
      '2|beta',
      '3|gamma',
    ])
    expect(await mismatchWindow('edit-window-empty.txt', '', 'anything')).toEqual(['1|'])
    // old_string runs past the last line.
    expect((await mismatchWindow('edit-window-end.txt', 'alpha\nbeta', 'alpha\nbeta\ngamma')).at(-1)).toBe('2|beta')
  })

  test('long lines are bounded, giving up the farthest neighbours first', async () => {
    const wide = Array.from({ length: 9 }, (_, i) => `row${i + 1} ${'x'.repeat(150)}`)
    const shown = await mismatchWindow('edit-window-wide.txt', wide.join('\n'), 'row5 y')
    expect(shown.join('\n').length).toBeLessThanOrEqual(600)
    expect(shown.map((line) => line.split('|')[0])).toEqual(['4', '5', '6'])

    const single = await mismatchWindow(
      'edit-long-mismatch.txt',
      `heading\nconst target = ${'x'.repeat(5000)}`,
      'const target = y',
    )
    expect(single).toHaveLength(1)
    expect(single[0]).toMatch(/^2\|const target = x+…$/)
    expect(single[0]!.length).toBeLessThanOrEqual(600)
  })

  test('rejects an ambiguous old_string instead of silently replacing the first occurrence', async () => {
    const path = tempPath('edit-first.txt')
    await writeFile(path, 'alpha beta alpha')
    await expect(editFile(path, 'alpha', 'omega', false)).rejects.toThrow(/matches 2 times/)
    const readBack = await readFile(path)
    expect(readBack.file.content).toBe('alpha beta alpha')
  })

  test.each(['$$', '$&', '$1', '$`', "$'", '$<name>'])('writes %s in new_string literally', async (replacement) => {
    const path = tempPath('edit-dollar.txt')
    await writeFile(path, 'before TARGET after')
    const output = await editFile(path, 'TARGET', replacement, false)
    expect(output.updatedFile).toBe(`before ${replacement} after`)
    expect((await readFile(path)).file.content).toBe(`before ${replacement} after`)
  })
})

describe('globSearch', () => {
  test('finds files matching pattern', async () => {
    const dir = tempPath('glob-dir')
    await Bun.write(`${dir}/a.ts`, 'const a = 1')
    await Bun.write(`${dir}/b.ts`, 'const b = 2')
    await Bun.write(`${dir}/c.txt`, 'hello')

    const result = await globSearch('*.ts', dir)
    expect(result.numFiles).toBe(2)
    expect(result.truncated).toBe(false)
  })
})

describe('grepSearch', () => {
  test('finds matching content', async () => {
    const dir = tempPath('grep-dir')
    await Bun.write(`${dir}/demo.ts`, 'function hello() {\n  return "world"\n}')

    const result = await grepSearch({
      pattern: 'hello',
      path: dir,
      outputMode: 'content',
      lineNumbers: true,
      headLimit: 10,
      offset: 0,
    })
    expect(result.numFiles).toBe(1)
    expect(result.content).toContain('hello')
  })

  test('lists a file once but returns every matching line and counts every occurrence', async () => {
    const path = tempPath('grep-repeated.txt')
    await Bun.write(path, 'hit hit\nmiss\nhit')
    const query = { path, pattern: 'hit' }
    expect((await grepSearch(query)).filenames).toEqual([path])
    expect((await grepSearch({ ...query, outputMode: 'content' })).numLines).toBe(2)
    expect((await grepSearch({ ...query, outputMode: 'count' })).numMatches).toBe(3)
  })

  test('returns filenames mode', async () => {
    const dir = tempPath('grep-fnames')
    await Bun.write(`${dir}/a.txt`, 'findme')
    await Bun.write(`${dir}/b.txt`, 'no match')

    const result = await grepSearch({
      pattern: 'findme',
      path: dir,
      outputMode: 'files_with_matches',
    })
    expect(result.numFiles).toBe(1)
  })

  test('recurses into subfolders', async () => {
    const dir = tempPath('grep-recursive')
    await Bun.write(`${dir}/top.ts`, 'needle')
    await Bun.write(`${dir}/a/mid.ts`, 'needle')
    await Bun.write(`${dir}/a/b/c/deep.ts`, 'needle')

    const result = await grepSearch({ pattern: 'needle', path: dir })
    expect(result.filenames.sort()).toEqual([`${dir}/a/b/c/deep.ts`, `${dir}/a/mid.ts`, `${dir}/top.ts`])
  })

  test('skips node_modules and .git at any depth', async () => {
    const dir = tempPath('grep-skip')
    await Bun.write(`${dir}/pkg/src/a.ts`, 'needle')
    await Bun.write(`${dir}/node_modules/dep/index.js`, 'needle')
    await Bun.write(`${dir}/pkg/node_modules/dep/index.js`, 'needle')
    await Bun.write(`${dir}/pkg/.git/config`, 'needle')

    const result = await grepSearch({ pattern: 'needle', path: dir })
    expect(result.filenames).toEqual([`${dir}/pkg/src/a.ts`])
  })

  test('does not follow symlinks out of the tree or into cycles', async () => {
    const root = tempPath('grep-symlink')
    const dir = `${root}/project`
    await Bun.write(`${dir}/src/a.ts`, 'needle')
    await Bun.write(`${root}/outside/secret.ts`, 'needle')
    symlinkSync(`${root}/outside`, `${dir}/src/linked`)
    symlinkSync(dir, `${dir}/src/loop`)

    const result = await grepSearchInWorkspace({ pattern: 'needle' }, dir)
    expect(result.filenames).toEqual([`${dir}/src/a.ts`])
  })

  test('matches path globs relative to the search folder', async () => {
    const dir = tempPath('grep-path-glob')
    await Bun.write(`${dir}/src/a/one.ts`, 'needle')
    await Bun.write(`${dir}/docs/two.ts`, 'needle')

    const result = await grepSearch({ pattern: 'needle', path: dir, glob: 'src/**/*.ts' })
    expect(result.filenames).toEqual([`${dir}/src/a/one.ts`])
  })

  test.each([
    ['!**/*.ts', 0],
    ['!**/sse.ts', 0],
    ['!**/*.md', 1],
  ])('applies negated glob %s to a single file', async (glob, numFiles) => {
    const file = `${tempPath('grep-negated-file')}/src/sse.ts`
    await Bun.write(file, 'needle')

    const result = await grepSearch({ pattern: 'needle', path: file, glob })
    expect(result.numFiles).toBe(numFiles)
  })

  test('applies negated path globs when searching a folder', async () => {
    const dir = tempPath('grep-negated-dir')
    await Bun.write(`${dir}/src/a/one.ts`, 'needle')
    await Bun.write(`${dir}/docs/two.ts`, 'needle')

    const result = await grepSearch({ pattern: 'needle', path: dir, glob: '!src/**/*.ts' })
    expect(result.filenames).toEqual([`${dir}/docs/two.ts`])
  })
})

describe('grepSearch count mode', () => {
  test('counts every match, including several on one line', async () => {
    const dir = tempPath('grep-count')
    await Bun.write(`${dir}/a.txt`, 'foo foo\nbar\nFoo')
    await Bun.write(`${dir}/b.txt`, 'nothing here')

    const output = await grepSearch({ pattern: 'foo', path: dir, outputMode: 'count' })
    expect(output.numMatches).toBe(2)
    expect(output.filenames).toEqual([`${dir}/a.txt`])

    const insensitive = await grepSearch({ pattern: 'foo', path: dir, outputMode: 'count', caseInsensitive: true })
    expect(insensitive.numMatches).toBe(3)
  })

  test('anchors match per line, as in the other output modes', async () => {
    const dir = tempPath('grep-count-anchor')
    await Bun.write(`${dir}/a.ts`, 'import a\nimport b\nconst c = 1')

    const output = await grepSearch({ pattern: '^import', path: dir, outputMode: 'count' })
    expect(output.numMatches).toBe(2)
  })
})

describe('atomic writes preserve file metadata', () => {
  const PATCH = '@@ -1,1 +1,1 @@\n-one\n+two'
  const writers: Record<string, (path: string, ws: string) => Promise<unknown>> = {
    write: (path, ws) => writeFileInWorkspace(path, 'two', ws),
    edit: (path, ws) => editFileInWorkspace(path, 'one', 'two', false, ws),
    patch: (path, ws) => patchFileInWorkspace(path, PATCH, ws),
  }

  for (const [name, write] of Object.entries(writers)) {
    test(`${name} keeps the existing file mode`, async () => {
      const ws = tempPath(`mode-${name}`)
      for (const mode of [0o755, 0o600, 0o444]) {
        const file = `f-${mode.toString(8)}`
        await Bun.write(`${ws}/${file}`, 'one')
        chmodSync(`${ws}/${file}`, mode)
        await write(file, ws)
        expect(await Bun.file(`${ws}/${file}`).text()).toBe('two')
        expect(statSync(`${ws}/${file}`).mode & 0o7777).toBe(mode)
      }
    })

    test(`${name} updates a symlink's target and keeps the link`, async () => {
      const ws = tempPath(`symlink-${name}`)
      await Bun.write(`${ws}/real/run.sh`, 'one')
      chmodSync(`${ws}/real/run.sh`, 0o755)
      symlinkSync('real/run.sh', `${ws}/link.sh`)

      await write('link.sh', ws)

      expect(lstatSync(`${ws}/link.sh`).isSymbolicLink()).toBe(true)
      expect(readlinkSync(`${ws}/link.sh`)).toBe('real/run.sh')
      expect(await Bun.file(`${ws}/real/run.sh`).text()).toBe('two')
      expect(statSync(`${ws}/real/run.sh`).mode & 0o7777).toBe(0o755)
      expect(readdirSync(`${ws}/real`)).toEqual(['run.sh'])
    })
  }

  test('a dangling symlink never causes a write outside the workspace', async () => {
    const root = tempPath('symlink-dangling')
    const ws = `${root}/project`
    mkdirSync(ws, { recursive: true })
    symlinkSync(`${root}/outside.txt`, `${ws}/link.txt`)

    await writeFileInWorkspace('link.txt', 'content', ws)
    expect(await Bun.file(`${root}/outside.txt`).exists()).toBe(false)
  })
})

describe('grep_search tool output', () => {
  test('reports the total occurrence count even when the file list is limited', async () => {
    const dir = tempPath('grep-count')
    await Bun.write(`${dir}/a.txt`, 'needle needle\nneedle\n')
    await Bun.write(`${dir}/b.txt`, 'needle\n')
    const ctx = { sessionId: 'test', cwd: dir }

    const result = await grepTool.execute({ pattern: 'needle', output_mode: 'count', head_limit: 1 }, ctx)
    expect(result).toMatchObject({ isError: false })
    expect(result.content.split('\n')[0]).toBe('1 files matched (4 total matches)')
    expect(result.content.split('\n')).toHaveLength(2)

    const noMatches = await grepTool.execute({ pattern: 'missing', output_mode: 'count' }, ctx)
    expect(noMatches.content.split('\n')[0]).toBe('0 files matched (0 total matches)')

    const filenames = await grepTool.execute({ pattern: 'needle' }, ctx)
    expect(filenames.content.split('\n')[0]).toBe('2 files matched')
  })
})

describe('expandBraces', () => {
  test('passes through patterns without braces', () => {
    expect(expandBraces('*.ts')).toEqual(['*.ts'])
  })

  test('expands single brace group', () => {
    const result = expandBraces('src/**/*.{ts,tsx}').sort()
    expect(result).toEqual(['src/**/*.ts', 'src/**/*.tsx'])
  })

  test('handles unmatched braces', () => {
    expect(expandBraces('foo.{bar')).toEqual(['foo.{bar'])
  })

  test('expands nested braces', () => {
    const result = expandBraces('src/{a,b}.{rs,toml}').sort()
    expect(result).toEqual(['src/a.rs', 'src/a.toml', 'src/b.rs', 'src/b.toml'])
  })
})

describe('workspace boundary enforcement', () => {
  test('allows reads inside workspace', async () => {
    const ws = tempPath('ws-inside')
    const filePath = `${ws}/inside.txt`
    await Bun.write(filePath, 'safe content')

    const result = await readFileInWorkspace(filePath, ws)
    expect(result.file.content).toBe('safe content')
  })

  test('resolves relative reads and writes against workspace root', async () => {
    const ws = tempPath('ws-relative')
    mkdirSync(`${ws}/src`, { recursive: true })

    await writeFileInWorkspace('src/inside.txt', 'safe content', ws)

    const result = await readFileInWorkspace('src/inside.txt', ws)
    expect(result.file.filePath).toBe(`${ws}/src/inside.txt`)
    expect(result.file.content).toBe('safe content')
  })

  test('rejects reads outside workspace', async () => {
    const ws = tempPath('ws-boundary')
    const outside = tempPath('ws-outside.txt')
    await Bun.write(outside, 'unsafe')

    mkdirSync(ws, { recursive: true })
    expect(readFileInWorkspace(outside, ws)).rejects.toThrow('escapes workspace')
  })

  test('allows read, glob, and grep inside added workspace roots', async () => {
    const root = tempPath('ws-extra-root')
    const ws = `${root}/project`
    const extra = `${root}/reference`
    mkdirSync(ws, { recursive: true })
    await Bun.write(`${extra}/notes.txt`, 'shared needle\n')
    await Bun.write(`${extra}/module.ts`, 'export const needle = 1\n')
    const roots = [ws, extra]

    const read = await readFileInWorkspace(`${extra}/notes.txt`, roots)
    const glob = await globSearchInWorkspace('*.ts', roots, extra)
    const grep = await grepSearchInWorkspace({ pattern: 'needle', path: extra, outputMode: 'content' }, roots)

    expect(read.file.content).toBe('shared needle\n')
    expect(glob.filenames).toContain(`${extra}/module.ts`)
    expect(grep.content ?? grep.filenames.join('\n')).toContain('needle')
  })

  test('rejects parent traversal reads after resolution', async () => {
    const root = tempPath('ws-read-traversal')
    const ws = `${root}/project`
    const outside = `${root}/outside.txt`
    mkdirSync(ws, { recursive: true })
    await Bun.write(outside, 'unsafe')

    expect(readFileInWorkspace('../outside.txt', ws)).rejects.toThrow('escapes workspace')
  })

  test('allows writes and edits inside workspace', async () => {
    const ws = tempPath('ws-write-edit')
    const filePath = `${ws}/inside.txt`

    const write = await writeFileInWorkspace(filePath, 'alpha', ws)
    expect(write.type).toBe('create')

    const edit = await editFileInWorkspace(filePath, 'alpha', 'omega', false, ws)
    expect(edit.filePath).toBe(filePath)

    const readBack = await readFileInWorkspace(filePath, ws)
    expect(readBack.file.content).toBe('omega')
  })

  test('rejects writes outside workspace', async () => {
    const ws = tempPath('ws-write-boundary')
    const outside = tempPath('ws-write-outside.txt')
    mkdirSync(ws, { recursive: true })

    expect(writeFileInWorkspace(outside, 'unsafe', ws)).rejects.toThrow('escapes workspace')
  })

  test('rejects glob base paths outside workspace', async () => {
    const ws = tempPath('ws-glob-boundary')
    const outside = tempPath('ws-glob-outside')
    await Bun.write(`${outside}/a.ts`, 'unsafe')
    mkdirSync(ws, { recursive: true })

    expect(globSearchInWorkspace('*.ts', ws, outside)).rejects.toThrow('escapes workspace')
  })

  test('rejects glob patterns that traverse outside workspace', async () => {
    const root = tempPath('ws-glob-traversal')
    const ws = `${root}/project`
    mkdirSync(ws, { recursive: true })
    await Bun.write(`${root}/outside.ts`, 'unsafe')

    expect(globSearchInWorkspace('../*.ts', ws)).rejects.toThrow('escapes workspace')
  })

  test('rejects glob base symlinks that escape workspace', async () => {
    const root = tempPath('ws-glob-symlink')
    const ws = `${root}/project`
    const outside = `${root}/outside`
    mkdirSync(ws, { recursive: true })
    await Bun.write(`${outside}/a.ts`, 'unsafe')
    symlinkSync(outside, `${ws}/linked`)

    expect(globSearchInWorkspace('*.ts', ws, 'linked')).rejects.toThrow('escapes workspace')
  })

  test('rejects grep paths outside workspace', async () => {
    const ws = tempPath('ws-grep-boundary')
    const outside = tempPath('ws-grep-outside')
    await Bun.write(`${outside}/a.txt`, 'unsafe')
    mkdirSync(ws, { recursive: true })

    expect(grepSearchInWorkspace({ pattern: 'unsafe', path: outside }, ws)).rejects.toThrow('escapes workspace')
  })

  test('rejects grep relative paths that traverse outside workspace', async () => {
    const root = tempPath('ws-grep-traversal')
    const ws = `${root}/project`
    mkdirSync(ws, { recursive: true })
    await Bun.write(`${root}/outside.txt`, 'unsafe')

    expect(grepSearchInWorkspace({ pattern: 'unsafe', path: '../outside.txt' }, ws)).rejects.toThrow(
      'escapes workspace',
    )
  })

  test('rejects grep base symlinks that escape workspace', async () => {
    const root = tempPath('ws-grep-symlink')
    const ws = `${root}/project`
    const outside = `${root}/outside`
    mkdirSync(ws, { recursive: true })
    await Bun.write(`${outside}/a.txt`, 'unsafe')
    symlinkSync(outside, `${ws}/linked`)

    expect(grepSearchInWorkspace({ pattern: 'unsafe', path: 'linked' }, ws)).rejects.toThrow('escapes workspace')
  })

  test('rejects reads through symlinks that escape workspace', async () => {
    const root = tempPath('ws-read-symlink')
    const ws = `${root}/project`
    const outside = `${root}/outside.txt`
    mkdirSync(ws, { recursive: true })
    await Bun.write(outside, 'unsafe')
    symlinkSync(outside, `${ws}/link.txt`)

    expect(readFileInWorkspace('link.txt', ws)).rejects.toThrow('escapes workspace')
  })

  test('rejects writes through symlinks that escape workspace', async () => {
    const root = tempPath('ws-write-symlink')
    const ws = `${root}/project`
    const outside = `${root}/outside.txt`
    mkdirSync(ws, { recursive: true })
    await Bun.write(outside, 'unsafe')
    symlinkSync(outside, `${ws}/link.txt`)

    expect(writeFileInWorkspace('link.txt', 'still unsafe', ws)).rejects.toThrow('escapes workspace')
  })
})

describe('isSymlinkEscape', () => {
  test('regular file is not a symlink escape', async () => {
    const ws = tempPath('ws-symlink')
    const filePath = `${ws}/normal.txt`
    await Bun.write(filePath, 'normal')

    const result = await isSymlinkEscape(filePath, ws)
    expect(result).toBe(false)
  })

  test('symlink pointing outside workspace is an escape', async () => {
    const root = tempPath('ws-symlink-escape')
    const ws = `${root}/project`
    const outside = `${root}/outside.txt`
    mkdirSync(ws, { recursive: true })
    await Bun.write(outside, 'unsafe')
    symlinkSync(outside, `${ws}/link.txt`)

    const result = await isSymlinkEscape(`${ws}/link.txt`, ws)
    expect(result).toBe(true)
  })
})
