import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { commandTail } from './classifier'
import { permissionMatcher } from './pattern'
import { shellLines, shellSubjects } from './shell-input'

export type RuleDecision = 'allow' | 'deny'

export interface StoredPermissionRule {
  readonly tool: string
  readonly pattern: string
  readonly decision: RuleDecision
  readonly addedAt?: string
}

export type StoreVerdict = RuleDecision | 'unknown'

export interface PermissionStore {
  decide(toolName: string, input: unknown, pendingInput?: readonly string[]): StoreVerdict
  remember(rule: StoredPermissionRule): void
  list(): readonly StoredPermissionRule[]
}

export interface CreatePermissionStoreOptions {
  /** When set, rules persist to `<cwd>/.orchentra/permissions.json`. */
  readonly cwd?: string
  /** Override the time source (for tests). Default: `() => new Date().toISOString()`. */
  readonly now?: () => string
  /** Sink for non-fatal load warnings. Default: `console.warn`. */
  readonly onWarn?: (message: string) => void
}

const SCHEMA_VERSION = 1
const FILE_REL_PATH = ['.orchentra', 'permissions.json'] as const

export function createPermissionStore(opts: CreatePermissionStoreOptions = {}): PermissionStore {
  const now = opts.now ?? ((): string => new Date().toISOString())
  const onWarn = opts.onWarn ?? ((m: string): void => console.warn(m))
  const filePath = opts.cwd ? join(opts.cwd, ...FILE_REL_PATH) : null
  const rules: StoredPermissionRule[] = filePath ? loadRules(filePath, onWarn) : []

  function persist(): void {
    if (!filePath) return
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, JSON.stringify({ version: SCHEMA_VERSION, rules }, null, 2) + '\n', 'utf8')
  }

  return {
    decide(toolName, input, pendingInput) {
      if (!rules.length) return 'unknown'
      const lines = shellLines({ name: toolName, input, pendingInput })
      const subjects = lines ? shellSubjects(lines) : [JSON.stringify(input)]
      // Keep raw matches for stored patterns. Denies also see normalized verbs
      // and the original lines, including any queued terminal input.
      const denySubjects = lines && subjects ? [...lines, ...subjects, ...subjects.map(commandTail)] : subjects
      const ptyJson = lines && toolName === 'pty' ? JSON.stringify(input) : undefined
      let allow = false
      for (const r of rules) {
        const bashDeny = lines && r.tool === 'bash' && r.decision === 'deny'
        if (r.tool !== toolName && !bashDeny) continue
        const hit = permissionMatcher(r.pattern)
        if (r.decision === 'deny') {
          if (!denySubjects || denySubjects.some(hit) || (!bashDeny && ptyJson && hit(ptyJson))) return 'deny'
        } else if (subjects?.every(hit)) allow = true
      }
      return allow ? 'allow' : 'unknown'
    },
    remember(rule) {
      const dup = rules.find((r) => r.tool === rule.tool && r.pattern === rule.pattern && r.decision === rule.decision)
      if (dup) return
      rules.push({ ...rule, addedAt: rule.addedAt ?? now() })
      persist()
    },
    list() {
      return rules.slice()
    },
  }
}

function loadRules(path: string, onWarn: (m: string) => void): StoredPermissionRule[] {
  if (!existsSync(path)) return []
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    onWarn(`permission store: cannot read ${path}: ${(err as Error).message}`)
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    onWarn(`permission store: malformed JSON in ${path}: ${(err as Error).message}`)
    return []
  }
  if (!isRecord(parsed)) {
    onWarn(`permission store: expected object in ${path}`)
    return []
  }
  if (parsed.version !== SCHEMA_VERSION) {
    onWarn(
      `permission store: unsupported schema version ${String(parsed.version)} in ${path} (expected ${SCHEMA_VERSION})`,
    )
    return []
  }
  if (!Array.isArray(parsed.rules)) return []
  const out: StoredPermissionRule[] = []
  for (const item of parsed.rules) {
    if (!isRecord(item)) continue
    const tool = item.tool
    const pattern = item.pattern
    const decision = item.decision
    if (typeof tool !== 'string' || typeof pattern !== 'string') continue
    if (decision !== 'allow' && decision !== 'deny') continue
    out.push({
      tool,
      pattern,
      decision,
      addedAt: typeof item.addedAt === 'string' ? item.addedAt : undefined,
    })
  }
  return out
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object'
}
