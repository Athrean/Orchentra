import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { commandShell } from '../runtime/run-process'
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
  const args = [...argv, commandShell(), '-lc', command]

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

// Opens the workspace for reading and a new file for writing, using only shell builtins: anything looked
// up on PATH could be planted to fail. `command` makes a failed redirection an ordinary failure.
const WORKSPACE_ACCESS = 'command : < "$1" && { [ -z "$2" ] || command : > "$2/confined"; }'

const landlockByDevice = new Map<number, boolean>()
/**
 * Whether files on the filesystem holding `cwd` stay usable under Landlock. Some
 * mounts, such as directories Docker Desktop shares from the host, deny every
 * open even where the rules allow it.
 */
function landlockWorksOn(helper: string, cwd: string): boolean {
  let workspace: string
  let device: number
  try {
    // The helper ignores symlinks, which would look like a denial.
    workspace = realpathSync(cwd)
    device = statSync(workspace).dev
  } catch {
    return true
  }
  let works = landlockByDevice.get(device)
  if (works === undefined) {
    works = probeWorkspaceAccess(helper, workspace)
    landlockByDevice.set(device, works)
  }
  return works
}

function probeWorkspaceAccess(helper: string, cwd: string): boolean {
  let scratch = ''
  try {
    scratch = mkdtempSync(join(cwd, '.sandbox-probe-'))
  } catch {
    // Read-only workspace: only reads can be checked.
  }
  try {
    const args = ['--ro', '/', '--rw', cwd, '--', '/bin/sh', '-c', WORKSPACE_ACCESS, 'sh', cwd, scratch]
    const { status } = spawnSync(helper, args, { stdio: 'ignore' })
    // 125 and a missing status mean the check never ran, which says nothing about the filesystem.
    if (status === 0 || status === 125 || status === null) return true
    // Blame Landlock only if the same access works without it. Otherwise a sandboxed
    // command could turn the sandbox off by leaving the workspace unusable.
    readdirSync(cwd)
    if (scratch) writeFileSync(join(scratch, 'unconfined'), '')
    return false
  } catch {
    return true
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true })
  }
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
    filesystemSupported: (cwd) => {
      const helper = landlockHelper()
      return helper !== null && landlockWorksOn(helper, cwd)
    },
    filesystemFallbackReason: () =>
      landlockHelper() === null ? undefined : 'Landlock unsupported on workspace filesystem',
    containerEnvironment: () => detectContainerEnvironment(),
  }
}

export function resetLinuxCapabilityCache(): void {
  cachedNamespaceWorks = undefined
  cachedHelper = undefined
  landlockByDevice.clear()
}
