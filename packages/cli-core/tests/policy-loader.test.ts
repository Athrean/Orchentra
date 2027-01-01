import { afterAll, describe, expect, mock, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadPolicy, type PolicyHandle } from '../src/permissions/policy-loader'

const dirs: string[] = []
function workspace(): string {
  const d = mkdtempSync(join(tmpdir(), 'policy-loader-'))
  dirs.push(d)
  mkdirSync(join(d, '.orchentra'), { recursive: true })
  return d
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const wait = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms))

describe('loadPolicy — initial load', () => {
  test('valid file → ruleset matches', () => {
    const cwd = workspace()
    writeFileSync(
      join(cwd, '.orchentra', 'permissions.json'),
      JSON.stringify({ version: 1, rules: [{ tool: 'bash', pattern: 'gh *', decision: 'allow' }] }),
    )
    const { ruleset, close } = loadPolicy(cwd)
    expect(ruleset.rules).toHaveLength(1)
    expect(ruleset.rules[0]?.pattern).toBe('gh *')
    close()
  })

  test('missing file → empty ruleset, no warning', () => {
    const cwd = workspace()
    const warns: string[] = []
    const { ruleset, close } = loadPolicy(cwd, { onWarn: (m) => warns.push(m) })
    expect(ruleset.rules).toEqual([])
    expect(warns).toEqual([])
    close()
  })

  test('malformed JSON → empty ruleset, warning fired', () => {
    const cwd = workspace()
    writeFileSync(join(cwd, '.orchentra', 'permissions.json'), '{not json')
    const warns: string[] = []
    const { ruleset, close } = loadPolicy(cwd, { onWarn: (m) => warns.push(m) })
    expect(ruleset.rules).toEqual([])
    expect(warns[0]).toMatch(/malformed|json/i)
    close()
  })

  test('wrong schema version → empty ruleset, warning fired', () => {
    const cwd = workspace()
    writeFileSync(
      join(cwd, '.orchentra', 'permissions.json'),
      JSON.stringify({ version: 99, rules: [{ tool: 'bash', pattern: 'x', decision: 'allow' }] }),
    )
    const warns: string[] = []
    const { ruleset, close } = loadPolicy(cwd, { onWarn: (m) => warns.push(m) })
    expect(ruleset.rules).toEqual([])
    expect(warns[0]).toMatch(/version/i)
    close()
  })

  test('warns about malformed rule entries but keeps the rest', () => {
    const cwd = workspace()
    writeFileSync(
      join(cwd, '.orchentra', 'permissions.json'),
      JSON.stringify({
        version: 1,
        rules: [
          { tool: 'bash', pattern: 'ok', decision: 'allow' },
          { tool: 'bash', pattern: 42, decision: 'allow' },
          { tool: 'bash', pattern: 'no', decision: 'denny' },
          null,
        ],
      }),
    )
    const warnings: string[] = []
    const { ruleset, close } = loadPolicy(cwd, { onWarn: (message) => warnings.push(message) })
    expect(warnings).toHaveLength(3)
    expect(warnings[1]).toContain('rules[2]')
    expect(warnings[1]).toContain('decision')
    expect(ruleset.rules.map((r) => r.pattern)).toEqual(['ok'])
    close()
  })

  test('accepts decision: "ask" alongside allow and deny', () => {
    const cwd = workspace()
    writeFileSync(
      join(cwd, '.orchentra', 'permissions.json'),
      JSON.stringify({
        version: 1,
        rules: [
          { tool: 'bash', pattern: 'gh *', decision: 'allow' },
          { tool: 'bash', pattern: 'git push *', decision: 'ask' },
          { tool: 'bash', pattern: 'rm *', decision: 'deny' },
        ],
      }),
    )
    const { ruleset, close } = loadPolicy(cwd)
    expect(ruleset.rules).toHaveLength(3)
    expect(ruleset.rules[1]?.decision).toBe('ask')
    close()
  })
})

describe('loadPolicy — hot reload', () => {
  test('watcher errors warn without crashing or discarding the current policy', () => {
    const cwd = workspace()
    const rules = [{ tool: 'bash', pattern: 'x', decision: 'deny' }]
    writeFileSync(join(cwd, '.orchentra', 'permissions.json'), JSON.stringify({ version: 1, rules }))
    const warnings: string[] = []
    const watch = spyOn(fs, 'watch')
    const handle = loadPolicy(cwd, { watch: true, onWarn: (message) => warnings.push(message) })
    try {
      const watcher = watch.mock.results[0]?.value as fs.FSWatcher
      watcher.emit('error', new Error('watch failed'))
      expect(warnings[0]).toContain('watch failed')
      expect(handle.ruleset.rules).toEqual(rules)
    } finally {
      handle.close()
      watch.mockRestore()
    }
  })

  test('picks up the first policy in a fresh checkout without startup warnings', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'policy-fresh-'))
    dirs.push(cwd)
    const warnings: string[] = []
    const handle = loadPolicy(cwd, { watch: true, onWarn: (message) => warnings.push(message) })
    try {
      mkdirSync(join(cwd, '.orchentra'))
      const path = join(cwd, '.orchentra', 'permissions.json')
      const rules = [{ tool: 'bash', pattern: 'x', decision: 'deny' }]
      writeFileSync(path, JSON.stringify({ version: 1, rules }))
      for (let i = 0; i < 50 && !handle.ruleset.rules.length; i++) await wait(20)
      expect(handle.ruleset.rules).toEqual(rules)
      expect(warnings).toEqual([])
    } finally {
      handle.close()
    }
  })

  test('writing the file emits a "change" event with the new ruleset', async () => {
    const cwd = workspace()
    const path = join(cwd, '.orchentra', 'permissions.json')
    writeFileSync(path, JSON.stringify({ version: 1, rules: [] }))
    const handle = loadPolicy(cwd, { watch: true })
    const seen: number[] = []
    handle.on('change', (next) => seen.push(next.rules.length))
    await wait(50)
    writeFileSync(path, JSON.stringify({ version: 1, rules: [{ tool: 'bash', pattern: 'x', decision: 'allow' }] }))
    await wait(150)
    expect(seen[seen.length - 1]).toBe(1)
    handle.close()
  })

  test('invalid change → keeps last good ruleset, warning fired', async () => {
    const cwd = workspace()
    const path = join(cwd, '.orchentra', 'permissions.json')
    writeFileSync(path, JSON.stringify({ version: 1, rules: [{ tool: 'bash', pattern: 'good', decision: 'allow' }] }))
    const warns: string[] = []
    const handle = loadPolicy(cwd, { watch: true, onWarn: (m) => warns.push(m) })
    expect(handle.ruleset.rules).toHaveLength(1)
    await wait(50)
    writeFileSync(path, '{not json')
    await wait(150)
    expect(handle.ruleset.rules[0]?.pattern).toBe('good')
    expect(warns[warns.length - 1]).toMatch(/malformed|json/i)
    handle.close()
  })

  test('close() stops the watcher (no further change events)', async () => {
    const cwd = workspace()
    const path = join(cwd, '.orchentra', 'permissions.json')
    writeFileSync(path, JSON.stringify({ version: 1, rules: [] }))
    const handle = loadPolicy(cwd, { watch: true })
    let count = 0
    handle.on('change', () => count++)
    handle.close()
    await wait(50)
    writeFileSync(path, JSON.stringify({ version: 1, rules: [{ tool: 'bash', pattern: 'x', decision: 'allow' }] }))
    await wait(150)
    expect(count).toBe(0)
  })
})

describe('loadPolicy — missed file events', () => {
  interface SilentWatch {
    handle: PolicyHandle
    watcher: EventEmitter & { close: ReturnType<typeof mock> }
    watch: { mock: { calls: unknown[][] } }
    clear: { mock: { calls: unknown[][] } }
    timer: ReturnType<typeof setInterval>
    poll: () => void
    fileEvent: () => void
    warnings: string[]
    changes: string[][]
    restore: () => void
  }

  // File events never fire on their own; tests drive the poll by hand.
  function silentWatch(cwd: string): SilentWatch {
    const watcher = Object.assign(new EventEmitter(), { close: mock(() => {}) })
    const watch = spyOn(fs, 'watch').mockReturnValue(watcher as unknown as fs.FSWatcher)
    const interval = spyOn(globalThis, 'setInterval')
    const clear = spyOn(globalThis, 'clearInterval')
    const warnings: string[] = []
    const changes: string[][] = []
    try {
      const handle = loadPolicy(cwd, { watch: true, onWarn: (message) => warnings.push(message) })
      handle.on('change', (next) => changes.push(next.rules.map((rule) => rule.pattern)))
      const timer = interval.mock.results[0]?.value as ReturnType<typeof setInterval>
      const poll = interval.mock.calls[0]?.[0] as () => void
      const fileEvent = (): void => {
        const listener = watch.mock.calls[0]?.[2] as unknown as (event: string, name: string) => void
        listener('change', 'permissions.json')
      }
      const restore = (): void => {
        handle.close()
        watch.mockRestore()
        clear.mockRestore()
      }
      return { handle, watcher, watch, clear, timer, poll, fileEvent, warnings, changes, restore }
    } finally {
      interval.mockRestore()
    }
  }
  const policy = (pattern: string): string =>
    JSON.stringify({ version: 1, rules: [{ tool: 'bash', pattern, decision: 'deny' }] })

  test('polling applies a rewrite whose event was missed, once', () => {
    const cwd = workspace()
    const path = join(cwd, '.orchentra', 'permissions.json')
    writeFileSync(path, policy('a'))
    const h = silentWatch(cwd)
    try {
      writeFileSync(path, policy('b')) // same size, immediately after load
      expect(h.handle.ruleset.rules[0]?.pattern).toBe('a')
      h.poll()
      expect(h.handle.ruleset.rules[0]?.pattern).toBe('b')
      expect(h.changes).toEqual([['b']])
      h.poll()
      h.fileEvent()
      expect(h.changes).toEqual([['b']])
      expect(h.timer.hasRef()).toBe(false)
    } finally {
      h.restore()
    }
  })

  test('malformed content keeps last good and warns once per snapshot', () => {
    const cwd = workspace()
    const path = join(cwd, '.orchentra', 'permissions.json')
    writeFileSync(path, policy('good'))
    const h = silentWatch(cwd)
    try {
      writeFileSync(path, '{bad')
      h.fileEvent()
      h.poll()
      writeFileSync(path, '{bad')
      h.poll()
      expect(h.warnings).toHaveLength(1)
      expect(h.handle.ruleset.rules[0]?.pattern).toBe('good')
      writeFileSync(path, '[]')
      h.poll()
      expect(h.warnings).toHaveLength(2)
      writeFileSync(path, policy('fixed'))
      h.poll()
      expect(h.changes).toEqual([['fixed']])
    } finally {
      h.restore()
    }
  })

  test('does not repeat the startup warning while the file is unchanged', () => {
    const cwd = workspace()
    writeFileSync(join(cwd, '.orchentra', 'permissions.json'), '{bad')
    const h = silentWatch(cwd)
    try {
      h.poll()
      h.fileEvent()
      expect(h.warnings).toHaveLength(1)
    } finally {
      h.restore()
    }
  })

  test('an unreadable file keeps last good and warns once', () => {
    const cwd = workspace()
    const path = join(cwd, '.orchentra', 'permissions.json')
    writeFileSync(path, policy('good'))
    const h = silentWatch(cwd)
    try {
      rmSync(path)
      mkdirSync(path)
      h.poll()
      h.poll()
      expect(h.warnings).toHaveLength(1)
      expect(h.handle.ruleset.rules[0]?.pattern).toBe('good')
    } finally {
      h.restore()
    }
  })

  test('denied directory access keeps deny rules, warns once and recovers', () => {
    const cwd = workspace()
    const path = join(cwd, '.orchentra', 'permissions.json')
    writeFileSync(path, policy('good'))
    const h = silentWatch(cwd)
    // Mocked rather than chmod so the test also holds when run as root.
    const read = spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    })
    const exists = spyOn(fs, 'existsSync').mockReturnValue(false)
    try {
      h.poll()
      h.poll()
      expect(h.handle.ruleset.rules[0]?.pattern).toBe('good')
      expect(h.changes).toEqual([])
      expect(h.warnings).toHaveLength(1)
      expect(h.warnings[0]).toContain('EACCES')
      read.mockRestore()
      exists.mockRestore()
      writeFileSync(path, policy('next'))
      h.poll()
      expect(h.changes).toEqual([['next']])
    } finally {
      read.mockRestore()
      exists.mockRestore()
      h.restore()
    }
  })

  test('a deleted file, or a non-directory parent, clears the policy without a warning', () => {
    const cwd = workspace()
    const dir = join(cwd, '.orchentra')
    writeFileSync(join(dir, 'permissions.json'), policy('a'))
    const h = silentWatch(cwd)
    try {
      rmSync(join(dir, 'permissions.json'))
      h.poll()
      rmSync(dir, { recursive: true })
      writeFileSync(dir, '')
      h.poll()
      expect(h.handle.ruleset.rules).toEqual([])
      expect(h.changes).toEqual([[]])
      expect(h.warnings).toEqual([])
    } finally {
      h.restore()
    }
  })

  test('follows atomic replacement of the file and of its directory', () => {
    const cwd = workspace()
    const dir = join(cwd, '.orchentra')
    writeFileSync(join(dir, 'permissions.json'), policy('a'))
    const h = silentWatch(cwd)
    try {
      writeFileSync(join(dir, 'next.json'), policy('b'))
      renameSync(join(dir, 'next.json'), join(dir, 'permissions.json'))
      h.poll()
      renameSync(dir, join(cwd, 'old'))
      mkdirSync(dir)
      writeFileSync(join(dir, 'permissions.json'), policy('c'))
      h.poll()
      expect(h.changes).toEqual([['b'], ['c']])
      expect(h.warnings).toEqual([])
    } finally {
      h.restore()
    }
  })

  test('polling continues after a watcher error, which releases the watcher', () => {
    const cwd = workspace()
    const h = silentWatch(cwd)
    try {
      h.watcher.emit('error', new Error('watch failed'))
      h.watcher.emit('error', new Error('watch failed'))
      expect(h.warnings).toHaveLength(1)
      expect(h.watcher.close).toHaveBeenCalledTimes(1)
      writeFileSync(join(cwd, '.orchentra', 'permissions.json'), policy('a'))
      h.poll()
      expect(h.watch).toHaveBeenCalledTimes(1)
      expect(h.changes).toEqual([['a']])
    } finally {
      h.restore()
    }
  })

  test('close() releases the watcher and timer and ignores late callbacks', () => {
    const cwd = workspace()
    const h = silentWatch(cwd)
    try {
      h.handle.close()
      h.handle.close()
      expect(h.watcher.close).toHaveBeenCalledTimes(1)
      expect(h.clear).toHaveBeenCalledWith(h.timer)
      writeFileSync(join(cwd, '.orchentra', 'permissions.json'), policy('late'))
      h.poll()
      h.fileEvent()
      h.watcher.emit('error', new Error('late'))
      expect(h.handle.ruleset.rules).toEqual([])
      expect(h.changes).toEqual([])
      expect(h.warnings).toEqual([])
    } finally {
      h.restore()
    }
  })
})
