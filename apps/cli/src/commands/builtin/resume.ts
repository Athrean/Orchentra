import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { CommandHandler, CommandContext, SlashCommandSpec } from '../registry'
import { getSessionsDirForWorkspace, getSessionsRootDir } from '../../session-config'
import { sessionTag } from '../../sessions/session-tag'

const CROSS_PREFIX = 'cross:'

export class ResumeCommand implements CommandHandler {
  spec: SlashCommandSpec = {
    name: 'resume',
    aliases: [],
    summary: 'Restore a session; continue an interrupted autonomous run',
    argumentHint: '[<id>|latest|cross:<id>|cross:latest]',
  }

  async execute(args: string[], ctx: CommandContext): Promise<boolean> {
    const rawArg = args[0] ?? 'latest'
    const crossWorkspace = rawArg.startsWith(CROSS_PREFIX)
    const idArg = crossWorkspace ? rawArg.slice(CROSS_PREFIX.length) || 'latest' : rawArg

    const buckets: string[] = crossWorkspace ? await listBucketDirs() : [getSessionsDirForWorkspace(ctx.cwd)]

    const candidates = (await Promise.all(buckets.map(listSessions))).flat()
    const needle = idArg.toLowerCase()
    let matches = candidates.filter(({ id }) => id !== ctx.session.getSessionId())
    if (idArg !== 'latest') {
      const exact = candidates.filter(({ id }) => id.toLowerCase() === needle)
      matches = exact.length ? exact : candidates.filter(({ id }) => id.toLowerCase().startsWith(needle))
      if (matches.length > 1) return note(ctx, 'Ambiguous session ID. Use a longer ID from /session list.', 'warn')
      if (!matches.length) {
        for (const candidate of candidates) {
          if ((await readSessionTag(candidate.path))?.includes(needle)) matches.push(candidate)
        }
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

    if (ctx.session.resumeSession) {
      let result
      try {
        result = await ctx.session.resumeSession(sessionPath)
      } catch (error) {
        return note(
          ctx,
          `Could not resume ${target.file}: ${error instanceof Error ? error.message : String(error)}`,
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
          `Session restored, but continuation failed: ${error instanceof Error ? error.message : String(error)}`,
          'warn',
        )
      }
      if (ctx.ui) {
        ctx.ui({
          kind: 'card',
          title: 'Resumed Session',
          subtitle: tag ? `${target.file} · ${tag}` : target.file,
          sections: [
            {
              rows: [
                { key: 'Session', value: result.sessionId },
                { key: 'Tag', value: tag ?? '—' },
                { key: 'Messages', value: String(result.messages) },
                { key: 'Events', value: String(result.events) },
                { key: 'Tool calls', value: String(result.toolCalls) },
                { key: 'Cwd', value: result.cwd },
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
            text: `Autonomous run resumed: ${continuation.reason}.`,
          })
        }
      } else {
        process.stdout.write(`Resumed session: ${target.file}${tag ? ` (${tag})` : ''}\n`)
        process.stdout.write(
          `Messages: ${result.messages}, Events: ${result.events}, Tool calls: ${result.toolCalls}\n`,
        )
        if (!result.contextComplete) {
          process.stdout.write('Historical session lacks persisted user prompts; resumed context is partial.\n')
        }
        if (continuation) process.stdout.write(`Autonomous run resumed: ${continuation.reason}\n`)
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

    const fullText = textParts.join('')
    const preview = fullText.slice(0, 2000) + (fullText.length > 2000 ? '\n…(truncated)' : '')

    if (ctx.ui) {
      ctx.ui({
        kind: 'card',
        title: 'Resume',
        subtitle: tag ? `${target.file} · ${tag}` : target.file,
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
      process.stdout.write(`Session: ${target.file}${tag ? ` (${tag})` : ''}\n`)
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
  try {
    return sessionTag(await readFile(path, 'utf8'))
  } catch {
    return null
  }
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
