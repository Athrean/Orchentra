import { existsSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { detectContainerEnvironment } from './container'
import { writableSubpaths } from './macos-profile'
import type { SandboxCapabilityProbe } from './resolve'
import type { SandboxCommand, SandboxStatus } from './types'

// Programs that run before confinement must not be looked up on PATH: it can include
// directories a sandboxed command may write to, such as ~/.cargo/bin.
const UNSHARE = ['/usr/bin/unshare', '/bin/unshare'].find((path) => existsSync(path)) ?? '/usr/bin/unshare'
const NO_OP = ['/bin/sh', '-c', ':']

export function buildLinuxSandboxCommand(
  command: string,
  cwd: string,
  status: SandboxStatus,
  helper: string | null = landlockHelper(),
): SandboxCommand | null {
  if (!status.enabled) return null

  const argv: string[] = []
  if (status.namespace_active || status.network_active) {
    argv.push(UNSHARE, '--user', '--map-root-user', '--mount', '--ipc', '--pid', '--uts', '--fork')
    if (status.network_active) argv.push('--net')
  }
  // Innermost, because Landlock forbids the mounts `unshare` performs.
  if (status.filesystem_active && helper) argv.push(helper, ...landlockArgs(cwd, status), '--')
  const program = argv.shift()
  if (!program) return null
  const args = [...argv, 'sh', '-lc', command]

  const cwdNorm = cwd.replace(/\/+$/, '')
  const env: Array<readonly [string, string]> = [
    ['HOME', `${cwdNorm}/.sandbox-home`],
    ['TMPDIR', `${cwdNorm}/.sandbox-tmp`],
    ['ORCHENTRA_SANDBOX_FILESYSTEM_MODE', status.filesystem_mode],
    ['ORCHENTRA_SANDBOX_ALLOWED_MOUNTS', status.allowed_mounts.join(':')],
  ]
  if (process.env.PATH !== undefined) env.push(['PATH', process.env.PATH])

  return { program, args, env }
}

/** Same policy as the macOS profile: read anything, write only to the workspace, temp and cache directories. */
function landlockArgs(cwd: string, status: SandboxStatus): string[] {
  const writable = [...writableSubpaths(cwd, status), '/dev/shm']
  return ['--ro', '/', ...writable.flatMap((path) => ['--rw', resolve(cwd, path)])]
}

let cachedHelper: string | null | undefined
/**
 * Path of a helper that can really confine writes on this kernel, else null.
 * Keep the binary outside every writable directory, or a sandboxed command
 * could replace it.
 */
function landlockHelper(): string | null {
  if (cachedHelper !== undefined) return cachedHelper
  cachedHelper = null
  if (process.platform !== 'linux') return null
  const path = process.env.ORCHENTRA_SANDBOX_BIN || join(dirname(process.execPath), 'orchentra-sandbox')
  // The helper refuses to run its command unless Landlock is enforced, so a clean exit is the proof.
  if (isAbsolute(path) && spawnSync(path, ['--ro', '/', '--', ...NO_OP], { stdio: 'ignore' }).status === 0) {
    cachedHelper = path
  }
  return cachedHelper
}

let cachedNamespaceWorks: boolean | undefined
function unshareUserNamespaceWorks(): boolean {
  if (cachedNamespaceWorks !== undefined) return cachedNamespaceWorks
  cachedNamespaceWorks =
    process.platform === 'linux' &&
    spawnSync(UNSHARE, ['--user', '--map-root-user', ...NO_OP], { stdio: 'ignore' }).status === 0
  return cachedNamespaceWorks
}

export function linuxCapabilityProbe(): SandboxCapabilityProbe {
  return {
    namespaceSupported: () => unshareUserNamespaceWorks(),
    // Only Landlock restricts writes; the mount namespace inherits the host mounts as they are.
    filesystemSupported: () => landlockHelper() !== null,
    containerEnvironment: () => detectContainerEnvironment(),
  }
}

export function resetLinuxCapabilityCache(): void {
  cachedNamespaceWorks = undefined
  cachedHelper = undefined
}
