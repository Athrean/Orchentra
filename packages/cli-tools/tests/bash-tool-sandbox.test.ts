import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commandShell, ProcessSupervisor } from '@orchentra/cli-core'
import { bashTool, resolveBashSpawn } from '../src/tools/bash-tool'

describe('resolveBashSpawn', () => {
  const originalDisabled = process.env.ORCHENTRA_SANDBOX_DISABLED
  beforeEach(() => {
    delete process.env.ORCHENTRA_SANDBOX_DISABLED
  })
  afterEach(() => {
    if (originalDisabled === undefined) delete process.env.ORCHENTRA_SANDBOX_DISABLED
    else process.env.ORCHENTRA_SANDBOX_DISABLED = originalDisabled
  })

  test('a model-passed dangerously_disable_sandbox flag no longer bypasses the sandbox', () => {
    if (process.platform !== 'darwin') return
    // Regression for the audit-flagged hole: the flag was removed from the
    // tool schema; even a stray extra property must not reach a direct spawn.
    const input = { command: 'echo ok', dangerously_disable_sandbox: true } as unknown as { command: string }
    const r = resolveBashSpawn(input, { cwd: '/Users/dev/proj' })
    expect(r.program).toBe('/usr/bin/sandbox-exec')
    expect(r.sandboxStatus?.enabled).toBe(true)
  })

  test('ORCHENTRA_SANDBOX_DISABLED=1 → direct spawn', () => {
    process.env.ORCHENTRA_SANDBOX_DISABLED = '1'
    const r = resolveBashSpawn({ command: 'echo ok' }, { cwd: '/Users/dev/proj' })
    expect(r.program).toBe(commandShell())
    expect(r.sandboxStatus).toBeUndefined()
  })

  test('on darwin, default → wraps via sandbox-exec', () => {
    if (process.platform !== 'darwin') return
    const r = resolveBashSpawn({ command: 'echo ok' }, { cwd: '/Users/dev/proj' })
    expect(r.program).toBe('/usr/bin/sandbox-exec')
    expect(r.args[0]).toBe('-p')
    expect(r.args[1]).toContain('(deny default)')
    expect(r.sandboxStatus?.enabled).toBe(true)
    expect(r.sandboxStatus?.filesystem_active).toBe(true)
  })

  test('on darwin, default → env carries HOME=<cwd>/.sandbox-home', () => {
    if (process.platform !== 'darwin') return
    const r = resolveBashSpawn({ command: 'echo ok' }, { cwd: '/Users/dev/proj' })
    const envMap = new Map(r.env ?? [])
    expect(envMap.get('HOME')).toBe('/Users/dev/proj/.sandbox-home')
  })

  test('command preserved verbatim through sandbox wrapper', () => {
    if (process.platform !== 'darwin') return
    const r = resolveBashSpawn({ command: 'echo "hello world"' }, { cwd: '/Users/dev/proj' })
    expect(r.args[r.args.length - 1]).toBe('echo "hello world"')
  })

  test('permissionMode = danger-full-access → bypass sandbox', () => {
    const r = resolveBashSpawn({ command: 'echo ok' }, { cwd: '/Users/dev/proj', permissionMode: 'danger-full-access' })
    expect(r.program).toBe(commandShell())
    expect(r.args).toEqual(['-c', 'echo ok'])
    expect(r.sandboxStatus).toBeUndefined()
  })

  test('permissionMode = workspace-write → sandbox still applies', () => {
    if (process.platform !== 'darwin') return
    const r = resolveBashSpawn({ command: 'echo ok' }, { cwd: '/Users/dev/proj', permissionMode: 'workspace-write' })
    expect(r.program).toBe('/usr/bin/sandbox-exec')
  })

  test('permissionMode = read-only → sandbox still applies', () => {
    if (process.platform !== 'darwin') return
    const r = resolveBashSpawn({ command: 'echo ok' }, { cwd: '/Users/dev/proj', permissionMode: 'read-only' })
    expect(r.program).toBe('/usr/bin/sandbox-exec')
  })
})

describe('the bash tool runs bash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchentra-shell-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const run = async (command: string): Promise<string> =>
    (await bashTool.execute({ command }, { sessionId: 's', cwd: dir, permissionMode: 'danger-full-access' })).content

  // A POSIX sh rejects or changes each of these.
  const withBash = test.skipIf(commandShell() !== 'bash')
  withBash('a glob in a redirection expands', async () => {
    writeFileSync(join(dir, 'weights.bin'), 'contents')
    expect(await run('cat <weights*')).toBe('contents')
  })

  withBash('echo leaves backslashes alone', async () => {
    expect(await run(String.raw`echo 'a\nb'`)).toBe('a\\nb\n')
  })

  withBash('process substitution works', async () => {
    expect(await run('cat <(echo one) <(echo two)')).toBe('one\ntwo\n')
  })

  test('background commands use the same shell', () => {
    const programs: string[] = []
    const supervisor = new ProcessSupervisor({
      spawn: ({ program }) => {
        programs.push(program)
        return { pid: 1, exited: Promise.resolve(0), kill: () => {}, stdout: null, stderr: null }
      },
      baseEnv: { PATH: process.env.PATH },
    })
    supervisor.start({ command: 'true', cwd: dir })
    expect(programs).toEqual([commandShell()])
  })

  test('falls back to sh where bash is not installed', () => {
    const path = process.env.PATH
    process.env.PATH = dir
    try {
      expect(resolveBashSpawn({ command: 'true' }, { cwd: dir, permissionMode: 'danger-full-access' }).program).toBe(
        'sh',
      )
    } finally {
      process.env.PATH = path
    }
  })
})
