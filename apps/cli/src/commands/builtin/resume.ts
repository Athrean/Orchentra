import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { CommandHandler, CommandContext, SlashCommandSpec } from '../registry'
import { getSessionsDirForWorkspace, getSessionsRootDir } from '../../session-config'
import { sessionTag } from '../../sessions/session-tag'

const CROSS_PREFIX = 'cross:'
const MAX_LISTED = 10
const SAFE_ID = /^[\w.-]+$/
const UNSAFE_CHARS = new RegExp('(?![\\n\\t])[\\p{Cc}\\p{Cf}\\u2028\\u2029]', 'gu')

type Session = Awaited<ReturnType<typeof listSessions>>[number]
type Tags = Map<string, string | null>

/** Strip terminal control and bidi characters; newlines and tabs only survive when asked. */
function clean(text: string, multiline = false): string {
  const kept = multiline ? text.replace(/\r\n/g, '\n') : text.replace(/[\r\n\t]+/g, ' ')
  return kept.replace(UNSAFE_CHARS, '')
}

function toSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}

/** Precedence: exact id, exact tag, id prefix, then every query word found in the tag. */
function search(candidates: Session[], tags: Tags, query: string): Session[] {
  const needle = query.toLowerCase()
  const exactId = candidates.filter(({ id }) => id.toLowerCase() === needle)
  if (exactId.length) return exactId
  // Tags are ASCII; dropping other characters would widen the search.
  const slug = /[^\x20-\x7e]/.test(query) ? '' : toSlug(query)
  const exactTag = candidates.filter(({ path }) => slug && tags.get(path) === slug)
  if (exactTag.length) return exactTag
  const prefixed = candidates.filter(({ id }) => id.toLowerCase().startsWith(needle))
  if (prefixed.length || !slug) return prefixed
  const words = slug.split('-')
  return candidates.filter(({ path }) => words.every((word) => tags.get(path)?.includes(word)))
}

/** Shortest prefix (4+ chars) that search() resolves to this session alone. */
function uniquePrefix(target: Session, candidates: Session[], tags: Tags): string | null {
  const id = target.id.toLowerCase()
  const duplicated = candidates.some((other) => other !== target && other.id.toLowerCase() === id)
  if (duplicated || !SAFE_ID.test(target.id)) return null
  for (let length = Math.min(4, target.id.length); length <= target.id.length; length++) {
    const prefix = target.id.slice(0, length)
    if (prefix === 'latest') continue
    const found = search(candidates, tags, prefix)
    if (found.length === 1 && found[0] === target) return prefix
  }
  return null
}

function describeAmbiguity(matches: Session[], candidates: Session[], tags: Tags, scope: string): string {
  const rows = matches.slice(0, MAX_LISTED).map((session) => {
    const prefix = uniquePrefix(session, candidates, tags)
    const tag = tags.get(session.path) ?? '(no tag)'
    if (prefix) return `  /resume ${scope}${prefix}  · ${tag}`
    return `  (no unique ID; resume from its own workspace or rename the file)  · ${tag}`
  })
  const hidden = matches.length - rows.length
  if (hidden > 0) rows.push(`  …and ${hidden} more; narrow the search.`)
  return [`Ambiguous: ${matches.length} sessions match. Nothing was resumed.`, ...rows].join('\n')
}

export class ResumeCommand implements CommandHandler {
  spec: SlashCommandSpec = {
    name: 'resume',
    aliases: [],
    summary: 'Restore a session; continue an interrupted autonomous run',
    argumentHint: '[<id>|<tag words>|latest|cross:<query>|cross:latest]',
  }

  async execute(args: string[], ctx: CommandContext): Promise<boolean> {
    const rawArg = args.join(' ').trim()
    const crossWorkspace = rawArg.startsWith(CROSS_PREFIX)
    const query = (crossWorkspace ? rawArg.slice(CROSS_PREFIX.length).trim() : rawArg) || 'latest'

    const buckets: string[] = crossWorkspace ? await listBucketDirs() : [getSessionsDirForWorkspace(ctx.cwd)]

    const candidates = (await Promise.all(buckets.map(listSessions))).flat()
    let matches = candidates.filter(({ id }) => id !== ctx.session.getSessionId())
    if (query !== 'latest') {
      const tags: Tags = new Map()
      // Exact IDs outrank every tag, so a hit needs no unrelated transcripts.
      const exact = candidates.filter(({ id }) => id.toLowerCase() === query.toLowerCase())
      for (const { path } of exact.length ? exact : candidates) tags.set(path, await readSessionTag(path))
      matches = search(candidates, tags, query).sort((a, b) => b.mtimeMs - a.mtimeMs)
      if (matches.length > 1) {
        const scope = crossWorkspace ? CROSS_PREFIX : ''
        return note(ctx, describeAmbiguity(matches, candidates, tags, scope), 'warn')
      }
    }

    if (matches.length === 0) {
      const where = crossWorkspace ? 'across workspaces' : 'in this workspace'
      return note(ctx, `No sessions found ${where}.`, 'warn')
    }

    matches.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const target = matches[0]!
    const sessionPath = target.path
    const tag = await readSessionTag(sessionPath)
    const file = clean(target.file)

    if (ctx.session.resumeSession) {
      let result
      try {
        result = await ctx.session.resumeSession(sessionPath)
      } catch (error) {
        return note(
          ctx,
          `Could not resume ${file}: ${clean(error instanceof Error ? error.message : String(error))}`,
          'warn',
        )
      }
      if (ctx.setCwd && result.cwd !== ctx.cwd) ctx.setCwd(result.cwd)
      let continuation
      try {
        const resumeRun = async (): Promise<
          Awaited<ReturnType<NonNullable<typeof ctx.session.resumeAutonomousRun>>> | undefined
        > => ctx.session.resumeAutonomousRun?.()
        continuation = await (ctx.withTurnLifecycle ? ctx.withTurnLifecycle(resumeRun) : resumeRun())
      } catch (error) {
        note(
          ctx,
          `Session restored, but continuation failed: ${clean(error instanceof Error ? error.message : String(error))}`,
          'warn',
        )
      }
      if (ctx.ui) {
        ctx.ui({
          kind: 'card',
          title: 'Resumed Session',
          subtitle: tag ? `${file} · ${tag}` : file,
          sections: [
            {
              rows: [
                { key: 'Session', value: clean(result.sessionId) },
                { key: 'Tag', value: tag ?? '—' },
                { key: 'Messages', value: String(result.messages) },
                { key: 'Events', value: String(result.events) },
                { key: 'Tool calls', value: String(result.toolCalls) },
                { key: 'Cwd', value: clean(result.cwd) },
                { key: 'Context', value: result.contextComplete ? 'complete' : 'partial' },
              ],
            },
          ],
        })
        if (!result.contextComplete) {
          ctx.ui({
            kind: 'note',
            tone: 'warn',
            text: 'Historical session lacks persisted user prompts; resumed context is partial.',
          })
        }
        if (continuation) {
          ctx.ui({
            kind: 'note',
            tone: continuation.ok ? 'info' : 'warn',
            text: `Autonomous run resumed: ${clean(continuation.reason)}.`,
          })
        }
      } else {
        process.stdout.write(`Resumed session: ${file}${tag ? ` (${tag})` : ''}\n`)
        process.stdout.write(
          `Messages: ${result.messages}, Events: ${result.events}, Tool calls: ${result.toolCalls}\n`,
        )
        if (!result.contextComplete) {
          process.stdout.write('Historical session lacks persisted user prompts; resumed context is partial.\n')
        }
        if (continuation) process.stdout.write(`Autonomous run resumed: ${clean(continuation.reason)}\n`)
      }
      return true
    }

    const raw = await readFile(sessionPath, 'utf8')
    const lines = raw
      .trim()
      .split('\n')
      .filter((l) => l.length > 0)

    const textParts: string[] = []
    let toolCallCount = 0
    for (const line of lines) {
      try {
        const record = JSON.parse(line)
        const event = record.event
        if (event?.kind === 'text') textParts.push(event.delta)
        if (event?.kind === 'tool_use') toolCallCount++
      } catch {
        // skip malformed lines
      }
    }

    const fullText = clean(textParts.join(''), true)
    const preview = fullText.slice(0, 2000) + (fullText.length > 2000 ? '\n…(truncated)' : '')

    if (ctx.ui) {
      ctx.ui({
        kind: 'card',
        title: 'Resume',
        subtitle: tag ? `${file} · ${tag}` : file,
        sections: [
          {
            rows: [
              { key: 'Tag', value: tag ?? '—' },
              { key: 'Events', value: String(lines.length) },
              { key: 'Tool calls', value: String(toolCallCount) },
            ],
          },
        ],
      })
      if (preview.trim().length > 0) ctx.ui({ kind: 'text', text: preview })
    } else {
      process.stdout.write(`Session: ${file}${tag ? ` (${tag})` : ''}\n`)
      process.stdout.write(`Events: ${lines.length}, Tool calls: ${toolCallCount}\n---\n${preview}\n`)
    }
    return true
  }
}

export async function listSessions(
  dir: string,
): Promise<Array<{ file: string; path: string; id: string; mtimeMs: number; size: number }>> {
  const files = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const sessions = []
  for (const entry of files) {
    const file = entry.name
    if (!entry.isFile() || !file.endsWith('.jsonl')) continue
    const path = join(dir, file)
    const info = await stat(path).catch(() => null)
    if (!info || (!info.size && !(await stat(`${path}.1`).catch(() => null))?.size)) continue
    sessions.push({ file, path, id: file.slice(0, -6), mtimeMs: info.mtimeMs, size: info.size })
  }
  return sessions.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

export async function readSessionTag(path: string): Promise<string | null> {
  // Same files and order as replaySession, so the tag covers what a resume restores.
  const chunks: string[] = []
  for (const file of [`${path}.3`, `${path}.2`, `${path}.1`, path]) {
    try {
      chunks.push(await readFile(file, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
    }
  }
  return sessionTag(chunks.join('\n'))
}

async function listBucketDirs(): Promise<string[]> {
  const root = getSessionsRootDir()
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch {
    return []
  }
  const out: string[] = []
  for (const name of entries) {
    try {
      const s = await stat(join(root, name))
      if (s.isDirectory()) out.push(join(root, name))
    } catch {
      /* skip */
    }
  }
  return out
}

function note(ctx: CommandContext, text: string, tone: 'info' | 'warn' = 'info'): boolean {
  if (ctx.ui) ctx.ui({ kind: 'note', tone, text })
  else process.stdout.write(text + '\n')
  return true
}
