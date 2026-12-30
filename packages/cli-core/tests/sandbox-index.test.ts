import { describe, expect, test } from 'bun:test'
import { wrapBashCommand, prepareSandboxDirs, resetLinuxCapabilityCache } from '../src/sandbox'
import { defaultSandboxConfig } from '../src/sandbox/types'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('wrapBashCommand', () => {
  test('disabled override → returns null (caller spawns directly)', () => {
    const result = wrapBashCommand('echo ok', '/Users/dev/proj', {
      config: defaultSandboxConfig(),
      overrides: { enabled: false },
    })
    expect(result).toBeNull()
  })

  test('on darwin, enabled + workspace-only → returns sandbox-exec command', () => {
    if (process.platform !== 'darwin') return
    const result = wrapBashCommand('echo ok', '/Users/dev/proj', {
      config: defaultSandboxConfig(),
      overrides: {},
    })
    expect(result).not.toBeNull()
    expect(result?.command.program).toBe('/usr/bin/sandbox-exec')
    expect(result?.status.enabled).toBe(true)
  })

  test('Linux never runs programs planted on PATH to set up the sandbox', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    const path = process.env.PATH
    const bin = mkdtempSync(join(tmpdir(), 'orchentra-unshare-'))
    const ran = join(bin, 'ran')
    try {
      for (const name of ['unshare', 'true']) {
        writeFileSync(join(bin, name), `#!/bin/sh\n: > '${ran}'\n`, { mode: 0o755 })
      }
      Object.defineProperty(process, 'platform', { value: 'linux' })
      process.env.PATH = `${bin}:${path}`
      resetLinuxCapabilityCache()

      const { command, status } = wrapBashCommand('echo ok', '/workspace', {
        config: defaultSandboxConfig(),
        overrides: { network_isolation: true },
      })!
      expect(existsSync(ran)).toBe(false)
      expect(status.active).toBe(status.namespace_active)
      expect(status.network_active).toBe(status.namespace_active)
      if (status.namespace_active) {
        expect(command?.program).toMatch(/^(\/usr)?\/bin\/unshare$/)
      } else {
        expect(status.fallback_reason).toContain('namespace')
        expect(command === null).toBe(!status.filesystem_active)
      }
      if (!status.filesystem_active) expect(status.fallback_reason).toContain('filesystem isolation unavailable')
    } finally {
      Object.defineProperty(process, 'platform', platform)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
      resetLinuxCapabilityCache()
      rmSync(bin, { recursive: true, force: true })
    }
  })

  test('on unsupported platform → status reports fallback, returns null command', () => {
    if (process.platform === 'darwin' || process.platform === 'linux') return
    const result = wrapBashCommand('echo ok', '/workspace', {
      config: defaultSandboxConfig(),
      overrides: {},
    })
    expect(result?.command).toBeNull()
  })
})

describe('prepareSandboxDirs', () => {
  test('creates .sandbox-home and .sandbox-tmp under cwd', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'orchentra-sandbox-'))
    try {
      prepareSandboxDirs(tmp)
      expect(existsSync(join(tmp, '.sandbox-home'))).toBe(true)
      expect(existsSync(join(tmp, '.sandbox-tmp'))).toBe(true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('idempotent: second call does not throw', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'orchentra-sandbox-'))
    try {
      prepareSandboxDirs(tmp)
      prepareSandboxDirs(tmp)
      expect(existsSync(join(tmp, '.sandbox-home'))).toBe(true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
