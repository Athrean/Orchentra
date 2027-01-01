import { existsSync, readFileSync, watch as fsWatch, type FSWatcher } from 'node:fs'
import { dirname, join } from 'node:path'
import type { PolicyRule, Ruleset } from './policy'

const SCHEMA_VERSION = 1
const FILE_REL_PATH = ['.orchentra', 'permissions.json'] as const
// File events are only a fast path: they can be dropped, notably just after a
// watch starts on macOS. Polling one small file bounds how stale a policy gets.
const POLL_INTERVAL_MS = 500

export interface LoadPolicyOptions {
  /** Watch for file changes and emit 'change' events. Default: false. */
  readonly watch?: boolean
  /** Sink for non-fatal load warnings. Default: console.warn. */
  readonly onWarn?: (message: string) => void
}

type ChangeListener = (next: Ruleset) => void

export interface PolicyHandle {
  readonly ruleset: Ruleset
  on(event: 'change', cb: ChangeListener): void
  close(): void
}

const EMPTY: Ruleset = { version: SCHEMA_VERSION, rules: [] }

export function loadPolicy(cwd: string, opts: LoadPolicyOptions = {}): PolicyHandle {
  const onWarn = opts.onWarn ?? ((m: string): void => console.warn(m))
  const filePath = join(cwd, ...FILE_REL_PATH)
  let snapshot = readSnapshot(filePath)
  let current: Ruleset = parseSnapshot(snapshot, filePath, onWarn) ?? EMPTY
  const listeners: ChangeListener[] = []
  let watcher: FSWatcher | null = null
  let watchAttempted = false
  let closed = false

  let poll: ReturnType<typeof setInterval> | undefined
  const dir = dirname(filePath)
  function reload(): void {
    if (closed) return
    const latest = readSnapshot(filePath)
    if (latest.kind === snapshot.kind && latest.text === snapshot.text) return
    snapshot = latest
    const next = parseSnapshot(latest, filePath, onWarn)
    if (next === null) return // keep last good on read or parse error
    current = next
    for (const cb of listeners) cb(current)
  }

  function startWatching(): void {
    watchAttempted = true // after a failure, polling alone keeps the policy fresh
    try {
      watcher = fsWatch(dir, { persistent: false }, (_event, name) => {
        if (!name || name === FILE_REL_PATH[1]) reload()
      })
      watcher.on('error', (err) => {
        if (closed || !watcher) return
        watcher.close()
        watcher = null
        onWarn(`policy loader: watcher error in ${dir}: ${err.message}`)
      })
    } catch (err) {
      onWarn(`policy loader: cannot watch ${dir}: ${(err as Error).message}`)
    }
  }

  if (opts.watch) {
    // Fresh checkouts have no policy directory. Avoid creating one or
    // subscribing to every change in the repository root.
    if (existsSync(dir)) startWatching()
    poll = setInterval(() => {
      if (closed) return
      if (!watchAttempted && existsSync(dir)) startWatching()
      reload()
    }, POLL_INTERVAL_MS)
    poll.unref()
  }

  return {
    get ruleset(): Ruleset {
      return current
    },
    on(_event, cb) {
      listeners.push(cb)
    },
    close() {
      closed = true
      clearInterval(poll)
      watcher?.close()
      watcher = null
      listeners.length = 0
    },
  }
}

interface Snapshot {
  readonly kind: 'missing' | 'content' | 'error'
  /** File content, or the error message when unreadable. */
  readonly text: string
}

function readSnapshot(path: string): Snapshot {
  // Compare content, not mtime: same-size rewrites can share a timestamp.
  try {
    return { kind: 'content', text: readFileSync(path, 'utf8') }
  } catch (err) {
    // existsSync is also false when access is denied, which must not count as
    // missing: that would drop active deny rules.
    const { code, message } = err as NodeJS.ErrnoException
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing', text: '' }
    return { kind: 'error', text: message }
  }
}

/**
 * Returns the parsed ruleset, or `null` if the file was unreadable or
 * invalid (so the caller can keep last-good). Returns EMPTY on missing
 * file (no warning fired — absence is the default state).
 */
function parseSnapshot(snapshot: Snapshot, path: string, onWarn: (m: string) => void): Ruleset | null {
  if (snapshot.kind === 'missing') return EMPTY
  if (snapshot.kind === 'error') {
    onWarn(`policy loader: cannot read ${path}: ${snapshot.text}`)
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(snapshot.text)
  } catch (err) {
    onWarn(`policy loader: malformed JSON in ${path}: ${(err as Error).message}`)
    return null
  }
  if (!isRecord(parsed)) {
    onWarn(`policy loader: expected object in ${path}`)
    return null
  }
  if (parsed.version !== SCHEMA_VERSION) {
    onWarn(
      `policy loader: unsupported schema version ${String(parsed.version)} in ${path} (expected ${SCHEMA_VERSION})`,
    )
    return null
  }
  if (!Array.isArray(parsed.rules)) {
    onWarn(`policy loader: expected rules array in ${path}`)
    return null
  }
  const rules: PolicyRule[] = []
  for (let index = 0; index < parsed.rules.length; index++) {
    const item: unknown = parsed.rules[index]
    const location = `policy loader: skipping malformed rules[${index}] in ${path}`
    if (!isRecord(item)) {
      onWarn(`${location}: expected object`)
      continue
    }
    const tool = item.tool
    const pattern = item.pattern
    const decision = item.decision
    if (typeof tool !== 'string' || typeof pattern !== 'string') {
      onWarn(`${location}: tool and pattern must be strings`)
      continue
    }
    if (decision !== 'allow' && decision !== 'deny' && decision !== 'ask') {
      onWarn(`${location}: decision must be allow, deny or ask`)
      continue
    }
    rules.push({ tool, pattern, decision })
  }
  return { version: SCHEMA_VERSION, rules }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object'
}
