import { describe, expect, spyOn, test } from 'bun:test'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  applyUnifiedPatch,
  applyWorkspacePatch,
  editFileInWorkspace,
  isSymlinkEscape,
  patchFileInWorkspace,
  contentHash,
  readFileInWorkspace,
  writeFile,
  writeFileInWorkspace,
  type PatchedFile,
  type StructuredPatchHunk,
} from '../src/file-ops'
import { filePatchTool } from '../src/tools/file-patch-tool'
import type { SharedToolState, ToolContext } from '@orchentra/cli-core'

function tempWorkspace(): string {
  return mkdtempSync(join(tmpdir(), 'apply-patch-'))
}

const FILE = [
  'function add(a, b) {',
  '  return a - b',
  '}',
  '',
  'function sub(a, b) {',
  '  return a - b',
  '}',
  '',
].join('\n')

describe('applyUnifiedPatch', () => {
  test('counts overlapping drift candidates and anchors a missing final newline only at EOF', () => {
    const repeated = 'a\n'.repeat(1001)
    expect(() => applyUnifiedPatch(repeated, '@@ -2000,2 +2000,1 @@\n-a\n-a\n+b\n')).toThrow(/matches 1000 locations/)
    const patch = '@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n'
    expect(applyUnifiedPatch(repeated + 'a', patch).updated).toBe(repeated + 'b\n')
  })

  test('applies a single hunk at the declared position', () => {
    const patch = ['@@ -1,3 +1,3 @@', ' function add(a, b) {', '-  return a - b', '+  return a + b', ' }'].join('\n')
    const { updated, hunksApplied } = applyUnifiedPatch(FILE, patch)
    expect(hunksApplied).toBe(1)
    expect(updated).toContain('return a + b')
    expect(updated).toContain('function sub')
  })

  test('applies multiple hunks with cumulative drift', () => {
    const patch = [
      '@@ -1,3 +1,4 @@',
      ' function add(a, b) {',
      '+  // sum',
      '-  return a - b',
      '+  return a + b',
      ' }',
      '@@ -5,3 +6,3 @@',
      ' function sub(a, b) {',
      '-  return a - b',
      '+  return b - a',
      ' }',
    ].join('\n')
    const { updated, hunksApplied } = applyUnifiedPatch(FILE, patch)
    expect(hunksApplied).toBe(2)
    expect(updated).toContain('// sum')
    expect(updated).toContain('return a + b')
    expect(updated).toContain('return b - a')
  })

  test('tolerates ---/+++ file headers and locates drifted hunks by unique search', () => {
    const patch = [
      '--- a/math.js',
      '+++ b/math.js',
      '@@ -40,3 +40,3 @@', // wrong line numbers on purpose
      ' function sub(a, b) {',
      '-  return a - b',
      '+  return b - a',
      ' }',
    ].join('\n')
    const { updated } = applyUnifiedPatch(FILE, patch)
    expect(updated).toContain('return b - a')
    expect(updated).toContain('return a - b') // add() untouched — sub anchored uniquely
  })

  test('ambiguous hunk is rejected, not guessed', () => {
    const patch = ['@@ -2,1 +2,1 @@', '-  return a - b', '+  return a + b'].join('\n')
    // "  return a - b" appears in both functions and the declared position is
    // shared context-free — but position 2 matches exactly, so anchor there.
    const { updated } = applyUnifiedPatch(FILE, patch)
    expect(updated.split('return a + b').length - 1).toBe(1)

    const drifted = ['@@ -99,1 +99,1 @@', '-  return a - b', '+  return a + b'].join('\n')
    expect(() => applyUnifiedPatch(FILE, drifted)).toThrow(/matches 2 locations/)
  })

  test('missing context is rejected with a re-read hint', () => {
    const patch = ['@@ -1,2 +1,2 @@', ' function add(a, b) {', '-  return a * b', '+  return a + b'].join('\n')
    expect(() => applyUnifiedPatch(FILE, patch)).toThrow(/not found — re-read the file/)
  })

  test('a patch without hunk headers is rejected', () => {
    expect(() => applyUnifiedPatch(FILE, '-  return a - b\n+  return a + b')).toThrow(
      /unexpected line before first hunk/,
    )
    expect(() => applyUnifiedPatch(FILE, '')).toThrow(/no hunks/)
  })

  test('blank context lines without the leading space still apply', () => {
    const patch = ['@@ -3,3 +3,3 @@', ' }', '', '-function sub(a, b) {', '+function subtract(a, b) {'].join('\n')
    const { updated } = applyUnifiedPatch(FILE, patch)
    expect(updated).toContain('function subtract')
  })

  test('the newline that ends the patch text is not a context line', () => {
    expect(applyUnifiedPatch('a\nb\nc\n', '@@ -1,2 +1,2 @@\n a\n-b\n+B\n').updated).toBe('a\nB\nc\n')
  })
})

describe('file headers after the first hunk', () => {
  const first = ['--- a/x', '+++ b/x', '@@ -1,2 +1,2 @@', ' a', '-b', '+B']
  const second = ['@@ -4,2 +4,2 @@', ' d', '-e', '+E', '']
  const apply = (...lines: string[]): string => applyUnifiedPatch('a\nb\nc\nd\ne\n', lines.join('\n')).updated

  test('repeated headers for the same file are skipped', () => {
    expect(apply(...first, '--- a/x', '+++ b/x', ...second)).toBe('a\nB\nc\nd\nE\n')
    expect(apply(...first, '', '--- a/x\t2026-01-01', '+++ b/x\t2026-01-02', ...second)).toBe('a\nB\nc\nd\nE\n')
  })

  test('a second file is rejected instead of being applied to this one', () => {
    const error = /more than one file/
    expect(() => apply(...first, '--- a/y', '+++ b/y', ...second)).toThrow(error)
    expect(() => apply(...first, 'diff --git a/y b/y', '--- a/y', '+++ b/y', ...second)).toThrow(error)
    // Nothing says the first hunk was for y, so this must not be guessed.
    expect(() => apply(...first.slice(2), '--- a/y', '+++ b/y', ...second)).toThrow(error)
  })

  test('changed lines that only look like headers stay content', () => {
    const sql = '-- old\nkeep\n-- tail\n'
    const patch = '@@ -1,1 +1,1 @@\n--- old\n+++ new\n@@ -3,1 +3,1 @@\n--- tail\n+-- end\n'
    expect(applyUnifiedPatch(sql, patch).updated).toBe('++ new\nkeep\n-- end\n')
  })
})

describe('declared hunk lines and final newlines', () => {
  const NONE = '\\ No newline at end of file'
  const apply = (original: string, ...lines: string[]): string => applyUnifiedPatch(original, lines.join('\n')).updated

  test('a hunk with fewer or more lines than it declares is refused', () => {
    expect(() => apply('a\n', '@@ -1 +1 @@', '-a')).toThrow(/incomplete or miscounted/)
    expect(() => apply('a\n', '@@ -1 +1 @@')).toThrow(/incomplete or miscounted/)
    expect(() => apply('a\nb\n', '@@ -1 +1 @@', '-a', '+A', '@@ -2 +2 @@')).toThrow(/incomplete or miscounted/)
    expect(() => apply('a\nb\n', '@@ -1,2 +1,2 @@', '-a', '+A', '@@ -2 +2 @@', '-b', '+B')).toThrow(/miscounted/)
    expect(() => apply('a\n', '@@ -1 +1 @@', '-a', '+A', '+B')).toThrow(/after the lines its hunk header declares/)
  })

  test('a marker sets or removes the final newline', () => {
    expect(apply('a\n', '@@ -1 +1 @@', '-a', '+b', NONE)).toBe('b')
    expect(apply('a', '@@ -1 +1 @@', '-a', NONE, '+b')).toBe('b\n')
    expect(apply('a', '@@ -1 +1 @@', '-a', NONE, '+b', NONE)).toBe('b')
    expect(apply('a\nb', '@@ -1,2 +1,2 @@', '-a', '+A', ' b', NONE)).toBe('A\nb')
    expect(apply('a\nb', '@@ -1,2 +1 @@', ' a', '-b', NONE)).toBe('a\n')
    expect(apply('a\r\nb\r\n', '@@ -2 +2 @@', '-b', '+B', NONE)).toBe('a\r\nB')
    // Without a marker the file keeps the ending it has.
    expect(apply('a', '@@ -1 +1 @@', '-a', '+b')).toBe('b')
  })

  test('a marker must agree with the file and sit at its end', () => {
    expect(() => apply('a\n', '@@ -1 +1 @@', '-a', NONE, '+b')).toThrow(/final newline/)
    expect(() => apply('a', '@@ -1 +1 @@', '-a', '+b', NONE)).toThrow(/final newline/)
    expect(() => apply('a\nb', '@@ -1 +1 @@', '-a', NONE, '+A')).toThrow(/final newline/)
    expect(() => apply('a\nb', '@@ -1,2 +1 @@', '-a', NONE, '-b', '+c')).toThrow(/only the last line/)
    // The declared position is not the end of the file; the last line is.
    expect(apply('x\nx', '@@ -1 +1 @@', '-x', NONE, '+y')).toBe('x\ny\n')
  })

  test('only the exact marker text is a marker', () => {
    for (const line of ['\\ incomplete', '\\', '\\ No newline at end of file.', ' \\ No newline at end of file']) {
      expect(() => apply('x\n', '@@ -1 +1 @@', '-x', '+y', line)).toThrow(/invalid patch line|miscounted|declares/)
    }
    expect(() => apply('x\n', '@@ -1 +1 @@', NONE, '-x', '+y')).toThrow(/invalid patch line/)
    expect(applyUnifiedPatch('x\r\n', `@@ -1 +1 @@\r\n-x\r\n+y\r\n${NONE}\r\n`).updated).toBe('y')
  })

  test('the end of the last line is not an empty line after it', () => {
    expect(() => apply('x\n', '@@ -2 +2 @@', '-', NONE, '+z')).toThrow(/empty line/)
    expect(() => apply('x\n', '@@ -2 +2 @@', '-', '+z')).toThrow(/not found/)
    expect(() => apply('x\n', '@@ -2 +2 @@', '-', '+z', NONE)).toThrow(/not found/)
    expect(apply('x\n\n', '@@ -2 +2 @@', '-', '+z')).toBe('x\nz\n')
    expect(apply('x\n\n', '@@ -2 +2 @@', '-', '+z', NONE)).toBe('x\nz')
  })

  test('a marker does not anchor an insertion that has no context', async () => {
    expect(apply('', '@@ -0,0 +1 @@', '+z', NONE)).toBe('z')
    expect(apply('', '@@ -0,0 +1 @@', '+z')).toBe('z\n')
    for (const original of ['x\n', 'x', '\n', 'x\r\n']) {
      for (const start of ['0', '1', '99']) {
        expect(() => apply(original, `@@ -${start},0 +1 @@`, '+z', NONE)).toThrow(/no context or deletion lines/)
      }
    }
    const ws = workspace({ empty: '' })
    const hunk = `@@ -0,0 +1 @@\n+z\n${NONE}\n`
    await ws.apply(`--- a/empty\n+++ b/empty\n${hunk}--- /dev/null\n+++ b/new\n${hunk}`)
    expect(ws.tree()).toEqual({ empty: 'z', new: 'z' })
  })
})

describe('structured patch', () => {
  async function hunksFor(before: string, after: string): Promise<StructuredPatchHunk[]> {
    const path = join(tempWorkspace(), 'f.txt')
    writeFileSync(path, before)
    return (await writeFile(path, after)).structuredPatch
  }
  /** Structured hunks count the '' after a final newline as a line, so they are applied to the split text as it is. */
  const applyHunks = (before: string, hunks: StructuredPatchHunk[]): string => {
    const lines = before.split('\n')
    for (const hunk of hunks.slice().reverse()) {
      const side = (other: string): string[] => hunk.lines.filter((l) => !l.startsWith(other)).map((l) => l.slice(1))
      const [from, to] = [side('+'), side('-')]
      expect([from.length, to.length]).toEqual([hunk.oldLines, hunk.newLines])
      expect(lines.splice(hunk.oldStart - 1, hunk.oldLines, ...to)).toEqual(from)
    }
    return lines.join('\n')
  }
  const numbered = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`)

  test('holds only the changed lines and three lines of context', async () => {
    const after = numbered.slice()
    after[9] = 'ten'
    after.splice(4989, 1)
    expect(await hunksFor(numbered.join('\n'), after.join('\n'))).toEqual([
      {
        oldStart: 7,
        oldLines: 7,
        newStart: 7,
        newLines: 7,
        lines: [' line 7', ' line 8', ' line 9', '-line 10', '+ten', ' line 11', ' line 12', ' line 13'],
      },
      {
        oldStart: 4987,
        oldLines: 7,
        newStart: 4987,
        newLines: 6,
        lines: [' line 4987', ' line 4988', ' line 4989', '-line 4990', ' line 4991', ' line 4992', ' line 4993'],
      },
    ])
  })

  test('is empty when nothing changed', async () => {
    expect(await hunksFor('a\nb\n', 'a\nb\n')).toEqual([])
  })

  test('reproduces the new file when applied to the old one', async () => {
    // Fixed-seed LCG: small alphabets force repeated lines, the hard case for a diff.
    let seed = 7
    const next = (n: number): number => (seed = (seed * 48271) % 2147483647) % n
    const text = (): string => Array.from({ length: next(14) }, () => 'abc'[next(3)]).join('\n')
    const cases = Array.from({ length: 300 }, (): [string, string] => [text(), text()])
    // Past the edit limit the whole middle is replaced.
    cases.push([numbered.join('\n'), numbered.map((l) => `${l}!`).join('\n')])
    for (const [before, after] of cases) {
      if (before === after) continue
      expect(applyHunks(before, await hunksFor(before, after))).toBe(after)
    }
  })
})

describe('patchFileInWorkspace rails', () => {
  test('patches on disk atomically and reports hunks', async () => {
    const cwd = tempWorkspace()
    writeFileSync(join(cwd, 'math.js'), FILE)
    const result = await patchFileInWorkspace(
      'math.js',
      ['@@ -1,3 +1,3 @@', ' function add(a, b) {', '-  return a - b', '+  return a + b', ' }'].join('\n'),
      cwd,
    )
    expect(result.hunksApplied).toBe(1)
    expect(readFileSync(join(cwd, 'math.js'), 'utf8')).toContain('return a + b')
  })

  test('stale-read guard rejects a patch against a changed file', async () => {
    const cwd = tempWorkspace()
    const path = join(cwd, 'math.js')
    writeFileSync(path, FILE)
    const hashes = new Map([[path, contentHash(FILE)]])
    writeFileSync(path, `// moved\n${FILE}`)
    await expect(
      patchFileInWorkspace('math.js', '@@ -1,1 +1,1 @@\n-function add(a, b) {\n+function add(x, y) {', cwd, hashes),
    ).rejects.toThrow(/stale read/)
  })

  test('workspace boundary escape is rejected', async () => {
    const cwd = tempWorkspace()
    await expect(patchFileInWorkspace('../outside.txt', '@@ -1,1 +1,1 @@\n-a\n+b', cwd)).rejects.toThrow()
  })
})

const v4a = (...lines: string[]): string => ['*** Begin Patch', ...lines, '*** End Patch', ''].join('\n')

interface Workspace {
  cwd: string
  hashes: Map<string, string>
  apply(patch: string, path?: string): Promise<PatchedFile[]>
  /** Every entry by relative path: file content, or null for a directory. */
  tree(): Record<string, string | null>
}

function workspace(files: Record<string, string>): Workspace {
  const cwd = tempWorkspace()
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true })
    writeFileSync(join(cwd, name), content)
  }
  const hashes = new Map<string, string>()
  return {
    cwd,
    hashes,
    apply: (patch, path) => applyWorkspacePatch({ path, patch }, cwd, hashes),
    tree: () =>
      Object.fromEntries(
        (readdirSync(cwd, { recursive: true }) as string[])
          .sort()
          .map((name) => [
            name,
            lstatSync(join(cwd, name)).isDirectory() ? null : readFileSync(join(cwd, name), 'utf8'),
          ]),
      ),
  }
}

describe('V4A hunks', () => {
  const update = async (content: string, ...lines: string[]): Promise<string> => {
    const ws = workspace({ f: content })
    await ws.apply(v4a('*** Update File: f', ...lines))
    return readFileSync(join(ws.cwd, 'f'), 'utf8')
  }

  test('anchor by content, with or without an @@ line', async () => {
    const hunk = [' function sub(a, b) {', '-  return a - b', '+  return b - a']
    const expected = FILE.replace(/(sub.*\n) {2}return a - b/, '$1  return b - a')
    expect(await update(FILE, '@@', ...hunk)).toBe(expected)
    expect(await update(FILE, ...hunk)).toBe(expected)
    // Line numbers are allowed but not used.
    expect(await update(FILE, '@@ -90,2 +90,2 @@', ...hunk)).toBe(expected)
  })

  test('a context header picks the block it opens', async () => {
    const change = ['-  return a - b', '+  return 0']
    expect(await update(FILE, '@@ function add(a, b) {', ...change)).toBe(FILE.replace('  return a - b', '  return 0'))
    expect(await update(FILE, '@@ function sub(a, b) {', ...change)).toBe(
      FILE.replace(/(sub.*\n) {2}return a - b/, '$1  return 0'),
    )
    const py = 'class A:\n    def run(self):\n        go()\n\nclass B:\n    def run(self):\n        go()\n'
    expect(await update(py, '@@ class B:', '@@ def run(self):', '-        go()', '+        stop()')).toBe(
      py.replace(/go\(\)\n$/, 'stop()\n'),
    )
    // A signature split over lines still leads to its body.
    const split = 'f(\n  a,\n) {\n  go()\n}\ng(\n  a,\n) {\n  go()\n}\n'
    expect(await update(split, '@@ f(', '-  go()', '+  stop()')).toBe(split.replace('go()', 'stop()'))
  })

  test('a header alone places an insertion; End of File anchors to the end', async () => {
    expect(await update('a\nb\n', '@@ a', '+new')).toBe('a\nnew\nb\n')
    expect(await update('x\ny\nx\n', '@@', '-x', '+z', '*** End of File')).toBe('x\ny\nz\n')
    expect(await update('a\n', '@@', ' a', '+b', '*** End of File', '')).toBe('a\nb\n')
    await expect(update('a\nb\n', '@@', '-a', '+z', '*** End of File')).rejects.toThrow(/not found/)
  })

  test('End of File counts lines, not the newline that ends the last one', async () => {
    for (const eof of [[], ['*** End of File']]) {
      await expect(update('x\n', '@@', '-', '+z', ...eof)).rejects.toThrow(/not found/)
      expect(await update('x\n\n', '@@', '-', '+z', ...eof)).toBe('x\nz\n')
    }
    expect(await update('\nx\n\n', '@@', '-', '+z', '*** End of File')).toBe('\nx\nz\n')
  })

  test('a context header confines the whole hunk to its block', async () => {
    const py = 'def first():\n    return 1\n\ndef second():\n    return 1\n'
    const scoped = (...lines: string[]): Promise<string> => update(py, '@@ def first():', ...lines)
    expect(await scoped('-    return 1', '+    return 2')).toBe(py.replace('return 1', 'return 2'))
    await expect(scoped('-def second():', '+def renamed():')).rejects.toThrow(/not found/)
    await expect(scoped('     return 1', ' ', ' def second():', '-    return 1', '+    return 2')).rejects.toThrow(
      /not found/,
    )
    // A closing delimiter does belong to the block.
    expect(await update(FILE, '@@ function add(a, b) {', ' }', '+// end')).toBe(FILE.replace('}\n', '}\n// end\n'))
    const c = 'void a()\n{\n  go();\n}\nvoid b()\n{\n  stop();\n}\n'
    expect(await update(c, '@@ void a()', '-  go();', '+  run();')).toBe(c.replace('go', 'run'))
    await expect(update(c, '@@ void a()', '-  stop();', '+  run();')).rejects.toThrow(/not found/)
  })

  test('an empty block ends before the next declaration', async () => {
    const py = 'def empty():\n\ndef other():\n    return 1\n'
    await expect(update(py, '@@ def empty():', '-    return 1', '+    return 2')).rejects.toThrow(/not found/)
    expect(await update(py, '@@ def empty():', '+    pass')).toBe(py.replace(':\n', ':\n    pass\n'))
    const js = 'function empty() {\n}\nfunction other() {\n  go()\n}\n'
    await expect(update(js, '@@ function empty() {', '-  go()', '+  stop()')).rejects.toThrow(/not found/)
    expect(await update(js, '@@ function empty() {', '-}', '+  new()', '+}')).toBe(js.replace('}', '  new()\n}'))
  })

  test('a header that occurs several times still confines the hunk to its blocks', async () => {
    const block = (name: string, body: string): string => `class ${name}:\n    def run(self):\n        ${body}\n`
    const py = `${block('A', 'one()')}${block('B', 'two()')}def other():\n    three()\n`
    const run = '@@ def run(self):'
    await expect(update(py, run, '-    three()', '+    x()')).rejects.toThrow(/not found/)
    expect(await update(py, run, '-        two()', '+        x()')).toBe(py.replace('two', 'x'))
    await expect(update(py, run, '+        x()')).rejects.toThrow(/matches 2 locations/)
    const same = `${block('A', 'go()')}${block('A', 'go()')}`
    await expect(update(same, run, '-        go()', '+        x()')).rejects.toThrow(/matches 2 locations/)
    // Each block is narrowed by the next header on its own.
    const twice = `${block('A', 'one()')}class A:\n    def stop(self):\n        one()\n`
    expect(await update(twice, '@@ class A:', '@@ def stop(self):', '-        one()', '+        x()')).toBe(
      twice.replace(/one\(\)\n$/, 'x()\n'),
    )
    // One place inside two nested blocks is still one place.
    const nested = 'if x:\n    if x:\n        go()\n'
    expect(await update(nested, '@@ if x:', '-        go()', '+        stop()')).toBe(nested.replace('go', 'stop'))
  })

  test('a repeated header means the nested block, not the enclosing one again', async () => {
    const py = 'if x:\n    before()\n    if x:\n        nested()\n'
    const twice = ['@@ if x:', '@@ if x:']
    await expect(update(py, ...twice, '-    before()', '+    after()')).rejects.toThrow(/not found/)
    expect(await update(py, ...twice, '-        nested()', '+        x()')).toBe(py.replace('nested', 'x'))
    expect(await update(py, ...twice, '+        first()')).toBe(py.replace('        n', '        first()\n        n'))
    await expect(update(py, ...twice, '@@ if x:', '-        nested()', '+        x()')).rejects.toThrow(
      /@@ if x:.*was not found/,
    )
  })

  test('an insertion at End of File needs a block that reaches it', async () => {
    const py = 'def first():\n    a()\ndef last():\n    b()\n'
    const insert = (name: string): Promise<string> =>
      update(py, `@@ def ${name}():`, '+    c()', '*** End of File').catch((error: Error) => error.message)
    expect(await insert('first')).toContain('not found')
    expect(await insert('last')).toBe(`${py}    c()\n`)
    expect(await update(py, '@@', '+# end', '*** End of File')).toBe(`${py}# end\n`)
  })

  test('a line that starts with a backslash is not dropped', async () => {
    expect(await update('a\n', '-a', '+b', '\\ No newline at end of file')).toBe('b\n')
    await expect(update('a\n', '-a', '+b', '\\ incomplete')).rejects.toThrow(/invalid patch line/)
  })

  test('hunks are located in the original text, in any order', async () => {
    // The first hunk adds a second "two", which must not confuse the second hunk.
    expect(await update('one\ntwo\nthree\n', '@@', ' one', '+two', '@@', '-two', '+2')).toBe('one\ntwo\n2\nthree\n')
    expect(await update('one\ntwo\nthree\n', '@@', '-three', '+3', '@@', '-one', '+1')).toBe('1\ntwo\n3\n')
    await expect(update('one\ntwo\n', '@@', '-one', '+1', '@@', '-one', '+I')).rejects.toThrow(/already removed/)
  })

  test('trailing whitespace is ignored only when the match stays unique', async () => {
    expect(await update('keep  \nold\t\nend\n', '@@', ' keep', '-old', '+new')).toBe('keep  \nnew\nend\n')
    // An exact line wins over one that differs in trailing whitespace.
    expect(await update('x \nx\n', '@@', '-x', '+y')).toBe('x \ny\n')
    await expect(update('x \nx\t\n', '@@', '-x', '+y')).rejects.toThrow(/f: hunk #1 \("x"\) matches 2 locations/)
  })

  test('ambiguous, missing and unanchored hunks name the file and the hunk', async () => {
    await expect(update(FILE, '@@', '-  return a - b', '+  return 0')).rejects.toThrow(
      /f: hunk #1 \(" {2}return a - b"\) matches 2 locations/,
    )
    await expect(update(FILE, '@@', '-  return nope', '+  return 0')).rejects.toThrow(
      /f: hunk #1 \(" {2}return nope"\) does not apply/,
    )
    await expect(update(FILE, '@@ function mul(', '-}', '+]')).rejects.toThrow(/@@ function mul\(.*was not found/)
    await expect(update(FILE, '@@', '+floating')).rejects.toThrow(/no context/)
  })

  test('line endings and a missing final newline are preserved', async () => {
    expect(await update('a\r\nb\r\nc\r\n', '@@', ' a', '-b', '+B', '+B2')).toBe('a\r\nB\r\nB2\r\nc\r\n')
    expect(await update('a\r\nb', '@@', '-b', '+B')).toBe('a\r\nB')
    expect(await update('a\r\nb\nc\r\n', '@@', ' a', ' b', '-c', '+C')).toBe('a\r\nb\nC\n')
    const ws = workspace({ f: 'a\nb\n' })
    await ws.apply(v4a('*** Update File: f', '@@', '-b', '+B').replace(/\n/g, '\r\n'))
    expect(ws.tree()).toEqual({ f: 'a\nB\n' })
  })
})

describe('multi-file patches', () => {
  test('update, add, delete and move together, with artifacts, evidence and hashes', async () => {
    const { cwd, hashes, tree } = workspace({ 'a.txt': 'a\n', 'gone.txt': 'g\n', 'old.sh': 'one\ntwo\n' })
    chmodSync(join(cwd, 'old.sh'), 0o755)
    for (const [name, content] of Object.entries(tree())) hashes.set(join(cwd, name), contentHash(content!))
    const result = await filePatchTool.execute(
      {
        patch: v4a(
          '*** Update File: a.txt',
          '@@',
          '-a',
          '+A',
          '',
          '*** Add File: deep/er/new.txt',
          '+hello',
          '+',
          '+-- world',
          `*** Delete File: ${join(cwd, 'gone.txt')}`,
          '*** Update File: old.sh',
          '*** Move to: bin/new.sh',
          '@@',
          '-two',
          '+2',
        ),
      },
      { cwd, sharedState: { fileReadHashes: hashes } as unknown as SharedToolState } as ToolContext,
    )
    expect(result.content).not.toContain('error')
    expect(result.isError).toBe(false)
    expect(tree()).toEqual({
      'a.txt': 'A\n',
      bin: null,
      'bin/new.sh': 'one\n2\n',
      deep: null,
      'deep/er': null,
      'deep/er/new.txt': 'hello\n\n-- world\n',
    })
    expect(statSync(join(cwd, 'bin/new.sh')).mode & 0o777).toBe(0o755)
    expect(result.artifacts).toEqual(
      (
        [
          ['a.txt', 'modified'],
          ['deep/er/new.txt', 'created'],
          ['gone.txt', 'deleted'],
          ['bin/new.sh', 'created'],
          ['old.sh', 'deleted'],
        ] as const
      ).map(([name, action]) => ({ uri: join(cwd, name), kind: 'file', action })),
    )
    expect(result.evidence).toHaveLength(4)
    const detail = result.evidence![3]!.detail as StructuredPatchHunk[]
    expect(detail[0]!.lines).toEqual([' one', '-two', '+2', ' '])
    // The real path differs where the temp directory is itself behind a symlink.
    const recorded = [cwd, realpathSync(cwd)].flatMap((dir) => [
      [join(dir, 'a.txt'), contentHash('A\n')],
      [join(dir, 'deep/er/new.txt'), contentHash('hello\n\n-- world\n')],
      [join(dir, 'bin/new.sh'), contentHash('one\n2\n')],
    ])
    expect(Object.fromEntries(hashes)).toEqual(Object.fromEntries(recorded))
  })

  test('a move without hunks keeps the bytes, and repeated updates build on each other', async () => {
    const ws = workspace({ f: 'a\nb\n' })
    const binary = Uint8Array.from([0xff, 0xfe, 0x00, 0x80])
    writeFileSync(join(ws.cwd, 'blob'), binary)
    await ws.apply(
      v4a(
        '*** Update File: blob',
        '*** Move to: moved',
        '*** Update File: f',
        '-a',
        '+x',
        '*** Update File: ./f',
        '-x',
        '+y',
      ),
    )
    expect(new Uint8Array(readFileSync(join(ws.cwd, 'moved')))).toEqual(binary)
    expect(readFileSync(join(ws.cwd, 'f'), 'utf8')).toBe('y\nb\n')
    expect(readdirSync(ws.cwd).sort()).toEqual(['f', 'moved'])
  })

  test('unified diffs name their files when path is omitted', async () => {
    const ws = workspace({ 'a/x.txt': 'one\r\ntwo\r\n', 'b.sql': '-- old\nkeep\n', 'gone.txt': 'g\nh\n' })
    const git = [
      'diff --git a/a/x.txt b/a/x.txt',
      'index 111..222 100644',
      '--- a/a/x.txt',
      '+++ b/a/x.txt',
      '@@ -1,2 +1,2 @@',
      ' one',
      '-two',
      '+2',
      'diff --git a/new.txt b/new.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/new.txt',
      '@@ -0,0 +1,2 @@',
      '+n1',
      '+n2',
      '\\ No newline at end of file',
      '',
      '--- a/b.sql\t2026-01-01',
      '+++ b/b.sql\t2026-01-02',
      '@@ -1,1 +1,1 @@',
      '--- old',
      '+++ new',
      '@@ -2,1 +2,1 @@',
      '-keep',
      '+kept',
      'diff --git a/gone.txt b/gone.txt',
      'deleted file mode 100644',
      '--- a/gone.txt',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-g',
      '-h',
      '',
    ].join('\n')
    expect((await ws.apply(git)).map((file) => file.action)).toEqual(['modified', 'created', 'modified', 'deleted'])
    expect(ws.tree()).toEqual({
      a: null,
      'a/x.txt': 'one\r\n2\r\n',
      'b.sql': '++ new\nkept\n',
      'new.txt': 'n1\nn2',
    })
  })

  test('an LF patch keeps a CRLF file CRLF when path is given', async () => {
    const ws = workspace({ f: 'a\r\nb\r\n' })
    await ws.apply('@@ -1,2 +1,2 @@\n a\n-b\n+B\n', 'f')
    expect(ws.tree()).toEqual({ f: 'a\r\nB\r\n' })
  })

  test('path may accompany a patch block only if it names the same single file', async () => {
    const ws = workspace({ f: 'a\n', g: 'a\n' })
    const block = v4a('*** Update File: f', '-a', '+b')
    await expect(ws.apply(block, 'g')).rejects.toThrow(/path conflicts/)
    await expect(
      ws.apply('--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n+b\n--- a/g\n+++ b/g\n@@ -1 +1 @@\n-a\n+b\n', 'f'),
    ).rejects.toThrow(/more than one file/)
    expect(ws.tree()).toEqual({ f: 'a\n', g: 'a\n' })
    await ws.apply(block, 'f')
    expect(ws.tree()).toEqual({ f: 'b\n', g: 'a\n' })
  })
})

describe('a patch that fails changes nothing', () => {
  const good = [
    '*** Update File: a.txt',
    '@@',
    '-a',
    '+A',
    '*** Add File: made/new.txt',
    '+n',
    '*** Delete File: d.txt',
  ]
  const files = { 'a.txt': 'a\n', 'b.txt': 'b\n', 'd.txt': 'd\n', 'dir/x': 'x\n' }

  for (const [name, error, bad] of [
    ['a missing hunk', /not found/, ['*** Update File: b.txt', '@@', '-nope', '+B']],
    ['a no-op', /no-op/, ['*** Update File: b.txt', '@@', ' b']],
    ['a missing file', /file not found/, ['*** Update File: nope.txt', '@@', '-b', '+B']],
    ['a missing file to delete', /file not found/, ['*** Delete File: nope.txt']],
    ['a directory to delete', /not a regular file/, ['*** Delete File: dir']],
    ['adding over a file', /already exists/, ['*** Add File: b.txt', '+B']],
    ['adding below a file', /not a directory/i, ['*** Add File: b.txt/x', '+B']],
    ['moving over a file', /already exists/, ['*** Update File: b.txt', '*** Move to: dir/x']],
    ['two operations on one file', /conflicting operations/, ['*** Update File: d.txt', '@@', '-d', '+D']],
    ['an unprefixed added line', /invalid line/, ['*** Add File: c.txt', 'oops']],
    ['a header without a path', /no path/, ['*** Delete File: ']],
    ['an update without hunks', /no hunks/, ['*** Update File: b.txt']],
    ['a relative path outside', /escapes workspace/, ['*** Add File: ../escaped.txt', '+x']],
    ['an absolute path outside', /escapes workspace/, ['*** Delete File: /etc/hosts']],
    ['a move outside', /escapes workspace/, ['*** Update File: b.txt', '*** Move to: ../b.txt']],
  ] as const) {
    test(name, async () => {
      const ws = workspace(files)
      const before = ws.tree()
      await expect(ws.apply(v4a(...good, ...bad))).rejects.toThrow(error)
      expect(ws.tree()).toEqual(before)
      expect(ws.hashes.size).toBe(0)
    })
  }

  test('a truncated patch, or one that names no file', async () => {
    const ws = workspace(files)
    await expect(ws.apply(['*** Begin Patch', ...good].join('\n'))).rejects.toThrow(/End Patch/)
    await expect(ws.apply('@@ -1 +1 @@\n-a\n+A')).rejects.toThrow(/names no target file/)
    await expect(ws.apply('--- a/a.txt\n+++ b/c.txt\n@@ -1 +1 @@\n-a\n+A')).rejects.toThrow(/cannot rename/)
    await expect(ws.apply('--- a/a.txt\n+++ /dev/null\n@@ -1 +1 @@\n-a\n+A')).rejects.toThrow(/whole file/)
    expect(Object.keys(ws.tree())).toEqual(['a.txt', 'b.txt', 'd.txt', 'dir', 'dir/x'])
    expect(readFileSync(join(ws.cwd, 'a.txt'), 'utf8')).toBe('a\n')
  })

  test('symlinks cannot lead a write, move or delete outside', async () => {
    const outside = workspace({ 'secret.txt': 's\n' })
    const ws = workspace(files)
    symlinkSync(outside.cwd, join(ws.cwd, 'out'))
    symlinkSync(join(outside.cwd, 'secret.txt'), join(ws.cwd, 'link.txt'))
    symlinkSync('b.txt', join(ws.cwd, 'alias.txt'))
    for (const bad of [
      ['*** Add File: out/new.txt', '+x'],
      ['*** Add File: out/deep/new.txt', '+x'],
      ['*** Delete File: out/secret.txt'],
      ['*** Update File: link.txt', '@@', '-s', '+S'],
      ['*** Update File: b.txt', '*** Move to: out/b.txt'],
    ]) {
      await expect(ws.apply(v4a(...good, ...bad))).rejects.toThrow(/escapes workspace/)
    }
    // Two names of one file are one file.
    await expect(ws.apply(v4a('*** Update File: alias.txt', '-b', '+B', '*** Delete File: b.txt'))).rejects.toThrow(
      /conflicting operations/,
    )
    expect(outside.tree()).toEqual({ 'secret.txt': 's\n' })
    for (const [name, content] of Object.entries({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'd.txt': 'd\n' })) {
      expect(readFileSync(join(ws.cwd, name), 'utf8')).toBe(content)
    }
  })

  test('a file that changed since it was read, for update, move and delete', async () => {
    for (const stale of [
      ['*** Update File: b.txt', '@@', '-b', '+B'],
      ['*** Update File: b.txt', '*** Move to: c.txt'],
      ['*** Delete File: b.txt'],
    ]) {
      const ws = workspace(files)
      ws.hashes.set(join(ws.cwd, 'b.txt'), contentHash('older\n'))
      const before = ws.tree()
      await expect(ws.apply(v4a(...good, ...stale))).rejects.toThrow(/stale read/)
      expect(ws.tree()).toEqual(before)
    }
  })

  test.skipIf(process.getuid?.() === 0)('a write that fails midway is undone', async () => {
    const ws = workspace(files)
    const before = ws.tree()
    chmodSync(join(ws.cwd, 'dir'), 0o555)
    try {
      await expect(ws.apply(v4a(...good, '*** Update File: dir/x', '@@', '-x', '+X'))).rejects.toThrow()
      await expect(ws.apply(v4a(...good, '*** Delete File: dir/x'))).rejects.toThrow()
      expect(ws.tree()).toEqual(before)
    } finally {
      chmodSync(join(ws.cwd, 'dir'), 0o755)
    }
  })

  test('a truncated hunk in a later file', async () => {
    const ws = workspace(files)
    const before = ws.tree()
    const patch = '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+A\n'
    for (const rest of [
      '--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-b\n',
      '--- /dev/null\n+++ b/n\n@@ -0,0 +1,2 @@\n+n\n',
    ]) {
      await expect(ws.apply(patch + rest)).rejects.toThrow(/incomplete or miscounted/)
      expect(ws.tree()).toEqual(before)
    }
  })

  test.skipIf(process.getuid?.() === 0)('names near the filesystem limit are restored too', async () => {
    const [deleted, updated, moved] = ['d', 'u', 'm'].map((letter) => letter.repeat(240)) as [string, string, string]
    const ws = workspace({ ...files, [deleted]: 'd\n', [updated]: 'u\n', [moved]: 'm\n' })
    const before = ws.tree()
    const patch = [
      `*** Delete File: ${deleted}`,
      `*** Update File: ${updated}`,
      '-u',
      '+U',
      `*** Update File: ${moved}`,
      '*** Move to: elsewhere',
    ]
    chmodSync(join(ws.cwd, 'dir'), 0o555)
    try {
      const failure = await ws.apply(v4a(...patch, '*** Delete File: dir/x')).catch((error: Error) => error.message)
      expect(failure).toBeString()
      expect(failure).not.toContain('could not undo')
      expect(ws.tree()).toEqual(before)
    } finally {
      chmodSync(join(ws.cwd, 'dir'), 0o755)
    }
    await ws.apply(v4a(...patch))
    const { [deleted]: _gone, [moved]: _old, ...kept } = before
    expect(ws.tree()).toEqual({ ...kept, [updated]: 'U\n', elsewhere: 'm\n' })
  })

  /** Apply `patch` while `interfere` runs after temp file number `at` is written, before it replaces anything. */
  async function applyDuring(ws: Workspace, patch: string, interfere: () => void, at = 1): Promise<string> {
    const realWrite = Bun.write
    let writes = 0
    Bun.write = (async (...args: Parameters<typeof realWrite>) => {
      const written = await realWrite(...args)
      if (++writes === at) interfere()
      return written
    }) as typeof realWrite
    try {
      return await ws.apply(patch).then(
        () => 'applied',
        (error: Error) => error.message,
      )
    } finally {
      Bun.write = realWrite
    }
  }

  test('a file that changes while the patch is applied keeps the other change', async () => {
    const ops = {
      'a.txt': ['*** Update File: a.txt', '-a', '+A', '*** Update File: b.txt', '-b', '+B'],
      'b.txt': ['*** Update File: a.txt', '-a', '+A', '*** Update File: b.txt', '-b', '+B'],
      'd.txt': ['*** Update File: a.txt', '-a', '+A', '*** Delete File: d.txt'],
      'new.txt': ['*** Update File: a.txt', '-a', '+A', '*** Add File: new.txt', '+n'],
    }
    for (const [name, lines] of Object.entries(ops)) {
      const ws = workspace(files)
      const before = ws.tree()
      const message = await applyDuring(ws, v4a(...lines), () => writeFileSync(join(ws.cwd, name), 'theirs\n'))
      expect(message).toMatch(/changed while the patch was being applied|already exists/)
      expect(ws.tree()).toEqual({ ...before, [name]: 'theirs\n' })
      expect(ws.hashes.size).toBe(0)
    }
  })

  test('undoing a step keeps what someone else wrote to the file since', async () => {
    const steps = {
      'a.txt': ['*** Update File: a.txt', '-a', '+A'],
      'new.txt': ['*** Add File: new.txt', '+n'],
    }
    for (const [name, lines] of Object.entries(steps)) {
      const ws = workspace(files)
      const before = ws.tree()
      const patch = v4a(...lines, '*** Update File: b.txt', '-b', '+B')
      // The second temp file is for b.txt, so the first step is already on disk.
      const interfere = (): void => {
        for (const changed of [name, 'b.txt']) writeFileSync(join(ws.cwd, changed), 'theirs\n')
      }
      const message = await applyDuring(ws, patch, interfere, 2)
      expect(message).toContain('changed while the patch was being applied')
      expect(message).toContain(`${join(ws.cwd, name)} changed after the patch wrote it`)
      expect(ws.tree()).toEqual({ ...before, [name]: 'theirs\n', 'b.txt': 'theirs\n' })
    }
  })

  test('undoing a step keeps a file that replaced the written one, even with the same content', async () => {
    const steps = {
      'a.txt': ['*** Update File: a.txt', '-a', '+A'],
      'new.txt': ['*** Add File: new.txt', '+n'],
      'moved.txt': ['*** Update File: a.txt', '*** Move to: moved.txt'],
    }
    for (const [name, lines] of Object.entries(steps)) {
      const ws = workspace(files)
      const before = ws.tree()
      const path = join(ws.cwd, name)
      let content = ''
      let theirs = 0
      const interfere = (): void => {
        content = readFileSync(path, 'utf8')
        writeFileSync(`${path}.theirs`, content)
        theirs = statSync(`${path}.theirs`).ino
        renameSync(`${path}.theirs`, path)
        writeFileSync(join(ws.cwd, 'b.txt'), 'theirs\n')
      }
      const message = await applyDuring(ws, v4a(...lines, '*** Update File: b.txt', '-b', '+B'), interfere, 2)
      expect(message).toContain(`${path} changed after the patch wrote it`)
      expect(statSync(path).ino).toBe(theirs)
      expect(ws.tree()).toEqual({ ...before, [name]: content, 'b.txt': 'theirs\n' })
    }
  })

  test('a folder replaced by a symlink while the patch is applied leads nothing outside', async () => {
    const outside = workspace({})
    const ws = workspace(files)
    let tmpName = ''
    const message = await applyDuring(ws, v4a('*** Add File: dir/new.txt', '+n'), () => {
      renameSync(join(ws.cwd, 'dir'), join(ws.cwd, 'dir-old'))
      tmpName = readdirSync(join(ws.cwd, 'dir-old')).find((name) => name.startsWith('.orchentra-tmp-'))!
      writeFileSync(join(outside.cwd, tmpName), 'keep\n')
      symlinkSync(outside.cwd, join(ws.cwd, 'dir'))
    })
    expect(message).toContain('leads to another place')
    // The temp path now names a file outside, which is not the one that was written.
    expect(outside.tree()).toEqual({ [tmpName]: 'keep\n' })
    // The temp file was written before the folder was renamed, so it has to be cleaned up there.
    expect(readdirSync(join(ws.cwd, 'dir-old'))).toEqual(['x'])
  })

  test('a temp file is cleaned up only in the very folder it was written to', async () => {
    const patch = v4a('*** Update File: a.txt', '-a', '+A', '*** Add File: dir/n', '+n')
    // Renamed next to its old place, the folder is found again; moved elsewhere, nothing is removed.
    for (const [renamed, cleaned] of [
      ['dir-old', true],
      ['far/dir-old', false],
    ] as const) {
      const ws = workspace({ ...files, 'far/y': 'y\n' })
      const [dir, old] = [join(ws.cwd, 'dir'), join(ws.cwd, renamed)]
      let tmpName = ''
      const interfere = (): void => {
        tmpName = readdirSync(dir).find((name) => name.startsWith('.orchentra-tmp-'))!
        renameSync(dir, old)
        mkdirSync(dir)
        writeFileSync(join(dir, tmpName), 'theirs\n')
      }
      const message = await applyDuring(ws, patch, interfere, 2)
      expect(message).toContain(`${realpathSync(dir)} could not be verified`)
      expect(readdirSync(dir)).toEqual([tmpName])
      expect(readFileSync(join(dir, tmpName), 'utf8')).toBe('theirs\n')
      expect(readdirSync(old).sort()).toEqual(cleaned ? ['x'] : [tmpName, 'x'])
      expect(readFileSync(join(ws.cwd, 'a.txt'), 'utf8')).toBe('a\n')
    }
  })

  test('cleaning up a temp file that became a symlink leaves what it leads to', async () => {
    const outside = workspace({ keep: 'keep\n' })
    const ws = workspace(files)
    const before = ws.tree()
    const message = await applyDuring(ws, v4a('*** Update File: a.txt', '-a', '+A'), () => {
      const tmp = join(
        ws.cwd,
        readdirSync(ws.cwd).find((name) => name.startsWith('.orchentra-tmp-'))!,
      )
      unlinkSync(tmp)
      symlinkSync(join(outside.cwd, 'keep'), tmp)
    })
    expect(message).not.toBe('applied')
    expect(outside.tree()).toEqual({ keep: 'keep\n' })
    expect(ws.tree()).toEqual(before)
  })

  test('a file can be written to a new folder, but not over a folder', async () => {
    const ws = workspace(files)
    await writeFileInWorkspace('new/földer/ñ.txt', 'n\n', ws.cwd)
    expect(readdirSync(join(ws.cwd, 'new/földer'))).toHaveLength(1)
    expect(readFileSync(join(ws.cwd, 'new/földer/ñ.txt'), 'utf8')).toBe('n\n')
    await expect(writeFileInWorkspace('dir', 'x\n', ws.cwd)).rejects.toThrow(/is a directory/)
  })

  test.skipIf(process.getuid?.() === 0)('a write to a folder its owner cannot read changes nothing', async () => {
    const outside = workspace({ x: 'keep\n' })
    const ws = workspace(files)
    const before = ws.tree()
    const dir = join(ws.cwd, 'dir')
    symlinkSync(outside.cwd, join(ws.cwd, 'out'))
    chmodSync(dir, 0o300)
    try {
      for (const name of ['dir/x', 'dir/new.txt']) {
        await expect(writeFileInWorkspace(name, 'X\n', ws.cwd)).rejects.toThrow(/could not be verified/)
      }
      await expect(ws.apply(v4a(...good, '*** Update File: dir/x', '-x', '+X'))).rejects.toThrow(
        /could not be verified/,
      )
    } finally {
      chmodSync(dir, 0o755)
    }
    unlinkSync(join(ws.cwd, 'out'))
    expect(ws.tree()).toEqual(before)
    expect(outside.tree()).toEqual({ x: 'keep\n' })
  })

  test.skipIf(process.getuid?.() === 0)('a folder that becomes unreadable during the write is left alone', async () => {
    const ws = workspace(files)
    const dir = join(ws.cwd, 'dir')
    const message = await applyDuring(ws, v4a('*** Update File: dir/x', '-x', '+X'), () => chmodSync(dir, 0o300))
    chmodSync(dir, 0o755)
    expect(message).toContain('could not be verified')
    expect(readFileSync(join(dir, 'x'), 'utf8')).toBe('x\n')
  })

  test('a dangling symlink is replaced where it is stored, unless that is outside', async () => {
    const outside = workspace({})
    const ws = workspace({ 'sub/x': 'x\n' })
    const [dangling, escape] = [join(ws.cwd, 'sub/dangling'), join(ws.cwd, 'sub/escape')]
    symlinkSync('sub', join(ws.cwd, 'linkdir'))
    symlinkSync('../other/missing', dangling)
    symlinkSync(join(outside.cwd, 'missing'), escape)
    symlinkSync(outside.cwd, join(ws.cwd, 'out'))
    symlinkSync(join(ws.cwd, 'missing'), join(outside.cwd, 'dangling'))
    symlinkSync(join(outside.cwd, 'missing_dir'), join(ws.cwd, 'dangling_out_dir'))
    expect(await isSymlinkEscape(dangling, ws.cwd)).toBe(false)
    expect(await isSymlinkEscape(escape, ws.cwd)).toBe(true)

    for (const [name, link] of [
      ['linkdir/dangling', dangling],
      ['linkdir/escape', escape],
    ] as const) {
      await writeFileInWorkspace(name, 'd\n', ws.cwd)
      expect(lstatSync(link).isFile()).toBe(true)
      expect(readFileSync(link, 'utf8')).toBe('d\n')
    }
    for (const name of ['out/dangling', 'dangling_out_dir/new.txt']) {
      await expect(writeFileInWorkspace(name, 'e\n', ws.cwd)).rejects.toThrow(/escapes workspace boundary/)
    }
    expect(readdirSync(ws.cwd).sort()).toEqual(['dangling_out_dir', 'linkdir', 'out', 'sub'])
    expect(readdirSync(outside.cwd)).toEqual(['dangling'])
    expect(lstatSync(join(outside.cwd, 'dangling')).isSymbolicLink()).toBe(true)
  })

  test('a chain of more than 40 symlinks is refused', async () => {
    const ws = workspace({ 'real.txt': 'r\n' })
    for (let i = 0; i <= 41; i++) {
      symlinkSync(i < 41 ? `link${i + 1}` : 'real.txt', join(ws.cwd, `link${i}`))
      symlinkSync(i < 41 ? `dangling${i + 1}` : 'missing.txt', join(ws.cwd, `dangling${i}`))
    }
    const names = readdirSync(ws.cwd).sort()
    for (const name of ['link0', 'dangling0']) {
      await expect(writeFileInWorkspace(name, 'w\n', ws.cwd)).rejects.toThrow(/ELOOP|too many symlinks/)
    }
    expect(lstatSync(join(ws.cwd, 'dangling0')).isSymbolicLink()).toBe(true)
    await expect(ws.apply(v4a('*** Update File: link0', '-r', '+w'))).rejects.toThrow(/ELOOP|too many symlinks/)
    expect(lstatSync(join(ws.cwd, 'link0')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(ws.cwd, 'real.txt'), 'utf8')).toBe('r\n')
    expect(readdirSync(ws.cwd).sort()).toEqual(names)
  })

  test('a symlinked folder and the links in it share one limit of 40', async () => {
    const ws = workspace({ 'real_dir/real.txt': 'r\n' })
    const cwd = realpathSync(ws.cwd)
    const file = join(cwd, 'real_dir/real.txt')
    symlinkSync('real_dir', join(cwd, 'p'))
    for (let i = 0; i < 40; i++) symlinkSync(i < 39 ? `link${i + 1}` : 'real.txt', join(cwd, `real_dir/link${i}`))
    chmodSync(file, 0o200)

    // The folder can be resolved in one go, but not the links to the unreadable file.
    const real = realpathSync.native
    const native = spyOn(realpathSync, 'native').mockImplementation(((path: string) => {
      if (/\/link\d+$/.test(path)) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      return real(path)
    }) as typeof real)
    try {
      await expect(writeFileInWorkspace('p/link0', 'no\n', cwd)).rejects.toThrow(/too many symlinks/)
      await writeFileInWorkspace('p/link1', 'w\n', cwd)
    } finally {
      native.mockRestore()
      chmodSync(file, 0o600)
    }
    expect(readFileSync(file, 'utf8')).toBe('w\n')
    expect(lstatSync(join(cwd, 'real_dir/link1')).isSymbolicLink()).toBe(true)
  })

  test('a symlink through a missing folder never leads a write to the file its text names', async () => {
    const ws = workspace({ 'package.json': '{}\n' })
    const link = join(ws.cwd, 'link')
    symlinkSync('missing-dir/../package.json', link)
    // A patch adds a file only where nothing is, not even a dangling symlink.
    await expect(ws.apply(v4a('*** Add File: link', '+x'))).rejects.toThrow(/already exists/)
    await expect(ws.apply(v4a('*** Update File: link', '-{}', '+x'))).rejects.toThrow(/file not found/)
    await expect(writeFileInWorkspace('link/child.txt', 'x\n', ws.cwd)).rejects.toThrow(/missing folder/)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)

    await writeFileInWorkspace('link', 'x\n', ws.cwd)
    expect(lstatSync(link).isFile()).toBe(true)
    expect(ws.tree()).toEqual({ link: 'x\n', 'package.json': '{}\n' })
  })

  test('a new file can be written through a symlinked folder', async () => {
    const ws = workspace(files)
    symlinkSync('dir', join(ws.cwd, 'link'))
    expect(await applyDuring(ws, v4a('*** Add File: link/new.txt', '+n'), () => {})).toBe('applied')
    await writeFileInWorkspace('link/other.txt', 'o\n', ws.cwd)
    expect(readdirSync(join(ws.cwd, 'dir')).sort()).toEqual(['new.txt', 'other.txt', 'x'])
  })

  test('overwriting a file its owner cannot read keeps its mode', async () => {
    const ws = workspace(files)
    const path = join(ws.cwd, 'a.txt')
    chmodSync(path, 0o200)
    await writeFileInWorkspace('a.txt', 'A\n', ws.cwd)
    expect(statSync(path).mode & 0o777).toBe(0o200)
    chmodSync(path, 0o600)
    expect(readFileSync(path, 'utf8')).toBe('A\n')
  })

  test('symlinks to what its owner cannot read are followed, but not out of the workspace', async () => {
    const outside = workspace({ 'secret.txt': 's\n', 'sub/x': 'x\n', 'drop/x': 'x\n' })
    const before = outside.tree()
    const ws = workspace({ ...files, 'secret.txt': 'mine\n' })
    const target = join(ws.cwd, 'a.txt')
    const secret = join(outside.cwd, 'secret.txt')
    const drop = join(outside.cwd, 'drop')
    symlinkSync('a.txt', join(ws.cwd, 'inside'))
    symlinkSync(secret, join(ws.cwd, 'absolute'))
    symlinkSync(join(outside.cwd, 'sub'), join(ws.cwd, 'sub'))
    // Read as text this is the workspace's own secret.txt, but `sub/..` is the folder outside.
    symlinkSync('sub/../secret.txt', join(ws.cwd, 'dotdot'))
    symlinkSync(drop, join(ws.cwd, 'drop'))
    chmodSync(target, 0o200)
    chmodSync(secret, 0o200)
    chmodSync(drop, 0o300)
    try {
      await writeFileInWorkspace('inside', 'A\n', ws.cwd)
      expect(lstatSync(join(ws.cwd, 'inside')).isSymbolicLink()).toBe(true)
      for (const name of ['absolute', 'dotdot', 'drop/new.txt']) {
        await expect(writeFileInWorkspace(name, 'out\n', ws.cwd)).rejects.toThrow(/escapes workspace boundary/)
      }
      expect(await isSymlinkEscape(join(ws.cwd, 'absolute'), ws.cwd)).toBe(true)
    } finally {
      chmodSync(target, 0o600)
      chmodSync(secret, 0o600)
      chmodSync(drop, 0o700)
    }
    expect(readFileSync(target, 'utf8')).toBe('A\n')
    expect(outside.tree()).toEqual(before)
  })
})

describe('read hashes and symlinks', () => {
  function linked(): Workspace & { alias: string; real: string } {
    const ws = workspace({ 'b.txt': 'b\n' })
    symlinkSync('b.txt', join(ws.cwd, 'alias.txt'))
    return { ...ws, alias: join(ws.cwd, 'alias.txt'), real: join(ws.cwd, 'b.txt') }
  }
  const patchFor = (name: string, from: string, to: string): string =>
    v4a(`*** Update File: ${name}`, `-${from}`, `+${to}`)

  test('a stale hash under one name blocks a change through the other', async () => {
    const { cwd, hashes, apply, alias, real } = linked()
    for (const [name, key] of [
      ['alias.txt', real],
      ['alias.txt', realpathSync(real)],
      ['b.txt', alias],
    ] as const) {
      hashes.clear()
      hashes.set(key, contentHash('older\n'))
      await expect(apply(patchFor(name, 'b', 'B'))).rejects.toThrow(/stale read/)
      await expect(editFileInWorkspace(name, 'b', 'B', false, cwd, hashes)).rejects.toThrow(/stale read/)
      expect(readFileSync(real, 'utf8')).toBe('b\n')
    }
  })

  test('a change or read through one name updates the hash under every name', async () => {
    const { cwd, hashes, apply, alias, real } = linked()
    const keys = [alias, real, realpathSync(real)]
    for (const key of keys) hashes.set(key, contentHash('b\n'))
    await apply(patchFor('alias.txt', 'b', 'B'))
    expect(lstatSync(alias).isSymbolicLink()).toBe(true)
    for (const key of keys) expect(hashes.get(key)).toBe(contentHash('B\n'))
    await apply(patchFor('b.txt', 'B', 'C'))
    await editFileInWorkspace('alias.txt', 'C', 'D', false, cwd, hashes)
    for (const key of keys) expect(hashes.get(key)).toBe(contentHash('D\n'))

    writeFileSync(real, 'e\n')
    await readFileInWorkspace('alias.txt', cwd, undefined, undefined, hashes)
    await apply(v4a('*** Delete File: b.txt'))
    expect(hashes.size).toBe(0)
  })

  test('a recorded file that can no longer be resolved does not fail work on another', async () => {
    const { cwd, hashes, alias, real } = linked()
    await readFileInWorkspace('alias.txt', cwd, undefined, undefined, hashes)
    unlinkSync(alias)
    symlinkSync('alias.txt', alias)
    await editFileInWorkspace('b.txt', 'b', 'B', false, cwd, hashes)
    expect(readFileSync(real, 'utf8')).toBe('B\n')
    expect(hashes.get(real)).toBe(contentHash('B\n'))
  })

  test('a file read or changed through a symlink stays guarded when the symlink is gone', async () => {
    const throughAlias: ((ws: Workspace) => Promise<unknown>)[] = [
      ({ cwd, hashes }) => readFileInWorkspace('alias.txt', cwd, undefined, undefined, hashes),
      ({ cwd, hashes }) => writeFileInWorkspace('alias.txt', 'b\n', cwd, hashes),
      ({ cwd, hashes }) => editFileInWorkspace('alias.txt', 'b', 'B', false, cwd, hashes),
      ({ apply }) => apply(patchFor('alias.txt', 'b', 'B')),
    ]
    for (const step of throughAlias) {
      const ws = linked()
      await step(ws)
      unlinkSync(ws.alias)
      writeFileSync(ws.real, 'theirs\n')
      await expect(ws.apply(patchFor('b.txt', 'theirs', 'ours'))).rejects.toThrow(/stale read/)
      expect(readFileSync(ws.real, 'utf8')).toBe('theirs\n')
    }
  })
})

describe('apply_patch tool', () => {
  function ctx(cwd: string): ToolContext {
    return { cwd, sharedState: { fileReadHashes: new Map() } as unknown as SharedToolState } as ToolContext
  }

  test('returns diff evidence and file artifact on success', async () => {
    const cwd = tempWorkspace()
    writeFileSync(join(cwd, 'math.js'), FILE)
    const result = await filePatchTool.execute(
      {
        path: 'math.js',
        patch: ['@@ -1,3 +1,3 @@', ' function add(a, b) {', '-  return a - b', '+  return a + b', ' }'].join('\n'),
      },
      ctx(cwd),
    )
    expect(result.isError).toBe(false)
    expect(result.content).toContain('1 hunk(s)')
    expect(result.artifacts?.[0]).toMatchObject({ kind: 'file', action: 'modified' })
    expect(result.evidence?.[0]?.kind).toBe('diff')
  })

  test('missing args and failed patches surface as tool errors', async () => {
    const cwd = tempWorkspace()
    writeFileSync(join(cwd, 'math.js'), FILE)
    expect(filePatchTool.inputSchema).toMatchObject({ required: ['patch'], additionalProperties: false })
    expect((await filePatchTool.execute({ path: 'math.js' }, ctx(cwd))).isError).toBe(true)
    const bad = await filePatchTool.execute({ path: 'math.js', patch: '@@ -1,1 +1,1 @@\n-nope\n+yep' }, ctx(cwd))
    expect(bad.isError).toBe(true)
    expect(bad.content).toContain('patch error')
  })
})
