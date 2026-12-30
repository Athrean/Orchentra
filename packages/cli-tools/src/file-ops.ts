import { join, resolve, dirname, basename, extname, relative } from 'node:path'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  type Stats,
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dlopen, ptr, suffix } from 'bun:ffi'
import {
  HUNK_HEADER,
  NO_NEWLINE_MARKER,
  followLinks,
  parseUnifiedSections,
  resolveWriteTarget,
  v4aPatchHeader,
  v4aPatchLines,
  type PatchHunk,
} from '@orchentra/cli-core'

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

interface FileEditResult {
  filePath: string
  originalFile: string
  updatedFile: string
  structuredPatch: StructuredPatchHunk[]
}

export interface EditFileOutput extends FileEditResult {
  oldString: string
  newString: string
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

type FileIdentity = Pick<Stats, 'dev' | 'ino'>

/** An unused name next to `path`, short even if the file's own name is as long as the filesystem allows. */
function tempPathBeside(path: string): string {
  return join(dirname(path), `.orchentra-tmp-${randomUUID()}`)
}

type CString = ReturnType<typeof ptr>

/** The calls that act on a name inside an open folder, which `node:fs` lacks. They return -1 on failure. */
interface FolderCalls {
  openat(dirfd: number, name: CString, flags: number, mode: number): number
  unlinkat(dirfd: number, name: CString, flags: number): number
  renameat(fromDirfd: number, from: CString, toDirfd: number, to: CString): number
}

/** Null if libc cannot be loaded. */
function loadLibc(): FolderCalls | null {
  const names = process.platform === 'darwin' ? [`libSystem.B.${suffix}`] : [`libc.${suffix}.6`, `libc.${suffix}`]
  for (const name of names) {
    try {
      return dlopen(name, {
        openat: { args: ['i32', 'ptr', 'i32', 'i32'], returns: 'i32' },
        unlinkat: { args: ['i32', 'ptr', 'i32'], returns: 'i32' },
        renameat: { args: ['i32', 'ptr', 'i32', 'ptr'], returns: 'i32' },
      } as const).symbols
    } catch {
      // Try the next name.
    }
  }
  return null
}

/** Loaded on first use. */
let libc: FolderCalls | null = null

function requireLibc(): FolderCalls {
  libc ??= loadLibc()
  if (!libc) throw new Error('directory-relative rename is unavailable')
  return libc
}

/** The last part of `path` as a C string, for a call that takes a name inside an open folder. */
function entryName(path: string): Buffer {
  const name = basename(path)
  if (name === '' || name === '.' || name === '..' || name.includes('/')) throw new Error(`not a file name: ${path}`)
  return Buffer.from(`${name}\0`, 'utf8')
}

/** Descriptor of the folder at `path`, or undefined if it cannot be opened or is not the one identified by `folder`. */
function openFolder(path: string, folder: FileIdentity): number | undefined {
  let dirfd: number
  try {
    dirfd = openSync(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0))
  } catch {
    return undefined
  }
  const now = fstatSync(dirfd)
  if (now.isDirectory() && now.dev === folder.dev && now.ino === folder.ino) return dirfd
  closeSync(dirfd)
  return undefined
}

/**
 * Remove a temp file after a failed write, but only from the folder it was written to, identified
 * by `parent`: the path may lead elsewhere by now. If that folder was renamed in the meantime, it
 * is looked for under its new name, but only next to the old one. The file is removed through the
 * descriptor that was checked, so replacing the folder after the check cannot redirect it.
 */
function removeTemp(tmp: string, parent: FileIdentity | undefined): void {
  if (!parent) return
  try {
    const name = entryName(tmp)
    const folder = dirname(tmp)
    let dirfd = openFolder(folder, parent)
    if (dirfd === undefined) {
      const grandparent = dirname(folder)
      for (const entry of readdirSync(grandparent, { withFileTypes: true })) {
        if (entry.isDirectory()) dirfd = openFolder(join(grandparent, entry.name), parent)
        if (dirfd !== undefined) break
      }
    }
    if (dirfd === undefined) return
    try {
      libc ??= loadLibc()
      libc?.unlinkat(dirfd, ptr(name), 0)
    } finally {
      closeSync(dirfd)
    }
  } catch {
    // Best effort: the error that failed the write matters more than a leftover temp file.
  }
}

/**
 * Descriptor of `tmp`, looked up in its folder, whose descriptor is `dirfd`. Non-blocking,
 * because opening a FIFO that took its place would otherwise wait for a writer.
 */
function openTemp(dirfd: number, tmp: string): number {
  const name = entryName(tmp)
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const fd = requireLibc().openat(dirfd, ptr(name), flags, 0)
  if (fd < 0) throw new Error(`could not open ${tmp}`)
  return fd
}

/** Rename `tmp` to `target` in their common folder, whose descriptor is `dirfd`. */
function replaceWithTemp(dirfd: number, tmp: string, target: string): void {
  const from = entryName(tmp)
  const to = entryName(target)
  if (requireLibc().renameat(dirfd, ptr(from), dirfd, ptr(to)) !== 0) {
    throw new Error(`could not rename ${tmp} to ${target}`)
  }
}

/**
 * Write via a temp file in the same directory + rename, so a crash mid-write
 * never leaves a half-written target. rename(2) is atomic within a filesystem;
 * same-directory keeps the temp on the same mount.
 *
 * Symlinks are written through and an existing file keeps its mode; `newMode`
 * applies only to a new one. A dangling link is replaced instead.
 * `beforeReplace` can throw to leave the target alone.
 * Returns the identity of the written file, taken before the rename makes it visible
 * under a name that someone else may replace.
 */
async function atomicWrite(
  absolutePath: string,
  content: string | Uint8Array,
  newMode?: number,
  beforeReplace?: () => void,
): Promise<FileIdentity> {
  // Resolves the folder even if the file is new, so that `parent` is never a symlink.
  const target = canonicalizeAllowMissing(absolutePath)
  const existing = statSync(target, { throwIfNoEntry: false })
  if (existing?.isDirectory()) throw new Error(`${target} is a directory`)
  const mode = existing ? existing.mode & 0o7777 : newMode
  const tmp = tempPathBeside(target)
  const folder = dirname(target)
  // Made here rather than by the write, so that its identity is known before anything is in it.
  if (!existing) mkdirSync(folder, { recursive: true })
  const parent = lstatSync(folder)
  const openParent = (): number => {
    const opened = openFolder(folder, parent)
    if (opened === undefined) throw new Error(`${folder} could not be verified while ${target} was being written`)
    return opened
  }
  // Tried before the temp file exists: where this fails, it could be neither renamed nor removed.
  requireLibc()
  closeSync(openParent())
  let dirfd: number | undefined
  try {
    // Create with the mode so a private file is never briefly readable, then chmod because
    // creation is subject to the umask. The owner can read it until then, so it can be opened.
    await Bun.write(tmp, content, { mode: mode === undefined ? undefined : mode | 0o400 })
    // Before anything looks at the temp file: if its folder was swapped during the
    // write, that is the error to report, not that the temp file is missing.
    beforeReplace?.()
    // From here on, files are only looked up inside this descriptor, never by path.
    dirfd = openParent()
    // Checked and changed through one descriptor, so that both concern the same file.
    const fd = openTemp(dirfd, tmp)
    let stat: Stats
    try {
      stat = fstatSync(fd)
      if (!stat.isFile()) throw new Error(`${tmp} is no longer a regular file`)
      if (mode !== undefined) fchmodSync(fd, mode)
    } finally {
      closeSync(fd)
    }
    replaceWithTemp(dirfd, tmp, target)
    return { dev: stat.dev, ino: stat.ino }
  } catch (err) {
    removeTemp(tmp, parent)
    throw err
  } finally {
    if (dirfd !== undefined) closeSync(dirfd)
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

function canonicalizeAllowMissing(path: string): string {
  return resolveWriteTarget(resolve(path))
}

/** `allowMissing` is for writes, which replace a dangling symlink instead of following it as a read does. */
function validateFilesystemBoundary(resolved: string, workspaceRoot: WorkspaceRoots, allowMissing = false): void {
  const canonicalRoots = workspaceRootList(workspaceRoot).map((root) => canonicalizeAllowMissing(root))
  const target = allowMissing ? canonicalizeAllowMissing(resolved) : followLinks(resolve(resolved))
  validateWorkspaceBoundary(target, canonicalRoots)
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

interface TextEdit {
  old_string?: string
  new_string?: string
  replace_all?: boolean
}

function applyTextEdit(
  original: string,
  path: string,
  edit: TextEdit | null | undefined,
  batch?: { index: number; initialEol: string | undefined },
): string {
  const normalizedFile = original.replace(/\r\n/g, '\n')
  const oldString = edit?.old_string
  const newString = edit?.new_string
  const oldText = typeof oldString === 'string' ? oldString.replace(/\r\n/g, '\n') : ''
  const error = (message: string, showWindow = batch !== undefined): Error => {
    const context = showWindow ? `; closest match at ${closestEditWindow(normalizedFile, oldText)}` : ''
    if (!batch) return new Error(`${message}${context}`)
    const explanation = batch.index > 0 ? '. The line numbers and context reflect preceding in-memory edits' : ''
    return new Error(
      `edits[${batch.index}]: ${message}; no edits were written${explanation}. Fix the error and resend the full batch${context}`,
    )
  }

  if (typeof oldString !== 'string' || (batch && oldText.length === 0)) {
    throw error('old_string must be a non-empty string')
  }
  if (typeof newString !== 'string') throw error('new_string must be a string')
  const replaceAll = edit?.replace_all
  if (replaceAll !== undefined && typeof replaceAll !== 'boolean') throw error('replace_all must be a boolean')
  if (batch && edit) {
    const unknownField = Object.keys(edit).find(
      (key) => key !== 'old_string' && key !== 'new_string' && key !== 'replace_all',
    )
    if (unknownField !== undefined) throw error(`unknown field '${unknownField}'`)
  }
  const newText = newString.replace(/\r\n/g, '\n')
  if (batch && oldText === newText) throw error('old_string and new_string must differ')

  const parts = normalizedFile.split(oldText)
  const occurrences = parts.length - 1
  if (occurrences < 1) throw error('old_string not found in file', true)
  if (occurrences > 1 && !replaceAll) {
    throw error(
      `old_string matches ${occurrences} times in ${path}; add surrounding context to make it unique, or pass replace_all: true`,
    )
  }

  const eol = /\r?\n/.exec(original)?.[0] ?? batch?.initialEol
  const replacement = eol ? newText.replace(/\n/g, eol) : newString
  return !oldText && !replaceAll
    ? replacement + original
    : originalEditParts(original, parts, oldText.length).join(replacement)
}

async function writeTextEdit(
  path: string,
  expectedHash: string | undefined,
  apply: (original: string) => string,
): Promise<FileEditResult> {
  const originalFile = await Bun.file(path).text()
  if (expectedHash !== undefined && contentHash(originalFile) !== expectedHash) {
    throw new Error(`stale read: ${path} changed since it was last read — re-read the file and retry the edit`)
  }

  const updatedFile = apply(originalFile)
  const structuredPatch = makePatch(originalFile, updatedFile)
  await atomicWrite(path, updatedFile)
  return { filePath: path, originalFile, updatedFile, structuredPatch }
}

export async function editFile(
  filePath: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  expectedHash?: string,
): Promise<EditFileOutput> {
  if (oldString.replace(/\r\n/g, '\n') === newString.replace(/\r\n/g, '\n')) {
    throw new Error('old_string and new_string must differ')
  }
  const absolutePath = normalizePath(filePath)
  const result = await writeTextEdit(absolutePath, expectedHash, (original) =>
    applyTextEdit(original, absolutePath, { old_string: oldString, new_string: newString, replace_all: replaceAll }),
  )
  return {
    ...result,
    oldString,
    newString,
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

interface PatchResult {
  updated: string
  hunksApplied: number
}

/**
 * Parse and apply a unified diff to `original`. File headers (---/+++) are
 * ignored, but a patch that spans two files is rejected; hunks locate by exact line match at the declared
 * position first, then by unique whole-file search (line-drift tolerant,
 * never fuzzy on content). Ambiguous or missing hunks throw — a wrong guess
 * writes a wrong file. A CRLF file accepts an LF patch and stays CRLF.
 * A "\ No newline at end of file" marker is binding for both versions; without
 * one, the file keeps the ending it has.
 */
export function applyUnifiedPatch(original: string, patch: string): PatchResult {
  const sections = parseUnifiedSections(usesCrlf(original) ? toLf(patch) : patch).filter((s) => s.hunks.length > 0)
  if (sections.length > 1) throw new Error(MULTI_FILE_PATCH)
  return applyHunks(original, sections[0]?.hunks ?? [])
}

const toLf = (text: string): string => text.replace(/\r\n/g, '\n')

/** Whether every line break is CRLF. A mixed file is edited as it is, so untouched lines keep theirs. */
function usesCrlf(text: string): boolean {
  return text.includes('\r\n') && !/(?<!\r)\n/.test(text)
}

function applyHunks(original: string, parsed: PatchHunk[]): PatchResult {
  const hunks = parsed.filter((h) => h.oldLines.length > 0 || h.newLines.length > 0)
  if (hunks.length === 0) throw new Error('patch contains no hunks (expected @@ -a,b +c,d @@ sections)')

  const crlf = usesCrlf(original)
  let lines = (crlf ? toLf(original) : original).split('\n')
  let drift = 0
  for (let i = 0; i < hunks.length; i++) {
    const hunk = hunks[i]
    const at = locateHunk(lines, hunk, hunk.oldStart - 1 + drift, i + 1)
    const oldLines = splitSide(hunk, hunk.oldLines, hunk.oldNoFinalNewline)
    const newLines = splitSide(hunk, hunk.newLines, hunk.newNoFinalNewline)
    lines = [...lines.slice(0, at), ...newLines, ...lines.slice(at + oldLines.length)]
    drift += newLines.length - oldLines.length + (at - (hunk.oldStart - 1 + drift))
  }
  return { updated: lines.join(crlf ? '\r\n' : '\n'), hunksApplied: hunks.length }
}

/** Whether the hunk states how the file ends, and so must reach its end. */
const atFileEnd = (hunk: PatchHunk): boolean => hunk.oldNoFinalNewline || hunk.newNoFinalNewline

/** One side of a hunk as the file split at its newlines has it: a stated final newline leaves a last ''. */
function splitSide(hunk: PatchHunk, side: string[], noFinalNewline: boolean): string[] {
  return atFileEnd(hunk) && !noFinalNewline ? [...side, ''] : side
}

const MULTI_FILE_PATCH =
  'patch touches more than one file — omit path to patch them together, or send only the hunks for path'

/** Names a hunk in an error by its position and the first line it looks for. */
function hunkLabel(ordinal: number, oldLines: string[]): string {
  const preview = oldLines.find((line) => line.trim() !== '')
  return `hunk #${ordinal}${preview === undefined ? '' : ` (${JSON.stringify(preview.slice(0, 80))})`}`
}

/** Number of lines in a file split at its newlines: the '' after a final newline is not one. */
function lineCount(lines: string[]): number {
  return lines.length - (lines[lines.length - 1] === '' ? 1 : 0)
}

function locateHunk(lines: string[], hunk: PatchHunk, expectedAt: number, ordinal: number): number {
  const label = hunkLabel(ordinal, hunk.oldLines)
  if (hunk.oldLines.length === 0) {
    // Pure insertion with no context: only unambiguous into an empty file.
    if (lines.length === 1 && lines[0] === '') return 0
    throw new Error(`${label} has no context or deletion lines — add context so it anchors uniquely`)
  }
  const wanted = splitSide(hunk, hunk.oldLines, hunk.oldNoFinalNewline)
  // Only a hunk that states the final newline may match the '' that stands for it.
  const limit = atFileEnd(hunk) ? lines.length : lineCount(lines)
  const matchesAt = (at: number): boolean => {
    const end = at + wanted.length
    if (at < 0 || end > limit || (atFileEnd(hunk) && end < limit)) return false
    return wanted.every((l, i) => lines[at + i] === l)
  }

  if (matchesAt(expectedAt)) return expectedAt
  const candidates: number[] = []
  for (let at = 0; at + wanted.length <= limit; at++) {
    if (matchesAt(at)) candidates.push(at)
  }
  if (candidates.length === 1) return candidates[0]
  if (candidates.length === 0) {
    const where = atFileEnd(hunk) ? ' at the end of the file with the final newline it states' : ''
    throw new Error(
      `${label} does not apply: its context/deletion lines were not found${where} — re-read the file and regenerate the patch`,
    )
  }
  throw new Error(`${label} matches ${candidates.length} locations — add surrounding context to disambiguate`)
}

// ── Multi-file patches: `*** Begin Patch` blocks and multi-file unified diffs ──

type PatchEdit =
  | { kind: 'add'; path: string; content: string }
  | { kind: 'update' | 'delete'; path: string; moveTo?: string; apply: (original: string) => PatchResult }

/** One `@@` section of a `*** Update File:` block. */
interface PatchChunk {
  headers: string[]
  /** Lines with their ' ', '-' or '+' prefix. */
  lines: string[]
  atEndOfFile: boolean
}

/** Parse the lines inside a `*** Begin Patch` block. */
function parseV4aPatch(lines: string[]): PatchEdit[] {
  const sections: { kind: 'Update' | 'Add' | 'Delete'; path: string; moveTo?: string; body: string[] }[] = []
  for (const line of lines) {
    const section = sections[sections.length - 1]
    const header = v4aPatchHeader(line)
    if (header?.path === '') throw new Error(`patch header has no path: ${JSON.stringify(line)}`)
    if (header?.kind === 'Move') {
      if (section?.kind !== 'Update' || section.moveTo !== undefined || section.body.length > 0) {
        throw new Error('*** Move to: must directly follow its *** Update File: line')
      }
      section.moveTo = header.path
    } else if (header) sections.push({ kind: header.kind, path: header.path, body: [] })
    else if (section) section.body.push(line)
    else if (line.trim() !== '') throw new Error(`expected a *** file header, got ${JSON.stringify(line)}`)
  }
  if (sections.length === 0) throw new Error('patch contains no *** Update/Add/Delete File sections')

  return sections.map(({ kind, path, moveTo, body }): PatchEdit => {
    // Empty lines before the next header separate files; they are not content.
    while (body[body.length - 1] === '') body.pop()
    if (kind === 'Update') {
      const chunks = parseChunks(path, body)
      if (chunks.length === 0 && moveTo === undefined) throw new Error(`${path}: *** Update File has no hunks`)
      return { kind: 'update', path, moveTo, apply: (original) => applyChunks(original, chunks) }
    }
    const stray = kind === 'Add' ? body.find((line) => !line.startsWith('+')) : body[0]
    if (stray !== undefined) throw new Error(`${path}: invalid line in *** ${kind} File: ${JSON.stringify(stray)}`)
    if (kind === 'Delete') return { kind: 'delete', path, apply: () => ({ updated: '', hunksApplied: 0 }) }
    return { kind: 'add', path, content: body.map((line) => `${line.slice(1)}\n`).join('') }
  })
}

function parseChunks(path: string, body: string[]): PatchChunk[] {
  const chunks: PatchChunk[] = []
  const startChunk = (): PatchChunk => {
    const chunk: PatchChunk = { headers: [], lines: [], atEndOfFile: false }
    chunks.push(chunk)
    return chunk
  }
  for (const line of body) {
    let chunk: PatchChunk | undefined = chunks[chunks.length - 1]
    if (line.startsWith('@@')) {
      // Headers in a row narrow the same chunk: `@@ class A`, then `@@ def run`.
      if (!chunk || chunk.lines.length > 0) chunk = startChunk()
      const header = HUNK_HEADER.test(line) ? '' : line.slice(2).trim()
      if (header) chunk.headers.push(header)
      continue
    }
    if (chunk?.atEndOfFile && line.trim() === '') continue
    if (chunk?.lines.length && !chunk.atEndOfFile && line.trimEnd() === '*** End of File') {
      chunk.atEndOfFile = true
      continue
    }
    if (NO_NEWLINE_MARKER.test(line)) continue
    if (chunk?.atEndOfFile || !/^([ +-]|$)/.test(line)) {
      throw new Error(`${path}: invalid patch line (expected ' ', '-', '+', or '@@'): ${JSON.stringify(line)}`)
    }
    // Some models drop the leading space on blank context lines.
    ;(chunk ?? startChunk()).lines.push(line || ' ')
  }
  return chunks
}

/**
 * Apply line-number-free chunks. All of them are located in the original text, so
 * one chunk's additions cannot make another ambiguous, and context may overlap.
 */
function applyChunks(original: string, chunks: PatchChunk[]): PatchResult {
  const crlf = usesCrlf(original)
  const lines = (crlf ? toLf(original) : original).split('\n')
  const removed = new Set<number>()
  const inserted = new Map<number, string[]>()
  chunks.forEach((chunk, index) => {
    let at = locateChunk(lines, chunk, index + 1)
    for (const line of chunk.lines) {
      const text = line.slice(1)
      if (line.startsWith('+')) {
        inserted.set(at, [...(inserted.get(at) ?? []), text])
        continue
      }
      if (line.startsWith('-')) {
        if (removed.has(at)) throw new Error(`hunk #${index + 1} removes a line another hunk already removed`)
        removed.add(at)
      }
      at++
    }
  })
  const updated = lines.flatMap((line, i) => [...(inserted.get(i) ?? []), ...(removed.has(i) ? [] : [line])])
  updated.push(...(inserted.get(lines.length) ?? []))
  return { updated: updated.join(crlf ? '\r\n' : '\n'), hunksApplied: chunks.length }
}

function locateChunk(lines: string[], chunk: PatchChunk, ordinal: number): number {
  const oldLines = chunk.lines.filter((line) => !line.startsWith('+')).map((line) => line.slice(1))
  const label = hunkLabel(ordinal, oldLines)
  const end = lineCount(lines)

  // Every block the headers can mean; the hunk must then fit in exactly one place.
  let blocks = [{ from: 0, to: end }]
  chunk.headers.forEach((text, depth) => {
    blocks = blocks.flatMap(({ from, to }) => {
      const inner: typeof blocks = []
      // A block starts at its header line, which must not match the next header again.
      for (let i = depth === 0 ? from : from + 1; i < to; i++) {
        if (lines[i]!.trim() === text) inner.push({ from: i, to: Math.min(to, blockEnd(lines, i)) })
      }
      return inner
    })
    if (blocks.length === 0) {
      throw new Error(`${label} does not apply: its context header ${JSON.stringify(`@@ ${text}`)} was not found`)
    }
  })

  if (oldLines.length === 0 && !chunk.atEndOfFile && chunk.headers.length === 0 && end > 0) {
    throw new Error(`${label} has no context or deletion lines — add context so it anchors uniquely`)
  }
  for (const clean of [(line: string): string => line, (line: string): string => line.trimEnd()]) {
    const wanted = oldLines.map(clean)
    // A set, because blocks can be nested in each other.
    const matches = new Set<number>()
    for (const { from, to } of blocks) {
      if (wanted.length === 0) {
        // Only added lines: they go to the end of the file if the block reaches it, or below the header.
        if (!chunk.atEndOfFile) matches.add(end === 0 ? 0 : from + 1)
        else if (to === end) matches.add(end)
        continue
      }
      // All of the hunk must be inside the block, not just its first line.
      for (let at = from; at + wanted.length <= to; at++) {
        if (chunk.atEndOfFile && at + wanted.length < end) continue
        if (wanted.every((line, i) => clean(lines[at + i]!) === line)) matches.add(at)
      }
    }
    if (matches.size === 1) return Array.from(matches)[0]!
    if (matches.size > 1) {
      throw new Error(`${label} matches ${matches.size} locations — add surrounding context to disambiguate`)
    }
  }
  throw new Error(
    `${label} does not apply: its context/deletion lines were not found — re-read the file and regenerate the patch`,
  )
}

/**
 * End (exclusive) of the block a header line opens: the lines indented below it plus a
 * closing delimiter at its own indentation. It is only the header if nothing is below it.
 */
function blockEnd(lines: string[], header: number): number {
  const indent = (line: string): number => line.search(/\S/)
  const base = indent(lines[header]!)
  for (let i = header + 1; i < lines.length; i++) {
    const line = lines[i]!
    if (line.trim() === '' || indent(line) > base) continue
    const sameLevel = indent(line) === base
    // `{`, `): void {`, `} else {` and `):` continue the block instead of closing it.
    if (sameLevel && /^\s*(?:[)\]}].*)?[{:([]\s*$/.test(line)) continue
    const closes = sameLevel && /^\s*(?:[)\]}]|<\/|(?:end|fi|done|esac);?\s*$)/.test(line)
    return closes ? i + 1 : i
  }
  return lines.length
}

function parseMultiFileDiff(patch: string): PatchEdit[] {
  return parseUnifiedSections(patch).map(({ oldPath, newPath, hunks }): PatchEdit => {
    if (!oldPath || !newPath) {
      throw new Error(
        'patch names no target file — pass path, or start each file with ---/+++ headers or use a *** Begin Patch block',
      )
    }
    if (oldPath === '/dev/null') {
      return { kind: 'add', path: newPath, content: inFile(newPath, () => applyHunks('', hunks)).updated }
    }
    const apply = (original: string): PatchResult => applyHunks(original, hunks)
    if (newPath === '/dev/null') return { kind: 'delete', path: oldPath, apply }
    if (oldPath !== newPath) {
      throw new Error(`${oldPath} -> ${newPath}: a unified diff cannot rename; use *** Update File with *** Move to`)
    }
    return { kind: 'update', path: newPath, apply }
  })
}

/** Run `step`, naming the file in any error it throws. */
function inFile<T>(path: string, step: () => T): T {
  try {
    return step()
  } catch (error) {
    throw new Error(`${path}: ${(error as Error).message}`)
  }
}

export interface PatchedFile extends ApplyPatchOutput {
  action: 'created' | 'modified' | 'deleted'
  /** Path the file had before `*** Move to:`; it no longer exists. */
  movedFrom?: string
}

/** A file as it was read once: what its patch is computed from, and what a failed commit restores. */
interface FileSnapshot {
  path: string
  key: string
  stat: Stats
  bytes: Uint8Array
}

interface StagedFile extends PatchedFile {
  /** `fileKey` of `filePath` when it was checked against the workspace boundary. */
  key: string
  /** The file being changed, moved or deleted; a new file has none. */
  source?: FileSnapshot
}

/** Throw unless `path` is free and its nearest existing ancestor is a directory. */
function assertNewFile(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Error(`${path} already exists`)
  let parent = dirname(path)
  while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent)
  if (!statSync(parent, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${parent} is not a directory`)
}

/** One key for every name of a file: symlinks, and letter case where the filesystem ignores it. */
function fileKey(path: string): string {
  return canonicalizeAllowMissing(path)
}

/** Keys of `hashes` that name the file at `path`, whichever symlinks it was read or written through. */
function hashKeys(hashes: Map<string, string> | undefined, path: string): string[] {
  if (!hashes) return []
  const target = fileKey(path)
  return Array.from(hashes.keys()).filter((key) => {
    try {
      return key === path || fileKey(key) === target
    } catch {
      // A file read earlier can no longer be resolved; that must not fail work on this one.
      return false
    }
  })
}

/** Hash recorded for a file, or undefined if none. If its names disagree, one of them is stale, so nothing matches. */
function recordedHash(hashes: Map<string, string> | undefined, path: string): string | undefined {
  const recorded = hashKeys(hashes, path).map((key) => hashes!.get(key)!)
  return recorded.every((hash) => hash === recorded[0]) ? recorded[0] : recorded.join()
}

/**
 * Record the content of `path`, under every name the file is already known by and its real
 * one, which still finds the record when the symlink it was read through is gone.
 */
function recordHash(hashes: Map<string, string> | undefined, path: string, hash: string): void {
  if (!hashes) return
  for (const key of [path, fileKey(path), ...hashKeys(hashes, path)]) hashes.set(key, hash)
}

/** Throw if the file, or a symlink on the way to it, changed after the snapshot was taken. */
function assertUnchanged({ path, key, stat, bytes }: FileSnapshot): void {
  const now = fileKey(path) === key ? lstatSync(key, { throwIfNoEntry: false }) : undefined
  const same = now && now.dev === stat.dev && now.ino === stat.ino && now.mtimeMs === stat.mtimeMs
  if (!same || !readFileSync(key).equals(bytes)) {
    throw new Error(`${path} changed while the patch was being applied — re-read the file and retry the patch`)
  }
}

/** Throw unless `path` is still the very file the patch wrote, so that undoing it discards nobody else's change. */
function assertStillWritten(path: string, key: string, written: FileIdentity & { bytes: Uint8Array }): void {
  const now = fileKey(path) === key ? lstatSync(key, { throwIfNoEntry: false }) : undefined
  const same = now?.isFile() && now.dev === written.dev && now.ino === written.ino
  if (!same || !readFileSync(key).equals(written.bytes)) {
    throw new Error(`${path} changed after the patch wrote it, so it was left as it is`)
  }
}

/** Throw unless a staged file can still be written where it was checked to go. */
function assertStillValid({ filePath, key, action, source }: StagedFile): void {
  if (source) assertUnchanged(source)
  if (action !== 'created') return
  assertNewFile(filePath)
  if (fileKey(filePath) !== key) throw new Error(`${filePath} leads to another place than when it was checked`)
}

/**
 * Apply a patch to one or more workspace files, all or nothing: every path and
 * hunk is checked and every result computed in memory before the first write.
 * With `path`, `patch` is a unified diff for that file and its headers are ignored.
 */
export async function applyWorkspacePatch(
  input: { path?: string; patch: string },
  workspaceRoot: string,
  readHashes?: Map<string, string>,
): Promise<PatchedFile[]> {
  const path = input.path?.trim() ? input.path : undefined
  const resolvePath = (name: string): string => {
    const absolutePath = resolveWorkspacePath(name, workspaceRoot)
    validateWorkspaceBoundary(absolutePath, workspaceRoot)
    validateFilesystemBoundary(absolutePath, workspaceRoot, true)
    return absolutePath
  }

  const block = v4aPatchLines(input.patch)
  let edits: PatchEdit[]
  if (block) {
    edits = parseV4aPatch(block)
    const target = path && resolvePath(path)
    if (target && edits.some((e) => resolvePath(e.path) !== target || ('moveTo' in e && e.moveTo !== undefined))) {
      throw new Error('path conflicts with the file headers in patch — omit path')
    }
  } else if (path) {
    edits = [{ kind: 'update', path, apply: (original) => applyUnifiedPatch(original, input.patch) }]
  } else {
    edits = parseMultiFileDiff(toLf(input.patch))
  }

  const files: StagedFile[] = []
  const touched = new Set<string>()
  const updates = new Map<string, StagedFile>()
  const claim = (absolutePath: string): void => {
    const key = fileKey(absolutePath)
    if (touched.has(key)) throw new Error(`conflicting operations on ${absolutePath} in one patch`)
    touched.add(key)
  }

  for (const edit of edits) {
    const filePath = resolvePath(edit.path)
    if (edit.kind === 'add') {
      claim(filePath)
      inFile(edit.path, () => assertNewFile(filePath))
      if (edit.content.length > MAX_WRITE_SIZE) throw new Error(`${edit.path}: content is too large`)
      const created = { originalFile: '', updatedFile: edit.content, structuredPatch: [], hunksApplied: 1 }
      files.push({ filePath, key: fileKey(filePath), action: 'created', ...created })
      continue
    }

    const destination = edit.moveTo === undefined ? filePath : resolvePath(edit.moveTo)
    const moved = destination !== filePath
    const inPlace = edit.kind === 'update' && !moved
    const earlier = inPlace ? updates.get(fileKey(filePath)) : undefined
    if (!earlier) claim(filePath)

    // Writing goes through a symlink, but deleting or moving would act on the link itself.
    const stat = inPlace
      ? statSync(filePath, { throwIfNoEntry: false })
      : lstatSync(filePath, { throwIfNoEntry: false })
    if (!stat) throw new Error(`file not found: ${filePath}`)
    if (!stat.isFile()) throw new Error(`not a regular file: ${filePath}`)
    // Read once, so the text that is patched and the bytes that a rollback restores are the same version.
    const source = earlier?.source ?? { path: filePath, key: fileKey(filePath), stat, bytes: readFileSync(filePath) }
    const originalFile = earlier?.originalFile ?? new TextDecoder().decode(source.bytes)
    const expectedHash = recordedHash(readHashes, filePath)
    if (expectedHash !== undefined && contentHash(originalFile) !== expectedHash) {
      throw new Error(`stale read: ${filePath} changed since it was last read — re-read the file and retry the patch`)
    }

    const before = earlier?.updatedFile ?? originalFile
    const { updated, hunksApplied } = inFile(edit.path, () => edit.apply(before))
    if (edit.kind === 'delete' && updated !== '') {
      throw new Error(`${edit.path}: the deletion does not cover the whole file — re-read the file`)
    }
    if (inPlace && updated === before) {
      throw new Error(`${edit.path}: patch is a no-op: the file already matches the patched content`)
    }
    if (earlier) {
      earlier.updatedFile = updated
      earlier.hunksApplied += hunksApplied
      continue
    }
    if (moved) {
      claim(destination)
      inFile(edit.moveTo!, () => assertNewFile(destination))
    }
    const staged: StagedFile = {
      filePath: destination,
      key: fileKey(destination),
      source,
      action: edit.kind === 'delete' ? 'deleted' : moved ? 'created' : 'modified',
      movedFrom: moved ? filePath : undefined,
      originalFile,
      updatedFile: updated,
      structuredPatch: [],
      hunksApplied,
    }
    files.push(staged)
    if (inPlace) updates.set(fileKey(filePath), staged)
  }

  // Looked up while the old paths still exist and their symlinks can be followed.
  const removedKeys = files.flatMap(({ action, movedFrom, filePath }) =>
    action === 'deleted' || movedFrom ? hashKeys(readHashes, movedFrom ?? filePath) : [],
  )
  await commitPatch(files)
  for (const key of removedKeys) readHashes?.delete(key)

  return files.map(({ filePath, action, movedFrom, originalFile, updatedFile, hunksApplied }) => {
    if (action !== 'deleted') recordHash(readHashes, filePath, contentHash(updatedFile))
    const structuredPatch = makePatch(originalFile, updatedFile)
    return { filePath, action, movedFrom, originalFile, updatedFile, structuredPatch, hunksApplied }
  })
}

/**
 * Write staged files, then remove old paths. If any step fails, the finished ones are undone,
 * except where someone else has changed the file since; the error then says so.
 * Removed files are only renamed until everything succeeded, so restoring them needs no space.
 */
async function commitPatch(files: StagedFile[]): Promise<void> {
  const undo: (() => void | Promise<void>)[] = []
  const backups: string[] = []
  try {
    files.forEach(assertStillValid)
    for (const file of files) {
      const { filePath, action, originalFile, updatedFile, source } = file
      if (action === 'deleted') continue
      if (action === 'created') {
        const parent = dirname(filePath)
        const firstMade = mkdirSync(parent, { recursive: true })
        if (firstMade) {
          undo.push(() => {
            for (let dir = parent; dir.length >= firstMade.length; dir = dirname(dir)) rmdirSync(dir)
          })
        }
      }
      // A plain move copies the bytes, so a file that is not text survives it.
      const content = source && updatedFile === originalFile ? source.bytes : Buffer.from(updatedFile)
      const mode = source ? source.stat.mode & 0o7777 : undefined
      const { dev, ino } = await atomicWrite(filePath, content, mode, () => assertStillValid(file))
      const key = fileKey(filePath)
      const check = (): void => assertStillWritten(filePath, key, { dev, ino, bytes: content })
      undo.push(async () => {
        if (action === 'created') {
          check()
          unlinkSync(filePath)
        } else await atomicWrite(source!.key, source!.bytes, undefined, check)
      })
    }
    for (const { action, movedFrom, source } of files) {
      if (!source || (action !== 'deleted' && movedFrom === undefined)) continue
      assertUnchanged(source)
      const backup = tempPathBeside(source.path)
      renameSync(source.path, backup)
      backups.push(backup)
      undo.push(() => {
        if (lstatSync(source.path, { throwIfNoEntry: false })) {
          throw new Error(`${source.path} was created again; its previous content is in ${backup}`)
        }
        renameSync(backup, source.path)
      })
    }
  } catch (error) {
    let message = (error as Error).message
    for (const revert of undo.reverse()) {
      try {
        await revert()
      } catch (failure) {
        message += `; could not undo an earlier step: ${(failure as Error).message}`
      }
    }
    throw new Error(message)
  }
  for (const backup of backups) {
    try {
      unlinkSync(backup)
    } catch {
      // The patch is complete; a leftover backup must not report it as failed.
    }
  }
}

/** Workspace-guarded unified-diff edit: boundary checks, stale-read hash guard, atomic write. */
export async function patchFileInWorkspace(
  filePath: string,
  patch: string,
  workspaceRoot: string,
  readHashes?: Map<string, string>,
): Promise<ApplyPatchOutput> {
  const [file] = await applyWorkspacePatch({ path: filePath, patch }, workspaceRoot, readHashes)
  return file!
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
  recordHash(readHashes, result.file.filePath, result.sha256)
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
  recordHash(readHashes, result.filePath, contentHash(content))
  return result
}

function resolveWorkspaceEditPath(filePath: string, workspaceRoot: string): string {
  const absolutePath = resolveWorkspacePath(filePath, workspaceRoot)
  validateWorkspaceBoundary(absolutePath, workspaceRoot)
  validateFilesystemBoundary(absolutePath, workspaceRoot)
  return absolutePath
}

export async function editFileInWorkspace(
  filePath: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  workspaceRoot: string,
  readHashes?: Map<string, string>,
): Promise<EditFileOutput> {
  const absolutePath = resolveWorkspaceEditPath(filePath, workspaceRoot)
  const expectedHash = recordedHash(readHashes, absolutePath)
  const result = await editFile(absolutePath, oldString, newString, replaceAll, expectedHash)
  recordHash(readHashes, result.filePath, contentHash(result.updatedFile))
  return result
}

export async function editFileBatchInWorkspace(
  filePath: string,
  edits: readonly unknown[],
  workspaceRoot: string,
  readHashes?: Map<string, string>,
): Promise<FileEditResult> {
  if (edits.length === 0) throw new Error('edits must be a non-empty array')
  const absolutePath = resolveWorkspaceEditPath(filePath, workspaceRoot)
  const result = await writeTextEdit(absolutePath, recordedHash(readHashes, absolutePath), (original) => {
    const initialEol = /\r?\n/.exec(original)?.[0]
    let updated = original
    for (let index = 0; index < edits.length; index++) {
      const edit = edits[index] as TextEdit | null | undefined
      updated = applyTextEdit(updated, absolutePath, edit, { index, initialEol })
    }
    if (updated === original) throw new Error('edits produced no changes')
    return updated
  })
  recordHash(readHashes, absolutePath, contentHash(result.updatedFile))
  return result
}

export async function isSymlinkEscape(filePath: string, workspaceRoot: string): Promise<boolean> {
  try {
    const stat = lstatSync(filePath)
    if (!stat.isSymbolicLink()) return false

    const resolved = followLinks(filePath)
    const canonicalRoot = canonicalizeAllowMissing(workspaceRoot)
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
