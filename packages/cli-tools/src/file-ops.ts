import { join, resolve, dirname, basename, extname, relative } from 'node:path'
import { chmodSync, existsSync, lstatSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'

const MAX_READ_SIZE = 10 * 1024 * 1024
const MAX_WRITE_SIZE = 10 * 1024 * 1024

type WorkspaceRoots = string | readonly string[]

export interface TextFilePayload {
  filePath: string
  content: string
  numLines: number
  startLine: number
  totalLines: number
}

export interface ReadFileOutput {
  type: string
  file: TextFilePayload
  /** sha256 of the FULL file content (not the selected range) — stale-read guard for later edits. */
  sha256: string
}

export interface StructuredPatchHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: string[]
}

export interface WriteFileOutput {
  type: string
  filePath: string
  content: string
  structuredPatch: StructuredPatchHunk[]
  originalFile?: string
}

export interface EditFileOutput {
  filePath: string
  oldString: string
  newString: string
  originalFile: string
  updatedFile: string
  structuredPatch: StructuredPatchHunk[]
  userModified: boolean
  replaceAll: boolean
}

export interface GlobSearchOutput {
  durationMs: number
  numFiles: number
  filenames: string[]
  truncated: boolean
}

export interface GrepSearchInput {
  pattern: string
  path?: string
  glob?: string
  outputMode?: string
  before?: number
  after?: number
  context?: number
  lineNumbers?: boolean
  caseInsensitive?: boolean
  fileType?: string
  headLimit?: number
  offset?: number
  multiline?: boolean
}

export interface GrepSearchOutput {
  mode?: string
  numFiles: number
  filenames: string[]
  content?: string
  numLines?: number
  numMatches?: number
  appliedLimit?: number
  appliedOffset?: number
}

export function contentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * Write via a temp file in the same directory + rename, so a crash mid-write
 * never leaves a half-written target. rename(2) is atomic within a filesystem;
 * same-directory keeps the temp on the same mount.
 *
 * Symlinks are written through and an existing file keeps its mode. A dangling
 * link is replaced instead: its target was never boundary-checked.
 */
async function atomicWrite(absolutePath: string, content: string): Promise<void> {
  const target = realpathOrResolve(absolutePath)
  const existing = statSync(target, { throwIfNoEntry: false })
  const mode = existing && existing.mode & 0o7777
  const tmp = join(dirname(target), `.${basename(target)}.tmp-${randomBytes(6).toString('hex')}`)
  try {
    // Create with the mode so a private file is never briefly readable, then
    // chmod because creation is subject to the umask.
    await Bun.write(tmp, content, { mode })
    if (mode !== undefined) chmodSync(tmp, mode)
    renameSync(tmp, target)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {
      // temp never created or already renamed
    }
    throw err
  }
}

function isBinaryContent(buffer: Uint8Array): boolean {
  const checkLength = Math.min(buffer.length, 8192)
  for (let i = 0; i < checkLength; i++) {
    if (buffer[i] === 0) return true
  }
  return false
}

function normalizePath(filePath: string): string {
  return resolve(filePath)
}

function normalizePathAllowMissing(filePath: string): string {
  const candidate = resolve(filePath)
  try {
    return Bun.file(candidate).name ? candidate : candidate
  } catch {
    const parent = dirname(candidate)
    const name = basename(candidate)
    try {
      const realParent = resolve(parent)
      return join(realParent, name)
    } catch {
      return candidate
    }
  }
}

function workspaceRootList(workspaceRoot: WorkspaceRoots): string[] {
  const roots = Array.isArray(workspaceRoot) ? workspaceRoot : [workspaceRoot]
  if (roots.length === 0) throw new Error('at least one workspace root is required')
  return roots.map((root) => resolve(root))
}

function resolveWorkspacePath(filePath: string, workspaceRoot: WorkspaceRoots, allowMissing = false): string {
  const root = workspaceRootList(workspaceRoot)[0]!
  const candidate = filePath.startsWith('/') ? filePath : join(root, filePath)
  return allowMissing ? normalizePathAllowMissing(candidate) : normalizePath(candidate)
}

function validateWorkspaceBoundary(resolved: string, workspaceRoot: WorkspaceRoots): void {
  const roots = workspaceRootList(workspaceRoot)
  const normalizedPath = resolve(resolved)
  const inside = roots.some((root) => {
    const rootWithSlash = root.endsWith('/') ? root : root + '/'
    return normalizedPath.startsWith(rootWithSlash) || normalizedPath === root
  })
  if (!inside) {
    throw new Error(`path ${normalizedPath} escapes workspace boundary ${roots.join(', ')}`)
  }
}

function realpathOrResolve(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function nearestExistingParent(path: string): string {
  let current = dirname(path)
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) return current
    current = parent
  }
  return current
}

function canonicalizeAllowMissing(path: string): string {
  if (existsSync(path)) return realpathSync(path)
  const parent = nearestExistingParent(path)
  return resolve(realpathOrResolve(parent), relative(parent, path))
}

function validateFilesystemBoundary(resolved: string, workspaceRoot: WorkspaceRoots, allowMissing = false): void {
  const canonicalRoots = workspaceRootList(workspaceRoot).map((root) => canonicalizeAllowMissing(root))
  if (existsSync(resolved)) {
    validateWorkspaceBoundary(realpathSync(resolved), canonicalRoots)
    return
  }

  if (!allowMissing) return
  validateWorkspaceBoundary(canonicalizeAllowMissing(resolved), canonicalRoots)
}

function validateGlobPatternBoundary(pattern: string, basePath: string, workspaceRoot: WorkspaceRoots): void {
  const staticPrefix = pattern.split(/[*?{[]/, 1)[0] ?? pattern
  const candidate = pattern.startsWith('/') ? staticPrefix || '/' : resolve(basePath, staticPrefix || '.')
  validateWorkspaceBoundary(candidate, workspaceRoot)
}

const PATCH_CONTEXT = 3
const MAX_DIFF_EDITS = 1000

/**
 * Index pairs of the lines both versions keep, by Myers' greedy diff.
 * Past MAX_DIFF_EDITS changed lines it keeps none, so the caller sees
 * one whole replacement; use a divide-and-conquer diff if that gets too coarse.
 */
function keptLines(a: string[], b: string[]): [number, number][] {
  const max = Math.min(a.length + b.length, MAX_DIFF_EDITS)
  // reach[mid + k] is the furthest index into `a` on diagonal k = x - y.
  const mid = max + 1
  const reach = new Int32Array(2 * max + 3)
  const history: Int32Array[] = []
  const previousDiagonal = (from: Int32Array, d: number, k: number): number =>
    k === -d || (k !== d && from[mid + k - 1]! < from[mid + k + 1]!) ? k + 1 : k - 1

  for (let d = 0; d <= max; d++) {
    history.push(reach.slice())
    for (let k = -d; k <= d; k += 2) {
      const from = previousDiagonal(reach, d, k)
      let x = reach[mid + from]! + (from < k ? 1 : 0)
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++
      reach[mid + k] = x
      if (x < a.length || x - k < b.length) continue

      const kept: [number, number][] = []
      for (let step = d, diagonal = k; step >= 0; step--) {
        const before = previousDiagonal(history[step]!, step, diagonal)
        const start = Math.max(0, history[step]![mid + before]! + (before < diagonal ? 1 : 0))
        while (x > start) kept.push([--x, x - diagonal])
        x = history[step]![mid + before]!
        diagonal = before
      }
      return kept.reverse()
    }
  }
  return []
}

function makePatch(original: string, updated: string): StructuredPatchHunk[] {
  const a = original.split('\n')
  const b = updated.split('\n')
  // Shared ends are skipped up front so only the edited region is searched.
  const shortest = Math.min(a.length, b.length)
  let head = 0
  while (head < shortest && a[head] === b[head]) head++
  let tail = 0
  while (tail < shortest - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++

  const first = Math.max(0, head - PATCH_CONTEXT)
  const last = Math.max(0, tail - PATCH_CONTEXT)
  const oldLines = a.slice(first, a.length - last)
  const newLines = b.slice(first, b.length - last)

  const lines: string[] = []
  let x = 0
  let y = 0
  for (const [keptX, keptY] of [...keptLines(oldLines, newLines), [oldLines.length, newLines.length]]) {
    while (x < keptX!) lines.push(`-${oldLines[x++]}`)
    while (y < keptY!) lines.push(`+${newLines[y++]}`)
    if (x < oldLines.length) {
      lines.push(` ${oldLines[x++]}`)
      y++
    }
  }

  const hunks: StructuredPatchHunk[] = []
  let hunk: StructuredPatchHunk | null = null
  let oldStart = first + 1
  let newStart = first + 1
  lines.forEach((line, i) => {
    const nearby = lines.slice(Math.max(0, i - PATCH_CONTEXT), i + PATCH_CONTEXT + 1)
    if (nearby.every((other) => other.startsWith(' '))) hunk = null
    else {
      if (!hunk) hunks.push((hunk = { oldStart, oldLines: 0, newStart, newLines: 0, lines: [] }))
      hunk.lines.push(line)
      if (!line.startsWith('+')) hunk.oldLines++
      if (!line.startsWith('-')) hunk.newLines++
    }
    if (!line.startsWith('+')) oldStart++
    if (!line.startsWith('-')) newStart++
  })
  return hunks
}

export async function readFile(filePath: string, offset?: number, limit?: number): Promise<ReadFileOutput> {
  const absolutePath = normalizePath(filePath)

  const file = Bun.file(absolutePath)
  const stat = await file.stat()
  if (!stat) throw new Error(`file not found: ${absolutePath}`)
  if (stat.size > MAX_READ_SIZE) {
    throw new Error(`file is too large (${stat.size} bytes, max ${MAX_READ_SIZE} bytes)`)
  }

  const buffer = await file.arrayBuffer()
  if (isBinaryContent(new Uint8Array(buffer))) {
    throw new Error('file appears to be binary')
  }

  const content = await file.text()
  const lines = content.split('\n')
  const startIndex = Math.min(offset ?? 0, lines.length)
  const endIndex = limit !== undefined ? Math.min(startIndex + limit, lines.length) : lines.length
  const selected = lines.slice(startIndex, endIndex).join('\n')

  return {
    type: 'text',
    file: {
      filePath: absolutePath,
      content: selected,
      numLines: endIndex - startIndex,
      startLine: startIndex + 1,
      totalLines: lines.length,
    },
    sha256: contentHash(content),
  }
}

export async function writeFile(filePath: string, content: string): Promise<WriteFileOutput> {
  if (content.length > MAX_WRITE_SIZE) {
    throw new Error(`content is too large (${content.length} bytes, max ${MAX_WRITE_SIZE} bytes)`)
  }

  const absolutePath = normalizePathAllowMissing(filePath)

  let originalFile: string | undefined
  try {
    originalFile = await Bun.file(normalizePath(filePath)).text()
  } catch {
    // file doesn't exist yet
  }

  await atomicWrite(absolutePath, content)

  return {
    type: originalFile !== undefined ? 'update' : 'create',
    filePath: absolutePath,
    content,
    structuredPatch: makePatch(originalFile ?? '', content),
    originalFile,
  }
}

function lineSimilarity(expected: string, candidate: string): number {
  if (expected === candidate) return 1
  if (!expected || !candidate) return 0
  if (candidate.includes(expected)) return 0.9

  const sharedLength = Math.min(expected.length, candidate.length)
  let prefix = 0
  while (prefix < sharedLength && expected[prefix] === candidate[prefix]) prefix++
  let suffix = 0
  while (
    suffix < sharedLength - prefix &&
    expected[expected.length - 1 - suffix] === candidate[candidate.length - 1 - suffix]
  ) {
    suffix++
  }
  return (prefix + suffix) / Math.max(expected.length, candidate.length)
}

const EDIT_WINDOW_LINES = 3
const EDIT_WINDOW_CHARS = 600

/** Where `oldString` nearly matches, with enough exact text around it to correct the edit without a read. */
function closestEditWindow(content: string, oldString: string): string {
  const normalizeWhitespace = (line: string): string => line.trim().replace(/\s+/g, ' ')
  const lines = content.split('\n')
  const candidates = lines.map(normalizeWhitespace)
  const context = oldString.trim().split('\n', 4).map(normalizeWhitespace)
  let bestIndex = 0
  let bestScore = -1
  for (let index = 0; index < lines.length; index++) {
    let score = 0
    const width = Math.min(context.length, lines.length - index)
    for (let offset = 0; offset < width; offset++) {
      score += lineSimilarity(context[offset]!, candidates[index + offset]!)
    }
    if (score > bestScore) {
      bestIndex = index
      bestScore = score
    }
  }

  // Centre on the first line that differs: the start of a long old_string is often right.
  const expected = oldString.replace(/^(?:[^\S\n]*\n)+/, '').split('\n')
  const differing = expected.findIndex((line, offset) => {
    const actual = lines[bestIndex + offset]
    if (actual === undefined) return true
    if (offset === 0) return !actual.endsWith(line)
    return offset === expected.length - 1 ? !actual.startsWith(line) : actual !== line
  })
  const focus = Math.min(bestIndex + Math.max(differing, 0), lines.length - 1)

  const numbered = (index: number): string => `${index + 1}|${lines[index]}`
  let start = Math.max(0, focus - EDIT_WINDOW_LINES)
  let end = Math.min(lines.length - 1, focus + EDIT_WINDOW_LINES)
  const shown = lines.slice(start, end + 1).map((_, offset) => numbered(start + offset))
  while (shown.length > 1 && shown.join('\n').length > EDIT_WINDOW_CHARS) {
    if (focus - start > end - focus) {
      shown.shift()
      start++
    } else {
      shown.pop()
      end--
    }
  }
  let window = shown.join('\n')
  if (window.length > EDIT_WINDOW_CHARS) {
    // Do not leave half of a surrogate pair at the cut.
    window = `${window.slice(0, EDIT_WINDOW_CHARS - 1).replace(/[\uD800-\uDBFF]$/, '')}…`
  }
  return `line ${bestIndex + 1}, first difference at line ${focus + 1} (shown as number|text):\n${window}`
}

function originalEditParts(original: string, parts: string[], matchLength: number): string[] {
  // Map LF-normalized offsets back to the source, retaining untouched EOLs in mixed files.
  const crlf = /\r\n/g
  let nextCr = crlf.exec(original)
  if (nextCr === null) return parts
  let skipped = 0
  const originalOffset = (offset: number): number => {
    while (nextCr !== null && nextCr.index < offset + skipped) {
      skipped++
      nextCr = crlf.exec(original)
    }
    return offset + skipped
  }

  let offset = 0
  return parts.map((part) => {
    const start = originalOffset(offset)
    offset += part.length
    const end = originalOffset(offset)
    offset += matchLength
    return original.slice(start, end)
  })
}

export async function editFile(
  filePath: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  expectedHash?: string,
): Promise<EditFileOutput> {
  const absolutePath = normalizePath(filePath)
  const oldText = oldString.replace(/\r\n/g, '\n')
  const newText = newString.replace(/\r\n/g, '\n')

  if (oldText === newText) {
    throw new Error('old_string and new_string must differ')
  }

  const originalFile = await Bun.file(absolutePath).text()

  if (expectedHash !== undefined && contentHash(originalFile) !== expectedHash) {
    throw new Error(`stale read: ${absolutePath} changed since it was last read — re-read the file and retry the edit`)
  }

  const normalizedFile = originalFile.replace(/\r\n/g, '\n')
  const parts = normalizedFile.split(oldText)
  const occurrences = parts.length - 1
  if (occurrences < 1) {
    throw new Error(`old_string not found in file; closest match at ${closestEditWindow(normalizedFile, oldText)}`)
  }
  if (occurrences > 1 && !replaceAll) {
    throw new Error(
      `old_string matches ${occurrences} times in ${absolutePath}; add surrounding context to make it unique, or pass replace_all: true`,
    )
  }

  const eol = /\r?\n/.exec(originalFile)?.[0]
  const replacement = eol ? newText.replace(/\n/g, eol) : newString
  const updated =
    !oldText && !replaceAll
      ? replacement + originalFile
      : originalEditParts(originalFile, parts, oldText.length).join(replacement)

  await atomicWrite(absolutePath, updated)

  return {
    filePath: absolutePath,
    oldString,
    newString,
    originalFile,
    updatedFile: updated,
    structuredPatch: makePatch(originalFile, updated),
    userModified: false,
    replaceAll,
  }
}

// ── Unified-diff editing (M5 edit dialect) ──────────────────────────────────

export interface ApplyPatchOutput {
  filePath: string
  originalFile: string
  updatedFile: string
  structuredPatch: StructuredPatchHunk[]
  hunksApplied: number
}

interface ParsedHunk {
  oldStart: number
  /** Context + deletion lines — what must exist in the file. */
  oldLines: string[]
  /** Context + addition lines — what replaces them. */
  newLines: string[]
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/

/**
 * Parse and apply a unified diff to `original`. File headers (---/+++) are
 * ignored, but a patch that spans two files is rejected; hunks locate by exact line match at the declared
 * position first, then by unique whole-file search (line-drift tolerant,
 * never fuzzy on content). Ambiguous or missing hunks throw — a wrong guess
 * writes a wrong file.
 */
export function applyUnifiedPatch(original: string, patch: string): { updated: string; hunksApplied: number } {
  const hunks = parseUnifiedPatch(patch)
  if (hunks.length === 0) throw new Error('patch contains no hunks (expected @@ -a,b +c,d @@ sections)')

  let lines = original.split('\n')
  let drift = 0
  for (let i = 0; i < hunks.length; i++) {
    const hunk = hunks[i]
    const at = locateHunk(lines, hunk, hunk.oldStart - 1 + drift, i + 1)
    lines = [...lines.slice(0, at), ...hunk.newLines, ...lines.slice(at + hunk.oldLines.length)]
    drift += hunk.newLines.length - hunk.oldLines.length + (at - (hunk.oldStart - 1 + drift))
  }
  return { updated: lines.join('\n'), hunksApplied: hunks.length }
}

const MULTI_FILE_PATCH = 'patch touches more than one file — call apply_patch once per file, with only its own hunks'

function parseUnifiedPatch(patch: string): ParsedHunk[] {
  const hunks: ParsedHunk[] = []
  let current: ParsedHunk | null = null
  let declaredOld = 0
  let declaredNew = 0
  let file: string | undefined
  // The final newline ends the last line; it is not an empty context line.
  const lines = patch.replace(/\n$/, '').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    const header = HUNK_HEADER.exec(raw)
    if (header) {
      current = { oldStart: Number(header[1]), oldLines: [], newLines: [] }
      declaredOld = Number(header[2] ?? 1)
      declaredNew = Number(header[3] ?? 1)
      hunks.push(current)
      continue
    }
    if (raw.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) {
      const name = `${raw}\n${lines[i + 1]}`.replace(/\t.*/g, '')
      if (!current) file = name
      else if (HUNK_HEADER.test(lines[i + 2] ?? '')) {
        // A deleted "-- x" and an added "++ y" look the same as a file header.
        // They are content only when they are the last two lines the hunk declared.
        const completesHunk = current.oldLines.length === declaredOld - 1 && current.newLines.length === declaredNew - 1
        if (!completesHunk) {
          if (name !== file) throw new Error(MULTI_FILE_PATCH)
          if (lines[i - 1] === '') {
            current.oldLines.pop()
            current.newLines.pop()
          }
          i++
          continue
        }
      }
    }
    if (!current) {
      // Preamble: ---/+++/diff/index headers or blank lines before the first hunk.
      if (raw === '' || /^(---|\+\+\+|diff |index )/.test(raw)) continue
      throw new Error(`unexpected line before first hunk header: ${JSON.stringify(raw)}`)
    }
    if (raw.startsWith('diff ')) throw new Error(MULTI_FILE_PATCH)
    if (raw.startsWith('\\')) continue // "\ No newline at end of file"
    if (raw.startsWith('-')) current.oldLines.push(raw.slice(1))
    else if (raw.startsWith('+')) current.newLines.push(raw.slice(1))
    else {
      // Context — tolerate a completely empty line as empty context (some
      // models drop the leading space on blank context lines).
      const text = raw.startsWith(' ') ? raw.slice(1) : raw
      if (raw !== '' && !raw.startsWith(' ')) {
        throw new Error(`invalid patch line (expected ' ', '-', '+', or '@@'): ${JSON.stringify(raw)}`)
      }
      current.oldLines.push(text)
      current.newLines.push(text)
    }
  }
  return hunks.filter((h) => h.oldLines.length > 0 || h.newLines.length > 0)
}

function locateHunk(lines: string[], hunk: ParsedHunk, expectedAt: number, ordinal: number): number {
  if (hunk.oldLines.length === 0) {
    // Pure insertion with no context: only unambiguous into an empty file.
    if (lines.length === 1 && lines[0] === '') return 0
    throw new Error(`hunk #${ordinal} has no context or deletion lines — add context so it anchors uniquely`)
  }
  const matchesAt = (at: number): boolean =>
    at >= 0 && at + hunk.oldLines.length <= lines.length && hunk.oldLines.every((l, i) => lines[at + i] === l)

  if (matchesAt(expectedAt)) return expectedAt
  const candidates: number[] = []
  for (let at = 0; at + hunk.oldLines.length <= lines.length; at++) {
    if (matchesAt(at)) candidates.push(at)
  }
  if (candidates.length === 1) return candidates[0]
  if (candidates.length === 0) {
    throw new Error(
      `hunk #${ordinal} does not apply: its context/deletion lines were not found — re-read the file and regenerate the patch`,
    )
  }
  throw new Error(`hunk #${ordinal} matches ${candidates.length} locations — add surrounding context to disambiguate`)
}

/** Workspace-guarded unified-diff edit: boundary checks, stale-read hash guard, atomic write. */
export async function patchFileInWorkspace(
  filePath: string,
  patch: string,
  workspaceRoot: string,
  readHashes?: Map<string, string>,
): Promise<ApplyPatchOutput> {
  const absolutePath = resolveWorkspacePath(filePath, workspaceRoot)
  validateWorkspaceBoundary(absolutePath, workspaceRoot)
  validateFilesystemBoundary(absolutePath, workspaceRoot)

  const originalFile = await Bun.file(normalizePath(absolutePath)).text()
  const expectedHash = readHashes?.get(normalizePath(absolutePath))
  if (expectedHash !== undefined && contentHash(originalFile) !== expectedHash) {
    throw new Error(`stale read: ${absolutePath} changed since it was last read — re-read the file and retry the patch`)
  }

  const { updated, hunksApplied } = applyUnifiedPatch(originalFile, patch)
  if (updated === originalFile) throw new Error('patch is a no-op: the file already matches the patched content')
  const canonical = normalizePath(absolutePath)
  await atomicWrite(canonical, updated)
  readHashes?.set(canonical, contentHash(updated))

  return {
    filePath: canonical,
    originalFile,
    updatedFile: updated,
    structuredPatch: makePatch(originalFile, updated),
    hunksApplied,
  }
}

function expandBraces(pattern: string): string[] {
  const openIdx = pattern.indexOf('{')
  if (openIdx === -1) return [pattern]

  const closeIdx = pattern.indexOf('}', openIdx)
  if (closeIdx === -1) return [pattern]

  const prefix = pattern.slice(0, openIdx)
  const suffix = pattern.slice(closeIdx + 1)
  const alternatives = pattern.slice(openIdx + 1, closeIdx)

  return alternatives.split(',').flatMap((alt) => expandBraces(`${prefix}${alt}${suffix}`))
}

export async function globSearch(pattern: string, basePath?: string): Promise<GlobSearchOutput> {
  const start = performance.now()
  const base = basePath ? normalizePath(basePath) : process.cwd()

  const relativePattern = pattern.startsWith('/') ? pattern.slice(base.length + 1) : pattern
  const expanded = expandBraces(relativePattern)

  const seen = new Set<string>()
  const matches: string[] = []

  for (const pat of expanded) {
    const glob = new Bun.Glob(pat)
    for await (const relEntry of glob.scan({ cwd: base, dot: false })) {
      const entry = join(base, relEntry)
      const file = Bun.file(entry)
      const stat = await file.stat().catch(() => null)
      if (stat && !stat.isDirectory() && !seen.has(entry)) {
        seen.add(entry)
        matches.push(entry)
      }
    }
  }

  const truncated = matches.length > 100
  const filenames = matches.slice(0, 100)

  return {
    durationMs: Math.round(performance.now() - start),
    numFiles: filenames.length,
    filenames,
    truncated,
  }
}

/**
 * Regular files under `dir`, recursively. Skips dotfiles (so `.git`) and
 * `node_modules`. Symlinks are neither files nor directories to `Dirent`, so
 * the walk cannot loop or leave the workspace. Unreadable folders are skipped.
 */
function walkFiles(dir: string, files: string[] = []): string[] {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return files
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(fullPath, files)
    else if (entry.isFile()) files.push(fullPath)
  }
  return files
}

export async function grepSearch(input: GrepSearchInput): Promise<GrepSearchOutput> {
  const basePath = input.path ? normalizePath(input.path) : process.cwd()
  const outputMode = input.outputMode ?? 'files_with_matches'

  const flags: string[] = []
  if (input.caseInsensitive) flags.push('i')
  // Count mode scans the whole file at once: matchAll needs 'g', and 'm' keeps
  // ^/$ anchored per line like the line-by-line modes.
  if (input.multiline || outputMode === 'count') flags.push('m')
  if (outputMode === 'count') flags.push('g')

  const regex = new RegExp(input.pattern, flags.join(''))

  const context = input.context ?? 0

  const filenames: string[] = []
  const contentLines: string[] = []
  let totalMatches = 0

  // Negation is applied after combining the candidate paths: asked of a negated glob, any one non-matching
  // path (such as the empty relative path of a single file) would admit an excluded file.
  const bangs = input.glob?.match(/^!*/)?.[0].length ?? 0
  const glob = input.glob ? new Bun.Glob(input.glob.slice(bangs)) : null
  const negated = bangs % 2 === 1
  const typeExt = input.fileType ? `.${input.fileType}` : null

  const baseStat = await Bun.file(basePath)
    .stat()
    .catch(() => null)
  let allFiles: string[]
  if (baseStat?.isDirectory()) {
    allFiles = walkFiles(basePath)
  } else {
    allFiles = [basePath]
  }

  for (const filePath of allFiles) {
    if (glob && [filePath, basename(filePath), relative(basePath, filePath)].some((p) => glob.match(p)) === negated)
      continue
    if (typeExt && extname(filePath) !== typeExt) continue

    const fileContents = await Bun.file(filePath)
      .text()
      .catch(() => null)
    if (fileContents === null) continue

    if (outputMode === 'count') {
      const count = Array.from(fileContents.matchAll(regex)).length
      if (count > 0) {
        filenames.push(filePath)
        totalMatches += count
      }
      continue
    }

    const lines = fileContents.split('\n')
    const matchedLines: number[] = []
    for (let i = 0; i < lines.length; i++) {
      if (regex.test(lines[i])) {
        totalMatches++
        matchedLines.push(i)
      }
    }

    if (matchedLines.length === 0) continue

    filenames.push(filePath)
    if (outputMode === 'content') {
      for (const index of matchedLines) {
        const start = Math.max(0, index - (input.before ?? context))
        const end = Math.min(lines.length, index + (input.after ?? context) + 1)
        for (let current = start; current < end; current++) {
          const prefix = input.lineNumbers !== false ? `${filePath}:${current + 1}:` : `${filePath}:`
          contentLines.push(`${prefix}${lines[current]}`)
        }
      }
    }
  }

  const { result: limitedFilenames, appliedLimit, appliedOffset } = applyLimit(filenames, input.headLimit, input.offset)

  if (outputMode === 'content') {
    const {
      result: limitedContent,
      appliedLimit: contentLimit,
      appliedOffset: contentOffset,
    } = applyLimit(contentLines, input.headLimit, input.offset)
    return {
      mode: outputMode,
      numFiles: limitedFilenames.length,
      filenames: limitedFilenames,
      numLines: limitedContent.length,
      content: limitedContent.join('\n'),
      appliedLimit: contentLimit,
      appliedOffset: contentOffset,
    }
  }

  return {
    mode: outputMode,
    numFiles: limitedFilenames.length,
    filenames: limitedFilenames,
    content: undefined,
    numLines: undefined,
    numMatches: outputMode === 'count' ? totalMatches : undefined,
    appliedLimit,
    appliedOffset,
  }
}

function applyLimit<T>(
  items: T[],
  limit?: number,
  offset?: number,
): { result: T[]; appliedLimit?: number; appliedOffset?: number } {
  const offsetValue = offset ?? 0
  const skipped = items.slice(offsetValue)
  const explicitLimit = limit ?? 250
  if (explicitLimit === 0) {
    return {
      result: skipped,
      appliedLimit: undefined,
      appliedOffset: offsetValue > 0 ? offsetValue : undefined,
    }
  }

  const truncated = skipped.length > explicitLimit
  const result = skipped.slice(0, explicitLimit)
  return {
    result,
    appliedLimit: truncated ? explicitLimit : undefined,
    appliedOffset: offsetValue > 0 ? offsetValue : undefined,
  }
}

export async function readFileInWorkspace(
  filePath: string,
  workspaceRoot: WorkspaceRoots,
  offset?: number,
  limit?: number,
  readHashes?: Map<string, string>,
): Promise<ReadFileOutput> {
  const absolutePath = resolveWorkspacePath(filePath, workspaceRoot)
  validateWorkspaceBoundary(absolutePath, workspaceRoot)
  validateFilesystemBoundary(absolutePath, workspaceRoot)
  const result = await readFile(absolutePath, offset, limit)
  readHashes?.set(result.file.filePath, result.sha256)
  return result
}

export async function globSearchInWorkspace(
  pattern: string,
  workspaceRoot: WorkspaceRoots,
  basePath?: string,
): Promise<GlobSearchOutput> {
  const root = workspaceRootList(workspaceRoot)[0]!
  const base = basePath ? resolveWorkspacePath(basePath, workspaceRoot) : root
  validateWorkspaceBoundary(base, workspaceRoot)
  validateFilesystemBoundary(base, workspaceRoot)
  validateGlobPatternBoundary(pattern, base, workspaceRoot)
  return globSearch(pattern, base)
}

export async function grepSearchInWorkspace(
  input: GrepSearchInput,
  workspaceRoot: WorkspaceRoots,
): Promise<GrepSearchOutput> {
  const root = workspaceRootList(workspaceRoot)[0]!
  const basePath = input.path ? resolveWorkspacePath(input.path, workspaceRoot) : root
  validateWorkspaceBoundary(basePath, workspaceRoot)
  validateFilesystemBoundary(basePath, workspaceRoot)
  return grepSearch({ ...input, path: basePath })
}

export async function writeFileInWorkspace(
  filePath: string,
  content: string,
  workspaceRoot: string,
  readHashes?: Map<string, string>,
): Promise<WriteFileOutput> {
  const absolutePath = resolveWorkspacePath(filePath, workspaceRoot, true)
  validateWorkspaceBoundary(absolutePath, workspaceRoot)
  validateFilesystemBoundary(absolutePath, workspaceRoot, true)
  const result = await writeFile(absolutePath, content)
  // A write establishes known content, so later edits aren't spuriously stale.
  readHashes?.set(result.filePath, contentHash(content))
  return result
}

export async function editFileInWorkspace(
  filePath: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  workspaceRoot: string,
  readHashes?: Map<string, string>,
): Promise<EditFileOutput> {
  const absolutePath = resolveWorkspacePath(filePath, workspaceRoot)
  validateWorkspaceBoundary(absolutePath, workspaceRoot)
  validateFilesystemBoundary(absolutePath, workspaceRoot)
  const result = await editFile(absolutePath, oldString, newString, replaceAll, readHashes?.get(absolutePath))
  readHashes?.set(result.filePath, contentHash(result.updatedFile))
  return result
}

export async function isSymlinkEscape(filePath: string, workspaceRoot: string): Promise<boolean> {
  try {
    const stat = lstatSync(filePath)
    if (!stat.isSymbolicLink()) return false

    const resolved = realpathSync(filePath)
    const canonicalRoot = realpathOrResolve(workspaceRoot)
    try {
      validateWorkspaceBoundary(resolved, canonicalRoot)
      return false
    } catch {
      return true
    }
  } catch {
    return false
  }
}

export { expandBraces, MAX_READ_SIZE, MAX_WRITE_SIZE }
