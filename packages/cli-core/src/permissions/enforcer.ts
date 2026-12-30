import { lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import type { ToolCall } from '../runtime/events'
import { permissionModeRank, type PermissionMode } from '../runtime/permissions'
import { detectDestructive } from './destructive'
import { isBashReadOnly } from './bash-read-only'
import type { PolicyRule, PolicyVerdict } from './policy'
import { shellLines } from './shell-input'
import { shellCommands } from './shell-substitution'
import { permissionMatcher } from './pattern'
import type { PermissionStore, StoreVerdict } from './store'

export type PromptChoice = 'allow-once' | 'allow-pattern' | 'deny' | 'cancel'

export interface PromptRequest {
  readonly toolName: string
  readonly inputJson: string
  /** Glob hint shown next to "Yes, and allow this pattern". */
  readonly suggestedPattern: string
  /** Active mode at the time of the prompt. */
  readonly currentMode: PermissionMode
  /** Mode the tool requires, when prompting because of escalation. */
  readonly requiredMode?: PermissionMode
  /** Why the user is being prompted (hook reason / matched ask rule / escalation copy). */
  readonly reason?: string
}

export type AskUser = (request: PromptRequest) => Promise<PromptChoice>

export type Decision = { kind: 'allow' } | { kind: 'deny'; reason: string }

export interface EnforcerContext {
  readonly mode: PermissionMode
  readonly askUser: AskUser
  readonly store?: PermissionStore
  /**
   * Optional declarative-policy hook. Called with the tool call; returns the
   * verdict from the policy engine. When present, consulted between the
   * destructive-pattern check and the in-memory store. Its denials also
   * outrank a hook "ask", so approving that prompt cannot permit them.
   */
  readonly policy?: (toolCall: ToolCall) => PolicyVerdict
  /**
   * Optional sink invoked when a policy rule fires (allow, deny, or ask).
   * UIs use it to surface "auto-allowed by policy: <pattern>" / "denied by
   * policy: <pattern>" / "ask required by policy: <pattern>" notices so
   * users see what is silently approving, blocking, or forcing a prompt.
   */
  readonly notifyPolicy?: (info: {
    readonly kind: 'allow' | 'deny' | 'ask'
    readonly rule: PolicyRule
  }) => Promise<void>
  /**
   * Optional sink for destructive-pattern denials. The enforcer does not
   * await it for the decision — the call is denied either way — but UIs can
   * use it to surface a red banner so the user knows what was blocked and
   * why. Awaited so callers can sequence the banner ahead of the next turn.
   */
  readonly notifyDeny?: (info: {
    readonly toolName: string
    readonly inputJson: string
    readonly reason: string
  }) => Promise<void>
  /**
   * Optional per-tool minimum mode. When the active mode rank is lower than
   * the required mode, "allow" verdicts (policy / store) are downgraded to a
   * user prompt — escalation must be confirmed every time. Tools not present
   * default to the active mode (no escalation).
   */
  readonly toolRequirements?: Readonly<Record<string, PermissionMode>>
  /**
   * Optional override emitted by a pre-tool hook (HookRunResult.permissionOverride).
   * Threaded into the decision: "deny" short-circuits with the hook's reason;
   * "ask" forces a user prompt; "allow" skips the policy.allow/store/mode-allow
   * paths but still defers to a matching policy.ask rule (so a user-defined ask
   * rule cannot be silently bypassed by a hook). Destructive patterns still win.
   */
  readonly hookOverride?: {
    readonly decision: 'allow' | 'deny' | 'ask'
    readonly reason?: string
  }
  /**
   * Workspace root for the boundary check on write/edit tools. When set, a
   * write to a path outside this root in workspace-write mode is denied
   * before the hook/policy/store/prompt chain runs. Read-only mode denies
   * all writes; danger-full-access bypasses the check. Without it, the
   * boundary is not enforced (caller has not opted into the check).
   */
  readonly workspaceRoot?: string
}

export interface Enforcer {
  enforce(toolCall: ToolCall, ctx: EnforcerContext): Promise<Decision>
}

const READ_TOOLS = new Set(['read', 'read_file', 'glob', 'glob_search', 'grep', 'grep_search'])
const WRITE_TOOLS = new Set(['write', 'write_file', 'edit', 'edit_file', 'apply_patch', 'notebook_edit'])

export function createEnforcer(): Enforcer {
  return {
    async enforce(toolCall, ctx) {
      const shell = shellLines(toolCall)
      for (const cmd of shell ?? []) {
        const destructive = detectDestructive(cmd)
        if (destructive) {
          const reason = `destructive pattern: ${destructive.name}`
          await ctx.notifyDeny?.({
            toolName: toolCall.name,
            inputJson: JSON.stringify(toolCall.input),
            reason,
          })
          return { kind: 'deny', reason }
        }
      }

      const toolName = normalizeToolName(toolCall.name)

      if (WRITE_TOOLS.has(toolName)) {
        const writeDeny = checkFileWrite(ctx, toolCall)
        if (writeDeny) return writeDeny
      }

      const hook = ctx.hookOverride
      if (hook?.decision === 'deny') {
        return { kind: 'deny', reason: hook.reason ?? `denied by pre-tool hook for ${toolCall.name}` }
      }

      // Policy denies come before the hook prompt: approving it must not permit
      // what a rule forbids.
      const v = policyVerdict(ctx, toolCall)
      if (v?.kind === 'deny') {
        await ctx.notifyPolicy?.({ kind: 'deny', rule: v.rule })
        return { kind: 'deny', reason: `policy deny: ${v.rule.pattern}` }
      }
      if (hook?.decision === 'ask') {
        return promptUser(toolCall, ctx, { reason: hook.reason })
      }

      if (v) {
        if (v.kind === 'ask') {
          await ctx.notifyPolicy?.({ kind: 'ask', rule: v.rule })
          return promptUser(toolCall, ctx, { reason: `matches ask rule '${v.rule.pattern}'` })
        }
        if (v.kind === 'allow' && !needsEscalation(ctx, toolCall)) {
          await ctx.notifyPolicy?.({ kind: 'allow', rule: v.rule })
          return { kind: 'allow' }
        }
        if (v.kind === 'allow' && needsEscalation(ctx, toolCall)) {
          await ctx.notifyPolicy?.({ kind: 'allow', rule: v.rule })
          return promptUser(toolCall, ctx, escalationReason(ctx, toolCall))
        }
      }

      if (hook?.decision === 'allow') {
        if (needsEscalation(ctx, toolCall)) return promptUser(toolCall, ctx, escalationReason(ctx, toolCall))
        return { kind: 'allow' }
      }

      const stored = storedVerdict(ctx, toolCall)
      if (stored === 'deny') return { kind: 'deny', reason: 'denied by stored rule' }

      if (isReadAllowed(ctx, toolCall)) return { kind: 'allow' }

      if (modeGrants(ctx, toolCall)) return { kind: 'allow' }

      if (toolName === 'bash' && !hook) {
        const cmd = extractBashCommand(toolCall.input)
        if (cmd && isBashReadOnly(cmd)) return { kind: 'allow' }
      }

      if (stored === 'allow' && !needsEscalation(ctx, toolCall)) return { kind: 'allow' }

      if (needsEscalation(ctx, toolCall)) {
        return promptUser(toolCall, ctx, escalationReason(ctx, toolCall))
      }
      return promptUser(toolCall, ctx)
    },
  }
}

/** Every path in the input: which key a tool reads is its own choice, so none may go unchecked. */
function extractWritePaths(input: unknown): string[] {
  if (!input || typeof input !== 'object') return []
  const obj = input as Record<string, unknown>
  return ['file_path', 'filePath', 'path', 'notebook_path', 'notebookPath']
    .map((key) => obj[key])
    .filter((v): v is string => typeof v === 'string')
}

/**
 * File named by a `*** ... File:` or `*** Move to:` line, or null for any other line.
 * The patch parser uses this too: a header it obeys must never be one this check missed.
 */
export function v4aPatchHeader(
  line: string,
): { kind: 'Update' | 'Add' | 'Delete'; path: string } | { kind: 'Move'; path: string } | null {
  const match = /^\*\*\* (?:(Update|Add|Delete) File|Move to):\s*(.*?)\s*$/.exec(line)
  if (!match) return null
  const path = match[2]!
  return match[1] ? { kind: match[1] as 'Update' | 'Add' | 'Delete', path } : { kind: 'Move', path }
}

/** Lines between `*** Begin Patch` and `*** End Patch`, or null if the text is not such a block. */
export function v4aPatchLines(patch: string): string[] | null {
  const lines = patch.replace(/\r\n/g, '\n').trim().split('\n')
  if (lines.length < 2 || !/^\*\*\* Begin Patch\s*$/.test(lines[0]!)) return null
  if (lines[lines.length - 1] !== '*** End Patch') {
    throw new Error('patch is incomplete: *** End Patch must be its last line')
  }
  return lines.slice(1, -1)
}

export interface PatchHunk {
  oldStart: number
  /** Context + deletion lines — what must exist in the file. */
  oldLines: string[]
  /** Context + addition lines — what replaces them. */
  newLines: string[]
  /**
   * Set if a "\ No newline at end of file" marker follows the last line of that side. Either
   * one means that the hunk must reach the end of the file, and that a side without its
   * marker ends with a newline. Neither adds a line to `oldLines` or `newLines`.
   */
  oldNoFinalNewline: boolean
  newNoFinalNewline: boolean
}

export interface UnifiedSection {
  oldPath?: string
  newPath?: string
  hunks: PatchHunk[]
}

export const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/
export const NO_NEWLINE_MARKER = /^\\ No newline at end of file\r?$/

/**
 * Split a unified diff into one section per file. The first has no paths if hunks come
 * before any header. The line counts of a hunk decide where it ends, so its content is
 * never taken for a file header, and a hunk with fewer or more lines is refused.
 */
export function parseUnifiedSections(patch: string): UnifiedSection[] {
  let section: UnifiedSection = { hunks: [] }
  const sections = [section]
  let afterDiffLine = false
  const startSection = (): void => {
    section = { hunks: [] }
    sections.push(section)
  }
  // The final newline ends the last line; it is not an empty context line.
  const lines = patch.replace(/\n$/, '').split('\n')
  let i = 0
  while (i < lines.length) {
    const raw = lines[i]!
    const header = HUNK_HEADER.exec(raw)
    if (header) {
      const { hunk, next } = readHunk(lines, i, header)
      section.hunks.push(hunk)
      i = next
      continue
    }
    const names = unifiedPatchHeader(raw, lines[i + 1])
    if (names) {
      const repeated = section.hunks.length > 0 && names[0] === section.oldPath && names[1] === section.newPath
      if (!repeated) {
        if (section.hunks.length > 0 || section.oldPath !== undefined) startSection()
        section.oldPath = names[0]
        section.newPath = names[1]
      }
      i += 2
      continue
    }
    if (raw.startsWith('diff ')) {
      if (section.hunks.length > 0 || afterDiffLine || section.oldPath !== undefined) startSection()
      afterDiffLine = true
    } else if (!/^\r?$/.test(raw)) {
      if (section.hunks.length > 0) {
        throw new Error(`unexpected line after the lines its hunk header declares: ${JSON.stringify(raw)}`)
      }
      // Preamble. Renames and mode changes are refused, not dropped.
      if (!/^(---|\+\+\+|index |new file mode 100644|deleted file mode )/.test(raw)) {
        throw new Error(`unexpected line before first hunk header: ${JSON.stringify(raw)}`)
      }
    }
    i++
  }
  return sections
}

/** Read the hunk whose `header` is at `lines[start]`; `next` is the index of the line after it. */
function readHunk(lines: string[], start: number, header: RegExpExecArray): { hunk: PatchHunk; next: number } {
  const oldLines: string[] = []
  const newLines: string[] = []
  const oldCount = Number(header[2] ?? 1)
  const newCount = Number(header[3] ?? 1)
  let oldNoFinalNewline = false
  let newNoFinalNewline = false
  let previous = ''
  let next = start + 1
  for (; next < lines.length; next++) {
    const line = lines[next]!
    if (line.startsWith('\\')) {
      if (!previous || !NO_NEWLINE_MARKER.test(line)) {
        throw new Error(`${header[0]}: invalid patch line: ${JSON.stringify(line)}`)
      }
      // A last line without a newline has text; an empty one would be the end of the line before it.
      if (lines[next - 1]!.length <= 1) {
        throw new Error(`${header[0]}: an empty line cannot be followed by "\\ No newline at end of file"`)
      }
      if (previous !== '+') oldNoFinalNewline = true
      if (previous !== '-') newNoFinalNewline = true
      continue
    }
    if (oldLines.length >= oldCount && newLines.length >= newCount) break
    // Some models drop the leading space on blank context lines.
    const prefix = line === '' ? ' ' : line[0]!
    if (prefix !== ' ' && prefix !== '-' && prefix !== '+') break
    if ((prefix !== '+' && oldNoFinalNewline) || (prefix !== '-' && newNoFinalNewline)) {
      throw new Error(`${header[0]}: only the last line can be followed by "\\ No newline at end of file"`)
    }
    if (prefix !== '+') oldLines.push(line.slice(1))
    if (prefix !== '-') newLines.push(line.slice(1))
    previous = prefix
  }
  if (oldLines.length !== oldCount || newLines.length !== newCount) {
    throw new Error(
      `hunk ${header[0]} is incomplete or miscounted: it declares ${oldCount} old and ${newCount} new lines, ` +
        `but has ${oldLines.length} and ${newLines.length}`,
    )
  }
  return { hunk: { oldStart: Number(header[1]), oldLines, newLines, oldNoFinalNewline, newNoFinalNewline }, next }
}

/** Old and new path of a `---`/`+++` line pair, or null. */
function unifiedPatchHeader(line: string, next: string | undefined): [string, string] | null {
  if (!line.startsWith('--- ') || !next?.startsWith('+++ ')) return null
  const pathOf = (header: string, prefix: string): string => {
    const path = header.slice(4).split('\t', 1)[0]!.trim()
    return path.startsWith(prefix) ? path.slice(prefix.length) : path
  }
  return [pathOf(line, 'a/'), pathOf(next, 'b/')]
}

function hasPatchPath(input: unknown): boolean {
  const path = (input as { path?: unknown } | null | undefined)?.path
  return typeof path === 'string' && path.trim() !== ''
}

/**
 * Every file an `apply_patch` call names, in `path` or in the patch text; empty if some part
 * of it names none. Uses the parsers that apply the patch, and throws where they would.
 */
function patchTargets(input: unknown): string[] {
  const { path, patch } = (input ?? {}) as { path?: string; patch?: unknown }
  const given = hasPatchPath(input) ? [path!] : []
  const text = typeof patch === 'string' ? patch : ''
  try {
    const block = v4aPatchLines(text)
    if (block) return given.concat(block.flatMap((line) => v4aPatchHeader(line)?.path ?? []))
    const sections = parseUnifiedSections(text.replace(/\r\n/g, '\n'))
    if (given.length === 0 && sections.some((s) => s.oldPath === undefined)) return []
    const named = sections.flatMap((s) => [s.oldPath, s.newPath])
    return given.concat(named.filter((name): name is string => name !== undefined && name !== '/dev/null'))
  } catch (error) {
    // With `path` the target is known, and applying the patch reports what is wrong with it.
    if (given.length > 0) return given
    throw error
  }
}

/** Files a write tool call changes; empty for any other call. */
function writeTargets(toolCall: ToolCall): string[] {
  const name = normalizeToolName(toolCall.name)
  if (name === 'apply_patch') return patchTargets(toolCall.input)
  return WRITE_TOOLS.has(name) ? extractWritePaths(toolCall.input) : []
}

const MAX_SYMLINKS = 40

/** `path` as the system resolves it, or null if part of it is missing or its owner cannot read it. */
function nativePath(path: string): string | null {
  try {
    return realpathSync.native(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') throw error
    return null
  }
}

/**
 * `part` as `dir` stores it, which can differ where the filesystem ignores case; `part` itself if
 * there is no such entry. Neither opens the entry nor follows it. Throws if `dir` cannot be listed:
 * a spelling that was not checked could slip past a deny rule.
 */
function storedEntryName(dir: string, part: string): string {
  const target = lstatSync(join(dir, part), { throwIfNoEntry: false })
  if (!target) return part
  const entries = readdirSync(dir)
  if (entries.includes(part)) return part
  const same = entries.filter((name) => {
    const entry = lstatSync(join(dir, name), { throwIfNoEntry: false })
    return entry?.dev === target.dev && entry.ino === target.ino
  })
  // Hard links to one file share its inode, so prefer the entry that `part` spells.
  const fold = (name: string): string => name.normalize('NFD').toUpperCase()
  return same.find((name) => fold(name) === fold(part)) ?? same[0] ?? part
}

interface WalkedPath {
  target: string
  /** False if the system would not find `target`; its missing parts are then only joined as text. */
  exists: boolean
  /** Whether a symlink on the way has a `..` after a missing part, which leads nowhere. */
  backsOut: boolean
}

/**
 * Follow `path` as the system does. macOS cannot resolve a path in one go if its owner cannot read
 * the file, so then, as for a missing file, it is walked part by part from the root, which counts
 * every symlink towards the one limit. Throws if a part cannot be looked up or there are too many.
 */
function walkPath(path: string): WalkedPath {
  const file = resolve(path)
  const native = nativePath(file)
  if (native !== null) return { target: native, exists: true, backsOut: false }

  const queue = file.split('/')
  let current = '/'
  let hops = 0
  let missing = false
  let backsOut = false
  while (queue.length > 0) {
    const part = queue.shift()!
    // Whatever follows a name, even just a slash, requires that name to be a folder.
    if (!missing && !lstatSync(current, { throwIfNoEntry: false })?.isDirectory()) missing = true
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (missing) backsOut = true
      current = dirname(current)
      continue
    }
    if (missing) {
      current = join(current, part)
      continue
    }
    let link: string
    try {
      link = readlinkSync(join(current, part))
    } catch (error) {
      // EINVAL: not a symlink. The others: nothing is there.
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EINVAL' && code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      missing = code !== 'EINVAL'
      // No symlinks are left in `current`, so this skips none. It spells every part as it is stored,
      // which rules and the boundary compare by, where the filesystem ignores case. The folder is
      // listed only if the part cannot be resolved: some folders above a workspace cannot be listed.
      const entry = join(current, part)
      current = missing ? entry : (nativePath(entry) ?? join(current, storedEntryName(current, part)))
      continue
    }
    if (++hops > MAX_SYMLINKS) throw new Error(`too many symlinks: ${path}`)
    if (isAbsolute(link)) current = '/'
    queue.unshift(...link.split('/'))
  }
  return { target: current, exists: !missing, backsOut }
}

/** Where `path` leads once symlinks are followed, even if its last parts do not exist yet. */
export function followLinks(path: string): string {
  return walkPath(path).target
}

/**
 * The one place that writing `path` changes: the file it leads to or, if that is missing, the entry
 * itself, because a dangling symlink is replaced where it is stored. Symlinks in its folder are
 * followed either way. The file tools write to this very path, so what is checked is what changes.
 * Throws if `path` cannot be resolved, also if only its missing target takes too many symlinks.
 */
export function resolveWriteTarget(path: string): string {
  const file = resolve(path)
  const resolved = walkPath(file)
  if (resolved.exists || dirname(file) === file) return resolved.target
  const folder = walkPath(dirname(file))
  // Its text may name an existing folder, but the system finds none, so nothing can be written.
  if (folder.backsOut) throw new Error(`ENOENT: cannot traverse '..' through a missing folder: ${path}`)
  return join(folder.target, storedEntryName(folder.target, basename(file)))
}

/**
 * Names a rule may use for a file: first the normalized one, relative to the workspace if
 * the file is inside it, then the others. If symlinks make a write change another place than
 * the one named, that place adds a second group.
 */
function fileNames(path: string, workspaceRoot: string | undefined): string[][] {
  // `src/../b.ts` is not below src, so the text as written must not satisfy an allow for `src/*`.
  const written = path.split('/').includes('..') ? [] : [path]
  if (!workspaceRoot) return [[normalize(path), ...written]]
  const root = resolve(workspaceRoot)
  const file = resolve(root, path)
  const names = (base: string, target: string): string[] =>
    isWithinWorkspace(target, base) ? [relative(base, target), target] : [target]
  const asNamed = [...names(root, file), ...written]
  const asStored = names(followLinks(root), resolveWriteTarget(file))
  return asNamed[0] === asStored[0] ? [[...asNamed, ...asStored]] : [asNamed, asStored]
}

/**
 * Rules match one path per call, so a write is judged once per file and name: any deny
 * or ask binds, while an allow must cover every file, and every group of its names. Only the
 * first name of a group can satisfy an allow: in an absolute path, the directories above
 * the workspace would match `*src/*` for every file in it.
 */
function judgeFiles<V>(
  ctx: EnforcerContext,
  targets: string[],
  judge: (path: string) => V,
  kindOf: (verdict: V) => string,
): V {
  const groups = targets.flatMap((path) => fileNames(path, ctx.workspaceRoot)).map((names) => names.map(judge))
  const all = [...groups.flatMap((group) => group), ...targets.map(judge)]
  const first = (kind: string): V | undefined => all.find((v) => kindOf(v) === kind)
  const uncovered = groups.find((group) => kindOf(group[0]!) !== 'allow')
  return first('deny') ?? first('ask') ?? (uncovered ?? groups[0]!)[0]!
}

function policyVerdict(ctx: EnforcerContext, toolCall: ToolCall): PolicyVerdict | undefined {
  const { policy } = ctx
  if (!policy) return undefined
  const targets = writeTargets(toolCall)
  if (targets.length === 0) return policy(toolCall)
  return judgeFiles(
    ctx,
    targets,
    (path) => policy({ ...toolCall, input: { path } }),
    (verdict) => verdict.kind,
  )
}

/**
 * Stored patterns match the call as JSON. For a write that is `{"path":...}` for each of its files.
 * A deny can also match the whole input, except for a patch, whose content must not trigger it.
 */
function storedVerdict(ctx: EnforcerContext, toolCall: ToolCall): StoreVerdict | undefined {
  const { store } = ctx
  if (!store) return undefined
  const { name, input, pendingInput } = toolCall
  const targets = writeTargets(toolCall)
  if (targets.length === 0) return store.decide(name, input, pendingInput)
  if (normalizeToolName(name) !== 'apply_patch' && store.decide(name, input, pendingInput) === 'deny') return 'deny'
  return judgeFiles(
    ctx,
    targets,
    (path) => store.decide(name, { path }, pendingInput),
    (verdict) => verdict,
  )
}

function normalizeToolName(toolName: string): string {
  return toolName.toLowerCase()
}

function isWithinWorkspace(path: string, workspaceRoot: string): boolean {
  const root = resolve(workspaceRoot)
  const normalized = path.startsWith('/') ? resolve(path) : resolve(root, path)
  const rootWithSlash = root.endsWith('/') ? root : `${root}/`
  return normalized === root || normalized.startsWith(rootWithSlash)
}

function checkFileWrite(ctx: EnforcerContext, toolCall: ToolCall): Decision | null {
  if (ctx.mode === 'read-only') {
    return { kind: 'deny', reason: `file writes are not allowed in 'read-only' mode` }
  }
  let paths: string[]
  try {
    paths = writeTargets(toolCall)
  } catch (error) {
    const reason = `apply_patch requires at least one target file path, but ${(error as Error).message}`
    return { kind: 'deny', reason }
  }
  if (normalizeToolName(toolCall.name) === 'apply_patch' && (paths.length === 0 || paths.includes(''))) {
    return { kind: 'deny', reason: 'apply_patch requires at least one target file path' }
  }
  if (!ctx.workspaceRoot) return null
  const root = resolve(ctx.workspaceRoot)
  const confined = ctx.mode !== 'danger-full-access'
  for (const path of paths) {
    let inside = isWithinWorkspace(path, root)
    if (inside || !confined) {
      // Also in full access: the rules checked next need to know which file this is.
      try {
        inside = isWithinWorkspace(resolveWriteTarget(resolve(root, path)), followLinks(root))
      } catch (error) {
        return { kind: 'deny', reason: `path '${path}' cannot be resolved: ${(error as Error).message}` }
      }
    }
    if (confined && !inside) {
      return { kind: 'deny', reason: `path '${path}' is outside workspace root '${ctx.workspaceRoot}'` }
    }
  }
  return null
}

/**
 * Whether the active mode authorizes this call on its own, the way
 * `danger-full-access` is documented to and `workspace-write` is named for.
 * Everything that must outrank a mode grant has already run by the time this
 * is consulted: destructive bash patterns, the read-only and outside-workspace
 * write denials, hook deny/ask, policy deny/ask, and stored denials. A per-tool
 * requirement above the active mode still forces the escalation prompt.
 *
 * `workspace-write` grants file writes because `checkFileWrite` has already
 * confined them to the workspace root. It deliberately does not grant
 * arbitrary `bash`: a shell command cannot be bounded to the workspace the way
 * a write path can, so it stays prompt-gated unless `isBashReadOnly` cleared it
 * earlier.
 */
function modeGrants(ctx: EnforcerContext, toolCall: ToolCall): boolean {
  if (needsEscalation(ctx, toolCall)) return false
  if (ctx.mode === 'allow' || ctx.mode === 'danger-full-access') return true
  if (ctx.mode === 'workspace-write') return WRITE_TOOLS.has(normalizeToolName(toolCall.name))
  return false
}

function needsEscalation(ctx: EnforcerContext, toolCall: ToolCall): boolean {
  const required = requiredModeFor(ctx, toolCall.name)
  if (!required) return false
  return permissionModeRank(ctx.mode) < permissionModeRank(required)
}

function isReadAllowed(ctx: EnforcerContext, toolCall: ToolCall): boolean {
  const required = requiredModeFor(ctx, toolCall.name)
  if (required) return required === 'read-only' && !needsEscalation(ctx, toolCall)
  return READ_TOOLS.has(normalizeToolName(toolCall.name))
}

function escalationReason(ctx: EnforcerContext, toolCall: ToolCall): { reason: string; requiredMode?: PermissionMode } {
  const required = requiredModeFor(ctx, toolCall.name)
  return {
    reason: `requires escalation from ${ctx.mode} to ${required ?? ctx.mode}`,
    requiredMode: required,
  }
}

function requiredModeFor(ctx: EnforcerContext, toolName: string): PermissionMode | undefined {
  if (!ctx.toolRequirements) return undefined
  return ctx.toolRequirements[toolName] ?? ctx.toolRequirements[normalizeToolName(toolName)]
}

interface PromptOptions {
  reason?: string
  requiredMode?: PermissionMode
}

async function promptUser(toolCall: ToolCall, ctx: EnforcerContext, opts: PromptOptions = {}): Promise<Decision> {
  const suggestedPattern = deriveSuggestedPattern(toolCall)
  const request: PromptRequest = {
    toolName: toolCall.name,
    inputJson: JSON.stringify(toolCall.input),
    suggestedPattern,
    currentMode: ctx.mode,
    requiredMode: opts.requiredMode,
    reason: opts.reason,
  }
  const choice = await ctx.askUser(request)

  if (choice === 'allow-pattern') {
    if (suggestedPattern) ctx.store?.remember({ tool: toolCall.name, pattern: suggestedPattern, decision: 'allow' })
    return { kind: 'allow' }
  }
  if (choice === 'allow-once') return { kind: 'allow' }
  if (choice === 'cancel') return { kind: 'deny', reason: 'user cancelled the prompt' }
  return { kind: 'deny', reason: 'user denied this command' }
}

function deriveSuggestedPattern(toolCall: ToolCall): string {
  if (toolCall.name.toLowerCase() === 'bash') {
    const cmd = extractBashCommand(toolCall.input)
    if (cmd) {
      const commands = shellCommands(cmd)
      if (!commands?.length) return ''
      const head = commands[0]!.trim().split(/\s+/).slice(0, 2).join(' ')
      const pattern = `${head} *`
      if (commands.length > 1 && !commands.every(permissionMatcher(pattern))) return ''
      return pattern
    }
  }
  return toolCall.name
}

function extractBashCommand(input: unknown): string | null {
  if (input && typeof input === 'object' && 'command' in input) {
    const cmd = (input as { command: unknown }).command
    if (typeof cmd === 'string') return cmd
  }
  return null
}
