import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { wrapBashCommand } from '../src/sandbox'
import { buildLinuxSandboxCommand, resetLinuxCapabilityCache } from '../src/sandbox/linux'
import { resolveRequest, resolveSandboxStatusForRequest } from '../src/sandbox/resolve'
import { defaultSandboxConfig } from '../src/sandbox/types'

const linuxLikeProbe = {
  namespaceSupported: () => true,
  containerEnvironment: () => ({ in_container: false, markers: [] }),
}

function statusFor(
  overrides: Parameters<typeof resolveRequest>[1],
  cwd = '/workspace',
): ReturnType<typeof resolveSandboxStatusForRequest> {
  return resolveSandboxStatusForRequest(resolveRequest(defaultSandboxConfig(), overrides), cwd, linuxLikeProbe)
}

describe('buildLinuxSandboxCommand', () => {
  test('disabled status → null', () => {
    const cmd = buildLinuxSandboxCommand('echo ok', '/workspace', {
      ...statusFor({}),
      enabled: false,
    })
    expect(cmd).toBeNull()
  })

  test('namespace inactive AND network inactive → null (nothing to wrap)', () => {
    const cmd = buildLinuxSandboxCommand('echo ok', '/workspace', {
      ...statusFor({}),
      namespace_active: false,
      network_active: false,
    })
    expect(cmd).toBeNull()
  })

  test('namespace active → returns unshare launcher', () => {
    const cmd = buildLinuxSandboxCommand('echo ok', '/workspace', statusFor({}))
    expect(cmd).not.toBeNull()
    expect(cmd?.program).toMatch(/^(\/usr)?\/bin\/unshare$/)
  })

  test('default args include --user --map-root-user --mount --ipc --pid --uts --fork', () => {
    const cmd = buildLinuxSandboxCommand('echo ok', '/workspace', statusFor({}))
    for (const flag of ['--user', '--map-root-user', '--mount', '--ipc', '--pid', '--uts', '--fork']) {
      expect(cmd?.args).toContain(flag)
    }
  })

  test('network active → --net flag added', () => {
    const cmd = buildLinuxSandboxCommand('echo ok', '/workspace', statusFor({ network_isolation: true }))
    expect(cmd?.args).toContain('--net')
  })

  test('network inactive → no --net flag', () => {
    const cmd = buildLinuxSandboxCommand('echo ok', '/workspace', statusFor({}))
    expect(cmd?.args).not.toContain('--net')
  })

  test('args end with sh -lc <command>', () => {
    const cmd = buildLinuxSandboxCommand('echo ok', '/workspace', statusFor({}))
    const a = cmd?.args ?? []
    expect(a[a.length - 3]).toBe('sh')
    expect(a[a.length - 2]).toBe('-lc')
    expect(a[a.length - 1]).toBe('echo ok')
  })

  test('env: HOME=<cwd>/.sandbox-home, TMPDIR=<cwd>/.sandbox-tmp', () => {
    const cmd = buildLinuxSandboxCommand('echo ok', '/workspace', statusFor({}))
    const envMap = new Map(cmd?.env ?? [])
    expect(envMap.get('HOME')).toBe('/workspace/.sandbox-home')
    expect(envMap.get('TMPDIR')).toBe('/workspace/.sandbox-tmp')
  })

  test('env: ORCHENTRA_SANDBOX_FILESYSTEM_MODE + ORCHENTRA_SANDBOX_ALLOWED_MOUNTS surfaced', () => {
    const cmd = buildLinuxSandboxCommand(
      'echo ok',
      '/workspace',
      statusFor({ filesystem_mode: 'allow-list', allowed_mounts: ['/var/lib/build', '/opt/cache'] }),
    )
    const envMap = new Map(cmd?.env ?? [])
    expect(envMap.get('ORCHENTRA_SANDBOX_FILESYSTEM_MODE')).toBe('allow-list')
    expect(envMap.get('ORCHENTRA_SANDBOX_ALLOWED_MOUNTS')).toBe('/var/lib/build:/opt/cache')
  })

  test('env: PATH passed through', () => {
    const cmd = buildLinuxSandboxCommand('echo ok', '/workspace', statusFor({}))
    const envMap = new Map(cmd?.env ?? [])
    expect(envMap.get('PATH')).toBe(process.env.PATH ?? '')
  })
})

describe('buildLinuxSandboxCommand with the Landlock helper', () => {
  const helper = '/opt/orchentra-sandbox'
  const landlocked = { ...statusFor({ allowed_mounts: ['../shared'] }), filesystem_active: true }

  test('no namespace → the helper runs the shell directly', () => {
    const cmd = buildLinuxSandboxCommand('echo ok', '/workspace', { ...landlocked, namespace_active: false }, helper)
    expect(cmd?.program).toBe(helper)
    expect(cmd?.args.slice(0, 4)).toEqual(['--ro', '/', '--rw', '/workspace'])
    expect(cmd?.args.slice(-4)).toEqual(['--', 'sh', '-lc', 'echo ok'])
  })

  test('writable paths are absolute and cover temp, shared memory and configured mounts', () => {
    const args = buildLinuxSandboxCommand('echo ok', '/workspace', landlocked, helper)?.args ?? []
    const writable = args.filter((_, i) => args[i - 1] === '--rw')
    expect(writable).toEqual(expect.arrayContaining(['/tmp', '/var/tmp', '/dev/shm', '/shared']))
    expect(writable.every((path) => path.startsWith('/') && !path.includes('..'))).toBe(true)
    expect(writable).not.toContain('/')
  })

  test('namespace active → unshare wraps the helper, not the other way round', () => {
    const cmd = buildLinuxSandboxCommand('echo ok', '/workspace', landlocked, helper)
    expect(cmd?.program).toMatch(/^(\/usr)?\/bin\/unshare$/)
    expect(cmd?.args.indexOf(helper)).toBe((cmd?.args.indexOf('--fork') ?? -2) + 1)
  })

  test('filesystem_mode off → helper is not used', () => {
    const cmd = buildLinuxSandboxCommand('echo ok', '/workspace', { ...landlocked, filesystem_active: false }, helper)
    expect(cmd?.args).not.toContain(helper)
  })
})

describe('Landlock helper discovery', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const saved = process.env.ORCHENTRA_SANDBOX_BIN
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orchentra-helper-'))
    Object.defineProperty(process, 'platform', { value: 'linux' })
    resetLinuxCapabilityCache()
  })
  afterEach(() => {
    Object.defineProperty(process, 'platform', platform)
    if (saved === undefined) delete process.env.ORCHENTRA_SANDBOX_BIN
    else process.env.ORCHENTRA_SANDBOX_BIN = saved
    resetLinuxCapabilityCache()
    rmSync(dir, { recursive: true, force: true })
  })

  function fakeHelper(exitCode: number): string {
    const path = join(dir, 'orchentra-sandbox')
    writeFileSync(path, `#!/bin/sh\nexit ${exitCode}\n`, { mode: 0o755 })
    return path
  }

  function wrapWith(bin: string): NonNullable<ReturnType<typeof wrapBashCommand>> {
    process.env.ORCHENTRA_SANDBOX_BIN = bin
    return wrapBashCommand('echo ok', '/workspace', {
      config: defaultSandboxConfig(),
      overrides: { namespace_restrictions: false },
    })!
  }

  test('helper that proves enforcement → filesystem active and command wrapped', () => {
    const bin = fakeHelper(0)
    const { command, status } = wrapWith(bin)
    expect(status.filesystem_active).toBe(true)
    expect(status.active).toBe(true)
    expect(status.fallback_reason).toBeUndefined()
    expect(command?.program).toBe(bin)
  })

  test('trial run does not look its command up on PATH, where a sandboxed command could plant a failing one', () => {
    const bin = join(dir, 'orchentra-sandbox')
    const script = '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\ncase "$2" in /*) ;; *) exit 1 ;; esac\n'
    writeFileSync(bin, script, { mode: 0o755 })
    expect(wrapWith(bin).status.filesystem_active).toBe(true)
  })

  test.each([
    ['kernel without Landlock', () => fakeHelper(125)],
    ['missing binary', () => join(dir, 'missing')],
    ['relative path', () => relative(process.cwd(), fakeHelper(0))],
  ])('%s → filesystem inactive, says so, and is not wrapped', (_, bin) => {
    const { command, status } = wrapWith(bin())
    expect(status.filesystem_active).toBe(false)
    expect(status.active).toBe(false)
    expect(status.fallback_reason).toContain('filesystem isolation unavailable')
    expect(command).toBeNull()
  })
})
