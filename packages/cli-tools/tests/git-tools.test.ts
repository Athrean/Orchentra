import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gitStatusTool, gitDiffTool, gitLogTool } from '../src/tools/git-tools'
import { DefaultToolRegistry } from '../src/tool-registry'
import { buildSystemPrompt, ConversationRuntime, isParallelSafe, type ToolContext } from '@orchentra/cli-core'

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const GIT_LOCAL_ENV_KEYS = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_COMMON_DIR',
] as const

function git(cwd: string, ...args: string[]): void {
  const proc = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe', env: cleanGitEnv() })
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${proc.stderr.toString()}`)
}

function cleanGitEnv(): Record<string, string> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>) }
  for (const key of GIT_LOCAL_ENV_KEYS) delete env[key]
  return env
}

async function withGitEnv<T>(vars: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const prev = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(vars)) {
    prev.set(key, process.env[key])
    process.env[key] = value
  }
  try {
    return await run()
  } finally {
    for (const [key, value] of prev) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orchentra-git-tool-'))
  dirs.push(dir)
  git(dir, 'init', '-q')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  writeFileSync(join(dir, 'a.txt'), 'first line\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'initial commit')
  return dir
}

function ctx(cwd: string): ToolContext {
  return { sessionId: 't', cwd }
}

describe('gitStatusTool', () => {
  test('reports the branch and a clean tree', async () => {
    const dir = makeRepo()
    const res = await gitStatusTool.execute({}, ctx(dir))
    expect(res.isError).toBe(false)
    expect(res.content.toLowerCase()).toContain('branch')
    expect(res.content.toLowerCase()).toContain('clean')
  })

  test('lists an untracked file', async () => {
    const dir = makeRepo()
    writeFileSync(join(dir, 'new.txt'), 'x\n')
    const res = await gitStatusTool.execute({}, ctx(dir))
    expect(res.isError).toBe(false)
    expect(res.content).toContain('new.txt')
  })

  test('ignores ambient hook Git env when cwd points at another repo', async () => {
    const dir = makeRepo()
    const poisoned = mkdtempSync(join(tmpdir(), 'orchentra-git-env-'))
    dirs.push(poisoned)

    const res = await withGitEnv(
      {
        GIT_DIR: join(poisoned, '.git'),
        GIT_WORK_TREE: poisoned,
        GIT_INDEX_FILE: join(poisoned, 'index'),
      },
      () => gitStatusTool.execute({}, ctx(dir)),
    )

    expect(res.isError).toBe(false)
    expect(res.content.toLowerCase()).toContain('clean')
  })

  test('errors helpfully outside a git repo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchentra-nogit-'))
    dirs.push(dir)
    const res = await gitStatusTool.execute({}, ctx(dir))
    expect(res.isError).toBe(true)
    expect(res.content.toLowerCase()).toContain('not a git repository')
  })
})

describe('gitDiffTool', () => {
  test('shows unstaged changes to a tracked file', async () => {
    const dir = makeRepo()
    writeFileSync(join(dir, 'a.txt'), 'first line\nsecond line\n')
    const res = await gitDiffTool.execute({}, ctx(dir))
    expect(res.isError).toBe(false)
    expect(res.content).toContain('second line')
  })

  test('staged flag shows only staged changes', async () => {
    const dir = makeRepo()
    writeFileSync(join(dir, 'a.txt'), 'first line\nstaged change\n')
    git(dir, 'add', 'a.txt')
    writeFileSync(join(dir, 'a.txt'), 'first line\nstaged change\nunstaged change\n')
    const staged = await gitDiffTool.execute({ staged: true }, ctx(dir))
    expect(staged.content).toContain('staged change')
    expect(staged.content).not.toContain('unstaged change')
  })
})

describe('gitLogTool', () => {
  test('lists commit subjects and respects limit', async () => {
    const dir = makeRepo()
    writeFileSync(join(dir, 'a.txt'), 'v2\n')
    git(dir, 'commit', '-q', '-am', 'second commit')
    writeFileSync(join(dir, 'a.txt'), 'v3\n')
    git(dir, 'commit', '-q', '-am', 'third commit')

    const all = await gitLogTool.execute({}, ctx(dir))
    expect(all.isError).toBe(false)
    expect(all.content).toContain('third commit')
    expect(all.content).toContain('initial commit')

    const one = await gitLogTool.execute({ limit: 1 }, ctx(dir))
    expect(one.content).toContain('third commit')
    expect(one.content).not.toContain('initial commit')
  })
})

test('git tools report a missing git executable instead of throwing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchentra-nogit-'))
  dirs.push(dir)
  await withGitEnv({ PATH: dir }, async () => {
    for (const tool of [gitStatusTool, gitDiffTool, gitLogTool]) {
      const result = await tool.execute({}, ctx(dir))
      expect(result.isError).toBe(true)
      expect(result.content).toContain('git')
    }
  })
})

describe('git tools as parallel reads', () => {
  const calls = [
    { id: 'status', name: 'git_status', input: {} },
    { id: 'diff', name: 'git_diff', input: {} },
    { id: 'staged', name: 'git_diff', input: { staged: true } },
    { id: 'log', name: 'git_log', input: {} },
  ]

  test('leave the index and its lock alone, even when a file only looks modified', async () => {
    const dir = makeRepo()
    const index = join(dir, '.git', 'index')
    const before = readFileSync(index)
    for (const { name, input } of calls) {
      // Same content, new mtime: plain `git status` and `git diff` save that to the index.
      utimesSync(join(dir, 'a.txt'), new Date(), new Date(Date.now() - 60_000))
      const result = await new DefaultToolRegistry().execute(name, input, ctx(dir))
      expect(result.isError).toBe(false)
      expect(result.content).not.toContain('a.txt')
      expect(readFileSync(index).equals(before)).toBe(true)
    }
  })

  test('work while another git process holds the index lock', async () => {
    const dir = makeRepo()
    writeFileSync(join(dir, 'a.txt'), 'changed\n')
    const lock = join(dir, '.git', 'index.lock')
    writeFileSync(lock, '')
    const [status, diff] = await Promise.all([gitStatusTool.execute({}, ctx(dir)), gitDiffTool.execute({}, ctx(dir))])
    expect(status.content).toContain(' M a.txt')
    expect(diff.content).toContain('+changed')
    expect(existsSync(lock)).toBe(true)
  })

  test('git_diff runs no configured diff or text-conversion program', async () => {
    const dir = makeRepo()
    writeFileSync(join(dir, '.gitattributes'), '*.txt diff=custom\n')
    git(dir, 'config', 'diff.external', 'touch external-ran; true')
    git(dir, 'config', 'diff.custom.textconv', 'touch textconv-ran; cat')
    writeFileSync(join(dir, 'a.txt'), 'first line\nsecond line\n')
    const res = await gitDiffTool.execute({}, ctx(dir))
    expect(res.content).toContain('+second line')
    expect(existsSync(join(dir, 'external-ran'))).toBe(false)
    expect(existsSync(join(dir, 'textconv-ran'))).toBe(false)
  })

  test('overlap when requested in one turn, with results in call order', async () => {
    const dir = makeRepo()
    const bin = mkdtempSync(join(tmpdir(), 'orchentra-fake-git-'))
    dirs.push(bin)
    // Stands in for git: succeeds only once all four calls have started.
    const script = `#!/bin/sh
: > "${bin}/started.$$"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  set -- "${bin}"/started.*
  [ $# -ge 4 ] && echo overlapped && exit 0
  sleep 0.1
done
echo alone >&2
exit 1
`
    writeFileSync(join(bin, 'git'), script, { mode: 0o755 })
    let step = 0
    const tools = new DefaultToolRegistry()
    const runtime = new ConversationRuntime(
      {
        model: 'test',
        maxOutputTokens: 1_024,
        contextWindowTokens: 100_000,
        compactionThreshold: 0.7,
        keepRecentOnCompact: 4,
        budget: { maxSteps: 4, maxTokens: 100_000 },
        sessionId: 'git-parallel',
        cwd: dir,
      },
      {
        provider: {
          async *stream() {
            const first = step++ === 0
            if (first) for (const call of calls) yield { kind: 'tool-use', call }
            yield { kind: 'finish', stopReason: first ? 'tool_use' : 'end_turn' }
          },
        },
        tools,
        systemPrompt: buildSystemPrompt({ staticParts: ['test'], dynamicParts: [] }),
        traceSink: { append: () => {}, finalize: () => {} },
      },
    )
    const results: Array<[string, boolean]> = []
    await withGitEnv({ PATH: `${bin}:${process.env.PATH}` }, async () => {
      for await (const event of runtime.run({ userMessage: 'go' })) {
        if (event.kind === 'tool_result') results.push([event.result.id, event.result.isError])
      }
    })
    expect(results).toEqual(calls.map(({ id }) => [id, false]))
    for (const { name } of calls) expect(isParallelSafe(tools.scheduling(name))).toBe(true)
  })
})
