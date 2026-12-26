import type { PermissionMode } from '@orchentra/cli-core'

export type ValidationResult = { kind: 'allow' } | { kind: 'block'; reason: string } | { kind: 'warn'; message: string }

export type CommandIntent =
  | 'read_only'
  | 'write'
  | 'destructive'
  | 'network'
  | 'process_management'
  | 'package_management'
  | 'system_admin'
  | 'unknown'

export const WRITE_COMMANDS = [
  'cp',
  'mv',
  'rm',
  'mkdir',
  'rmdir',
  'touch',
  'chmod',
  'chown',
  'chgrp',
  'ln',
  'install',
  'tee',
  'truncate',
  'shred',
  'mkfifo',
  'mknod',
  'dd',
] as const

export const STATE_MODIFYING_COMMANDS = [
  'apt',
  'apt-get',
  'yum',
  'dnf',
  'pacman',
  'brew',
  'pip',
  'pip3',
  'npm',
  'yarn',
  'pnpm',
  'bun',
  'cargo',
  'gem',
  'go',
  'rustup',
  'docker',
  'systemctl',
  'service',
  'mount',
  'umount',
  'kill',
  'pkill',
  'killall',
  'reboot',
  'shutdown',
  'halt',
  'poweroff',
  'useradd',
  'userdel',
  'usermod',
  'groupadd',
  'groupdel',
  'crontab',
  'at',
] as const

export const WRITE_REDIRECTIONS = ['>', '>>', '>&'] as const

export const DESTRUCTIVE_PATTERNS: readonly (readonly [string, string])[] = [
  ['rm -rf /', 'Recursive forced deletion at root — this will destroy the system'],
  ['rm -rf ~', 'Recursive forced deletion of home directory'],
  ['rm -rf *', 'Recursive forced deletion of all files in current directory'],
  ['rm -rf .', 'Recursive forced deletion of current directory'],
  ['mkfs', 'Filesystem creation will destroy existing data on the device'],
  ['dd if=', 'Direct disk write — can overwrite partitions or devices'],
  ['> /dev/sd', 'Writing to raw disk device'],
  ['chmod -R 777', 'Recursively setting world-writable permissions'],
  ['chmod -R 000', 'Recursively removing all permissions'],
  [':(){ :|:& };:', 'Fork bomb — will crash the system'],
] as const

export const ALWAYS_DESTRUCTIVE_COMMANDS = ['shred', 'wipefs'] as const

export const GIT_READ_ONLY_SUBCOMMANDS = [
  'status',
  'log',
  'diff',
  'show',
  'branch',
  'tag',
  'stash',
  'remote',
  'fetch',
  'ls-files',
  'ls-tree',
  'cat-file',
  'rev-parse',
  'describe',
  'shortlog',
  'blame',
  'bisect',
  'reflog',
  'config',
] as const

export const SEMANTIC_READ_ONLY_COMMANDS = [
  'ls',
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'wc',
  'sort',
  'uniq',
  'grep',
  'egrep',
  'fgrep',
  'find',
  'which',
  'whereis',
  'whatis',
  'man',
  'info',
  'file',
  'stat',
  'du',
  'df',
  'free',
  'uptime',
  'uname',
  'hostname',
  'whoami',
  'id',
  'groups',
  'env',
  'printenv',
  'echo',
  'printf',
  'date',
  'cal',
  'bc',
  'expr',
  'test',
  'true',
  'false',
  'pwd',
  'tree',
  'diff',
  'cmp',
  'md5sum',
  'sha256sum',
  'sha1sum',
  'xxd',
  'od',
  'hexdump',
  'strings',
  'readlink',
  'realpath',
  'basename',
  'dirname',
  'seq',
  'yes',
  'tput',
  'column',
  'jq',
  'yq',
  'xargs',
  'tr',
  'cut',
  'paste',
  'awk',
  'sed',
] as const

export const NETWORK_COMMANDS = [
  'curl',
  'wget',
  'ssh',
  'scp',
  'rsync',
  'ftp',
  'sftp',
  'nc',
  'ncat',
  'telnet',
  'ping',
  'traceroute',
  'dig',
  'nslookup',
  'host',
  'whois',
  'ifconfig',
  'ip',
  'netstat',
  'ss',
  'nmap',
] as const

export const PROCESS_COMMANDS = [
  'kill',
  'pkill',
  'killall',
  'ps',
  'top',
  'htop',
  'bg',
  'fg',
  'jobs',
  'nohup',
  'disown',
  'wait',
  'nice',
  'renice',
] as const

export const PACKAGE_COMMANDS = [
  'apt',
  'apt-get',
  'yum',
  'dnf',
  'pacman',
  'brew',
  'pip',
  'pip3',
  'npm',
  'yarn',
  'pnpm',
  'bun',
  'cargo',
  'gem',
  'go',
  'rustup',
  'snap',
  'flatpak',
] as const

export const SYSTEM_ADMIN_COMMANDS = [
  'sudo',
  'su',
  'chroot',
  'mount',
  'umount',
  'fdisk',
  'parted',
  'lsblk',
  'blkid',
  'systemctl',
  'service',
  'journalctl',
  'dmesg',
  'modprobe',
  'insmod',
  'rmmod',
  'iptables',
  'ufw',
  'firewall-cmd',
  'sysctl',
  'crontab',
  'at',
  'useradd',
  'userdel',
  'usermod',
  'groupadd',
  'groupdel',
  'passwd',
  'visudo',
] as const

const SYSTEM_PATHS = ['/etc/', '/usr/', '/var/', '/boot/', '/sys/', '/proc/', '/dev/', '/sbin/', '/lib/', '/opt/']

export function extractFirstCommand(command: string): string {
  const trimmed = command.trim()
  let remaining = trimmed

  for (let i = 0; i < 10; i++) {
    const next = remaining.trimStart()
    const eqPos = next.indexOf('=')
    if (eqPos > 0) {
      const beforeEq = next.slice(0, eqPos)
      if (beforeEq.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(beforeEq)) {
        const afterEq = next.slice(eqPos + 1)
        const endOfValue = findEndOfValue(afterEq)
        if (endOfValue !== null) {
          remaining = afterEq.slice(endOfValue)
          continue
        }
        return ''
      }
    }
    break
  }

  return remaining.trimStart().split(/\s+/)[0] ?? ''
}

function findEndOfValue(s: string): number | null {
  const trimmed = s.trimStart()
  if (trimmed.length === 0) return null

  const first = trimmed[0]
  if (first === '"' || first === "'") {
    let i = 1
    while (i < trimmed.length) {
      if (trimmed[i] === first && (i === 0 || trimmed[i - 1] !== '\\')) {
        i++
        while (i < trimmed.length && !/\s/.test(trimmed[i])) i++
        return s.length - trimmed.length + i
      }
      i++
    }
    return null
  }

  const wsIdx = trimmed.search(/\s/)
  return wsIdx === -1 ? null : s.length - trimmed.length + wsIdx
}

function extractSudoInner(command: string): string {
  const parts = command.split(/\s+/)
  const sudoIdx = parts.indexOf('sudo')
  if (sudoIdx === -1) return ''

  const rest = parts.slice(sudoIdx + 1)
  for (const part of rest) {
    if (!part.startsWith('-')) {
      const offset = command.indexOf(part)
      return offset >= 0 ? command.slice(offset) : ''
    }
  }
  return ''
}

export function validateReadOnly(command: string, mode: PermissionMode): ValidationResult {
  if (mode !== 'read-only') return { kind: 'allow' }

  const firstCommand = extractFirstCommand(command)

  for (const writeCmd of WRITE_COMMANDS) {
    if (firstCommand === writeCmd) {
      return {
        kind: 'block',
        reason: `Command '${writeCmd}' modifies the filesystem and is not allowed in read-only mode`,
      }
    }
  }

  for (const stateCmd of STATE_MODIFYING_COMMANDS) {
    if (firstCommand === stateCmd) {
      return {
        kind: 'block',
        reason: `Command '${stateCmd}' modifies system state and is not allowed in read-only mode`,
      }
    }
  }

  if (firstCommand === 'sudo') {
    const inner = extractSudoInner(command)
    if (inner.length > 0) {
      const innerResult = validateReadOnly(inner, mode)
      if (innerResult.kind !== 'allow') return innerResult
    }
  }

  for (const redir of WRITE_REDIRECTIONS) {
    if (command.includes(redir)) {
      return {
        kind: 'block',
        reason: `Command contains write redirection '${redir}' which is not allowed in read-only mode`,
      }
    }
  }

  if (firstCommand === 'git') {
    return validateGitReadOnly(command)
  }

  return { kind: 'allow' }
}

function validateGitReadOnly(command: string): ValidationResult {
  const parts = command.split(/\s+/)
  const subcommand = parts.slice(1).find((p) => !p.startsWith('-'))

  if (subcommand && !GIT_READ_ONLY_SUBCOMMANDS.includes(subcommand as (typeof GIT_READ_ONLY_SUBCOMMANDS)[number])) {
    return {
      kind: 'block',
      reason: `Git subcommand '${subcommand}' modifies repository state and is not allowed in read-only mode`,
    }
  }

  return { kind: 'allow' }
}

export function checkDestructive(command: string): ValidationResult {
  for (const [pattern, warning] of DESTRUCTIVE_PATTERNS) {
    if (command.includes(pattern)) {
      return { kind: 'warn', message: `Destructive command detected: ${warning}` }
    }
  }

  const first = extractFirstCommand(command)
  for (const cmd of ALWAYS_DESTRUCTIVE_COMMANDS) {
    if (first === cmd) {
      return { kind: 'warn', message: `Command '${cmd}' is inherently destructive and may cause data loss` }
    }
  }

  if (command.includes('rm ') && command.includes('-r') && command.includes('-f')) {
    return { kind: 'warn', message: 'Recursive forced deletion detected — verify the target path is correct' }
  }

  return { kind: 'allow' }
}

function commandTargetsOutsideWorkspace(command: string): boolean {
  const first = extractFirstCommand(command)
  const isWriteCmd =
    WRITE_COMMANDS.includes(first as (typeof WRITE_COMMANDS)[number]) ||
    STATE_MODIFYING_COMMANDS.includes(first as (typeof STATE_MODIFYING_COMMANDS)[number])

  if (!isWriteCmd) return false

  for (const sysPath of SYSTEM_PATHS) {
    if (command.includes(sysPath)) return true
  }

  return false
}

export function validateMode(command: string, mode: PermissionMode): ValidationResult {
  if (mode === 'read-only') {
    return validateReadOnly(command, mode)
  }

  if (mode === 'workspace-write') {
    if (commandTargetsOutsideWorkspace(command)) {
      return {
        kind: 'warn',
        message: 'Command appears to target files outside the workspace — requires elevated permission',
      }
    }
    return { kind: 'allow' }
  }

  return { kind: 'allow' }
}

export function validateSed(command: string, mode: PermissionMode): ValidationResult {
  const first = extractFirstCommand(command)
  if (first !== 'sed') return { kind: 'allow' }

  if (mode === 'read-only' && command.includes(' -i')) {
    return { kind: 'block', reason: 'sed -i (in-place editing) is not allowed in read-only mode' }
  }

  return { kind: 'allow' }
}

export function validatePaths(command: string, workspace: string): ValidationResult {
  if (command.includes('../')) {
    if (!command.includes(workspace)) {
      return {
        kind: 'warn',
        message:
          "Command contains directory traversal pattern '../' — verify the target path resolves within the workspace",
      }
    }
  }

  if (command.includes('~/') || command.includes('$HOME')) {
    return { kind: 'warn', message: 'Command references home directory — verify it stays within the workspace scope' }
  }

  return { kind: 'allow' }
}

function classifyByFirstCommand(first: string, command: string): CommandIntent {
  if (SEMANTIC_READ_ONLY_COMMANDS.includes(first as (typeof SEMANTIC_READ_ONLY_COMMANDS)[number])) {
    if (first === 'sed' && command.includes(' -i')) return 'write'
    return 'read_only'
  }

  if (ALWAYS_DESTRUCTIVE_COMMANDS.includes(first as (typeof ALWAYS_DESTRUCTIVE_COMMANDS)[number]) || first === 'rm') {
    return 'destructive'
  }

  if (WRITE_COMMANDS.includes(first as (typeof WRITE_COMMANDS)[number])) return 'write'
  if (NETWORK_COMMANDS.includes(first as (typeof NETWORK_COMMANDS)[number])) return 'network'
  if (PROCESS_COMMANDS.includes(first as (typeof PROCESS_COMMANDS)[number])) return 'process_management'
  if (PACKAGE_COMMANDS.includes(first as (typeof PACKAGE_COMMANDS)[number])) return 'package_management'
  if (SYSTEM_ADMIN_COMMANDS.includes(first as (typeof SYSTEM_ADMIN_COMMANDS)[number])) return 'system_admin'

  if (first === 'git') {
    return classifyGitCommand(command)
  }

  return 'unknown'
}

function classifyGitCommand(command: string): CommandIntent {
  const parts = command.split(/\s+/)
  const subcommand = parts.slice(1).find((p) => !p.startsWith('-'))
  if (subcommand && GIT_READ_ONLY_SUBCOMMANDS.includes(subcommand as (typeof GIT_READ_ONLY_SUBCOMMANDS)[number])) {
    return 'read_only'
  }
  return 'write'
}

export function classifyCommand(command: string): CommandIntent {
  const first = extractFirstCommand(command)
  return classifyByFirstCommand(first, command)
}

/**
 * Conservative workspace-mutation detector for shell commands. Used by the
 * completion gate so pre-edit verification evidence is not accepted after a
 * mutating bash call. Read-only commands and common test runners return false.
 */
export function commandMutatesWorkspace(command: string): boolean {
  const { tokens, substitutions } = lexShellCommand(command)
  for (const inner of substitutions) {
    if (commandMutatesWorkspace(inner)) return true
  }
  return splitShellSegments(tokens).some((segment) => segmentMutatesWorkspace(segment))
}

interface ShellWordToken {
  readonly kind: 'word'
  readonly value: string
}

interface ShellOpToken {
  readonly kind: 'op'
  readonly value: string
}

interface ShellRedirectToken {
  readonly kind: 'redirect'
  readonly value: string
}

type ShellToken = ShellWordToken | ShellOpToken | ShellRedirectToken

function lexShellCommand(command: string): { tokens: ShellToken[]; substitutions: string[] } {
  const tokens: ShellToken[] = []
  const substitutions: string[] = []
  const pendingHeredocs: Array<{ delimiter: string; stripTabs: boolean }> = []
  let expectingHeredoc: { stripTabs: boolean } | null = null
  let i = 0
  const len = command.length

  const pushWord = (value: string): void => {
    if (expectingHeredoc) {
      if (value.length > 0) {
        pendingHeredocs.push({ delimiter: value, stripTabs: expectingHeredoc.stripTabs })
      }
      expectingHeredoc = null
    }
    tokens.push({ kind: 'word', value })
  }

  while (i < len) {
    const ch = command[i]!
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++
      continue
    }
    if (ch === '\n') {
      tokens.push({ kind: 'op', value: '\n' })
      i++
      if (pendingHeredocs.length > 0) i = skipHeredocBodies(command, i, pendingHeredocs)
      continue
    }
    if (ch === '#') {
      while (i < len && command[i] !== '\n') i++
      continue
    }
    if (ch === '&') {
      if (command[i + 1] === '&') {
        tokens.push({ kind: 'op', value: '&&' })
        i += 2
        continue
      }
      if (command[i + 1] === '>') {
        if (command[i + 2] === '>') {
          tokens.push({ kind: 'redirect', value: '&>>' })
          i += 3
        } else {
          tokens.push({ kind: 'redirect', value: '&>' })
          i += 2
        }
        continue
      }
      tokens.push({ kind: 'op', value: '&' })
      i++
      continue
    }
    if (ch === '|') {
      if (command[i + 1] === '|') {
        tokens.push({ kind: 'op', value: '||' })
        i += 2
        continue
      }
      if (command[i + 1] === '&') {
        tokens.push({ kind: 'op', value: '|&' })
        i += 2
        continue
      }
      tokens.push({ kind: 'op', value: '|' })
      i++
      continue
    }
    if (ch === ';') {
      if (command[i + 1] === ';') {
        tokens.push({ kind: 'op', value: ';;' })
        i += 2
        continue
      }
      tokens.push({ kind: 'op', value: ';' })
      i++
      continue
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ kind: 'op', value: ch })
      i++
      continue
    }
    if (/[0-9]/.test(ch)) {
      // File-descriptor prefix on a redirection (for example `2>/dev/null`).
      let j = i
      while (j < len && /[0-9]/.test(command[j]!)) j++
      if (j < len && (command[j] === '>' || command[j] === '<')) {
        i = j
        continue
      }
    }
    if (ch === '>' || ch === '<') {
      if (ch === '<' && command[i + 1] === '<' && command[i + 2] === '<') {
        // Here-string: feed a word on stdin; never mutates by itself.
        tokens.push({ kind: 'redirect', value: '<' })
        i += 3
        continue
      }
      let value = ch
      i++
      if (command[i] === ch && ch === '>') {
        value = '>>'
        i++
      } else if (command[i] === ch && ch === '<') {
        value = '<<'
        i++
        if (command[i] === '-') {
          value = '<<-'
          i++
        }
      } else if (ch === '>' && command[i] === '|') {
        value = '>|'
        i++
      } else if (command[i] === '&') {
        value = `${ch}&`
        i++
      }
      tokens.push({ kind: 'redirect', value })
      if (value === '<<' || value === '<<-') expectingHeredoc = { stripTabs: value === '<<-' }
      continue
    }

    let value = ''
    let started = false
    while (i < len) {
      const c = command[i]!
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') break
      if (c === ';' || c === '|' || c === '&' || c === '(' || c === ')' || c === '>' || c === '<') break
      if (c === '\\') {
        if (i + 1 < len) {
          value += command[i + 1]!
          started = true
          i += 2
        } else {
          i++
        }
        continue
      }
      if (c === "'") {
        started = true
        i++
        while (i < len && command[i] !== "'") {
          value += command[i]!
          i++
        }
        if (command[i] === "'") i++
        continue
      }
      if (c === '"') {
        started = true
        i++
        while (i < len && command[i] !== '"') {
          const dc = command[i]!
          if (dc === '\\' && i + 1 < len && ['$', '`', '"', '\\', '\n'].includes(command[i + 1]!)) {
            if (command[i + 1] !== '\n') value += command[i + 1]!
            i += 2
            continue
          }
          if (dc === '$' && command[i + 1] === '(') {
            const sub = readParenSubstitution(command, i + 2)
            substitutions.push(sub.inner)
            i = sub.next
            continue
          }
          if (dc === '`') {
            const sub = readBacktickSubstitution(command, i + 1)
            substitutions.push(sub.inner)
            i = sub.next
            continue
          }
          value += dc
          i++
        }
        if (command[i] === '"') i++
        continue
      }
      if (c === '$' && command[i + 1] === '(') {
        started = true
        const sub = readParenSubstitution(command, i + 2)
        substitutions.push(sub.inner)
        i = sub.next
        continue
      }
      if (c === '`') {
        started = true
        const sub = readBacktickSubstitution(command, i + 1)
        substitutions.push(sub.inner)
        i = sub.next
        continue
      }
      value += c
      started = true
      i++
    }
    if (started) pushWord(value)
  }

  return { tokens, substitutions }
}

function readParenSubstitution(command: string, start: number): { inner: string; next: number } {
  let depth = 1
  let i = start
  let quote: '"' | "'" | null = null
  while (i < command.length) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      i++
      continue
    }
    if (quote === '"') {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '"') quote = null
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      i++
      continue
    }
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '(') {
      depth++
      i++
      continue
    }
    if (ch === ')') {
      depth--
      if (depth === 0) return { inner: command.slice(start, i), next: i + 1 }
      i++
      continue
    }
    i++
  }
  return { inner: command.slice(start), next: command.length }
}

function readBacktickSubstitution(command: string, start: number): { inner: string; next: number } {
  let i = start
  let inner = ''
  while (i < command.length) {
    const ch = command[i]!
    if (ch === '\\' && i + 1 < command.length) {
      inner += command[i + 1]!
      i += 2
      continue
    }
    if (ch === '`') return { inner, next: i + 1 }
    inner += ch
    i++
  }
  return { inner, next: command.length }
}

function skipHeredocBodies(
  command: string,
  start: number,
  pending: Array<{ delimiter: string; stripTabs: boolean }>,
): number {
  let i = start
  for (const doc of pending) {
    while (i <= command.length) {
      let lineEnd = command.indexOf('\n', i)
      if (lineEnd === -1) lineEnd = command.length
      let line = command.slice(i, lineEnd)
      if (doc.stripTabs) line = line.replace(/^\t+/, '')
      i = lineEnd < command.length ? lineEnd + 1 : command.length
      if (line === doc.delimiter || lineEnd === command.length) break
    }
  }
  pending.length = 0
  return i
}

function splitShellSegments(tokens: readonly ShellToken[]): ShellToken[][] {
  const segments: ShellToken[][] = []
  let current: ShellToken[] = []
  const flush = (): void => {
    if (current.length > 0) segments.push(current)
    current = []
  }
  for (const token of tokens) {
    if (token.kind === 'op') {
      flush()
      continue
    }
    current.push(token)
  }
  flush()
  return segments
}

function segmentMutatesWorkspace(tokens: readonly ShellToken[]): boolean {
  const words: string[] = []
  let i = 0
  while (i < tokens.length) {
    const token = tokens[i]!
    if (token.kind === 'redirect') {
      const targetToken = tokens[i + 1]
      const target = targetToken?.kind === 'word' ? targetToken.value : ''
      if (redirectMutatesWorkspace(token.value, target)) return true
      i += targetToken?.kind === 'word' ? 2 : 1
      continue
    }
    if (token.kind === 'word' && token.value.length > 0) words.push(token.value)
    i++
  }
  if (words.length === 0) return false
  return wordsMutateWorkspace(words)
}

function redirectMutatesWorkspace(operator: string, target: string): boolean {
  if (operator === '<' || operator === '<<' || operator === '<<-') return false
  const value = target.trim()
  if (value === '/dev/null' || value === '/dev/stdout' || value === '/dev/stderr') return false
  if (operator === '<&') return false
  if (operator === '>&') return !/^(?:\d+|-)$/.test(value)
  return true
}

const SHELL_COMMANDS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'])
const SHELL_PREFIX_KEYWORDS = new Set([
  '!',
  '{',
  '}',
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'do',
  'done',
  'while',
  'until',
])
const READ_ONLY_BASE_COMMANDS = new Set<string>([
  ...SEMANTIC_READ_ONLY_COMMANDS.filter((cmd) => !['env', 'xargs', 'sed', 'find', 'sort', 'uniq', 'awk'].includes(cmd)),
  'rg',
  'fd',
  'bat',
  'sleep',
  'test',
  '[',
  ':',
  'cd',
  'pushd',
  'popd',
  'export',
  'unset',
  'set',
])
const TEST_RUNNER_COMMANDS = new Set([
  'pytest',
  'jest',
  'vitest',
  'mocha',
  'ava',
  'tap',
  'rspec',
  'phpunit',
  'bun-test',
])
const SUDO_LONG_VALUE_FLAGS = new Set([
  '--user',
  '--group',
  '--host',
  '--prompt',
  '--close-from',
  '--role',
  '--type',
  '--command-timeout',
  '--chdir',
  '--other-user',
])
const ENV_LONG_VALUE_FLAGS = new Set(['--unset', '--chdir', '--argv0'])
const XARGS_LONG_VALUE_FLAGS = new Set([
  '--max-args',
  '--max-lines',
  '--max-procs',
  '--replace',
  '--delimiter',
  '--arg-file',
  '--eof',
  '--max-chars',
  '--process-slot-var',
])
const NPX_LONG_VALUE_FLAGS = new Set(['--package', '--call', '--cache', '--userconfig', '--node-options', '--prefix'])

function isAssignment(word: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)
}

function commandBasename(word: string): string {
  const slash = word.lastIndexOf('/')
  return slash >= 0 ? word.slice(slash + 1) : word
}

function skipOptionArgs(
  args: readonly string[],
  longValueFlags: ReadonlySet<string> = new Set(),
  shortValueChars = '',
): string[] {
  let i = 0
  while (i < args.length) {
    const arg = args[i]!
    if (arg === '--') {
      i++
      break
    }
    if (arg === '-' || !arg.startsWith('-')) break
    if (arg.startsWith('--')) {
      i += !arg.includes('=') && longValueFlags.has(arg) ? 2 : 1
      continue
    }
    let consumesNext = false
    for (let j = 1; j < arg.length; j++) {
      const ch = arg[j]!
      if (shortValueChars.includes(ch)) {
        if (j === arg.length - 1) consumesNext = true
        break
      }
    }
    i += consumesNext ? 2 : 1
  }
  return args.slice(i)
}

function firstPositional(
  args: readonly string[],
  longValueFlags: ReadonlySet<string> = new Set(),
  shortValueChars = '',
): { value: string; rest: readonly string[] } | null {
  let i = 0
  while (i < args.length) {
    const arg = args[i]!
    if (arg === '--') {
      i++
      break
    }
    if (!arg.startsWith('-') || arg === '-') return { value: arg, rest: args.slice(i + 1) }
    if (arg.startsWith('--')) {
      i += !arg.includes('=') && longValueFlags.has(arg) ? 2 : 1
      continue
    }
    let consumesNext = false
    for (let j = 1; j < arg.length; j++) {
      const ch = arg[j]!
      if (shortValueChars.includes(ch)) {
        if (j === arg.length - 1) consumesNext = true
        break
      }
    }
    i += consumesNext ? 2 : 1
  }
  if (i >= args.length) return null
  return { value: args[i]!, rest: args.slice(i + 1) }
}

function positionals(
  args: readonly string[],
  longValueFlags: ReadonlySet<string> = new Set(),
  shortValueChars = '',
): string[] {
  const out: string[] = []
  let i = 0
  while (i < args.length) {
    const arg = args[i]!
    if (arg === '--') {
      out.push(...args.slice(i + 1))
      break
    }
    if (!arg.startsWith('-') || arg === '-') {
      out.push(arg)
      i++
      continue
    }
    if (arg.startsWith('--')) {
      i += !arg.includes('=') && longValueFlags.has(arg) ? 2 : 1
      continue
    }
    let consumesNext = false
    for (let j = 1; j < arg.length; j++) {
      const ch = arg[j]!
      if (shortValueChars.includes(ch)) {
        if (j === arg.length - 1) consumesNext = true
        break
      }
    }
    i += consumesNext ? 2 : 1
  }
  return out
}

function shellInlineScript(args: readonly string[]): string | null {
  let i = 0
  while (i < args.length) {
    const arg = args[i]!
    if (arg === '--' || arg === '-') return null
    if (arg === '-o' || arg === '+o') {
      i += 2
      continue
    }
    if (arg.startsWith('--')) {
      i++
      continue
    }
    if (arg.startsWith('-')) {
      if (arg.slice(1).includes('c')) return args[i + 1] ?? ''
      i++
      continue
    }
    return null
  }
  return null
}

/**
 * `env -S 'cmd args'` splits the string into words and puts them back in front
 * of the remaining arguments, where they may be further env options. Returns
 * null when there is no split-string option left to expand.
 */
function expandEnvSplitString(args: readonly string[]): string[] | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--' || arg === '-' || !arg.startsWith('-')) return null
    // GNU accepts any unambiguous prefix of a long option.
    const split = /^--s[^=]*(?:=([\s\S]*))?$/.exec(arg) ?? /^-[^-uCPaS]*S([\s\S]+)?$/.exec(arg)
    if (split) {
      const inline = split[1]
      const text = inline ?? args[i + 1] ?? ''
      // Shell operators are plain text to env, so every token is a word.
      const words = lexShellCommand(text).tokens.map((token) => token.value)
      return [...args.slice(0, i), ...words, ...args.slice(i + (inline === undefined ? 2 : 1))]
    }
    if (ENV_LONG_VALUE_FLAGS.has(arg) || /^-[^-uCPa]*[uCPa]$/.test(arg)) i++
  }
  return null
}

function wordsMutateWorkspace(initialWords: readonly string[]): boolean {
  let words = [...initialWords]
  for (let depth = 0; depth < 12; depth++) {
    while (words.length > 0 && isAssignment(words[0]!)) words.shift()
    while (words.length > 0 && SHELL_PREFIX_KEYWORDS.has(words[0]!)) words.shift()
    if (words.length === 0) return false
    const base = commandBasename(words[0]!)
    if (SHELL_COMMANDS.has(base)) {
      const inner = shellInlineScript(words.slice(1))
      if (inner !== null) return commandMutatesWorkspace(inner)
      // A shell reading/running a script or interactive session can do anything.
      return true
    }
    if (base === 'command') {
      const args = words.slice(1)
      const rest = skipOptionArgs(args)
      // Only `command`'s own leading options count; `command cp -v` runs cp.
      const flags = args.slice(0, args.length - rest.length)
      if (flags.some((flag) => /^-[^-]*[vV]/.test(flag))) return false
      if (rest.length === 0) return false
      words = rest
      continue
    }
    if (base === 'sudo') {
      const rest = skipOptionArgs(words.slice(1), SUDO_LONG_VALUE_FLAGS, 'ughpCrTU')
      if (rest.length === 0) return false
      words = rest
      continue
    }
    if (base === 'env') {
      const expanded = expandEnvSplitString(words.slice(1))
      if (expanded) {
        words = ['env', ...expanded]
        continue
      }
      const rest = skipOptionArgs(words.slice(1), ENV_LONG_VALUE_FLAGS, 'uCPa')
      while (rest.length > 0 && (isAssignment(rest[0]!) || rest[0] === '-')) rest.shift()
      if (rest.length === 0) return false
      words = rest
      continue
    }
    if (base === 'exec') {
      const rest = skipOptionArgs(words.slice(1), new Set(['--name']), 'a')
      if (rest.length === 0) return false
      words = rest
      continue
    }
    if (base === 'nohup' || base === 'setsid' || base === 'builtin') {
      const rest = skipOptionArgs(words.slice(1))
      if (rest.length === 0) return false
      words = rest
      continue
    }
    if (base === 'time') {
      const rest = skipOptionArgs(words.slice(1), new Set(['--format', '--output']), 'fo')
      if (rest.length === 0) return false
      words = rest
      continue
    }
    if (base === 'nice') {
      const rest = skipOptionArgs(words.slice(1), new Set(['--adjustment']), 'n')
      if (rest.length === 0) return false
      words = rest
      continue
    }
    if (base === 'timeout') {
      let rest = skipOptionArgs(words.slice(1), new Set(['--kill-after', '--signal']), 'ks')
      rest = rest.slice(1)
      if (rest.length === 0) return false
      words = rest
      continue
    }
    if (base === 'stdbuf') {
      const rest = skipOptionArgs(words.slice(1), new Set(['--input', '--output', '--error']), 'ioe')
      if (rest.length === 0) return false
      words = rest
      continue
    }
    if (base === 'xargs') {
      const rest = skipOptionArgs(words.slice(1), XARGS_LONG_VALUE_FLAGS, 'nLPsdEaI')
      // Bare `xargs` defaults to echo, which is read-only.
      if (rest.length === 0) return false
      words = rest
      continue
    }
    if (base === 'npx' || base === 'bunx' || base === 'pnpx') {
      const rest = skipOptionArgs(words.slice(1), NPX_LONG_VALUE_FLAGS, 'pc')
      if (rest.length === 0) return false
      words = rest
      continue
    }
    if (
      (base === 'bun' && words[1] === 'x') ||
      ((base === 'pnpm' || base === 'yarn' || base === 'npm') && (words[1] === 'exec' || words[1] === 'dlx'))
    ) {
      let rest = words.slice(2)
      rest = skipOptionArgs(rest, new Set(['--package']), 'p')
      if (rest.length === 0) return false
      words = rest
      continue
    }
    return commandWithArgsMutates(base, words.slice(1))
  }
  return true
}

function commandWithArgsMutates(base: string, args: readonly string[]): boolean {
  if (base === 'sed') {
    return args.some((arg) => arg === '--in-place' || arg.startsWith('--in-place=') || /^-[A-Za-z]*i/.test(arg))
  }
  if (base === 'find') {
    return args.some((arg) => ['-delete', '-exec', '-execdir', '-ok', '-okdir'].includes(arg))
  }
  if (base === 'sort') return args.some((arg) => arg === '-o' || arg.startsWith('--output'))
  if (base === 'uniq') {
    return (
      positionals(args, new Set(['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars']), 'fsw').length > 1
    )
  }
  if (base === 'yq') return args.some((arg) => arg === '-i' || arg === '--in-place')
  if (base === 'date') return args.some((arg) => arg === '-s' || arg === '--set' || arg.startsWith('--set='))
  if (base === 'awk' || base === 'gawk' || base === 'mawk') return false
  if (base === 'git') return gitMutatesWorkspace(args)
  if (base === 'curl') return curlMutatesWorkspace(args)
  if (base === 'wget') return true
  if (base === 'prettier') return prettierMutatesWorkspace(args)
  if (base === 'eslint') return hasFixFlag(args) || hasOutputFlag(args)
  if (base === 'tsc') {
    if (args.some((arg) => arg === '--version' || arg === '--help')) return false
    return !args.includes('--noEmit')
  }
  if (base === 'ruff') {
    if (args.some((arg) => arg === '--version' || arg === '--help')) return false
    if (hasFixFlag(args) || hasOutputFlag(args) || args.some((arg) => arg.startsWith('--add-noqa'))) return true
    // Global options such as `--config x` can precede the subcommand.
    if (args.find((arg) => arg === 'check' || arg === 'format') === 'format')
      return !args.includes('--check') && !args.includes('--diff')
    return false
  }
  if (base === 'biome') {
    if (hasFixFlag(args)) return true
    const subcommand = args.find((arg) => !arg.startsWith('-'))
    if (
      subcommand === 'check' ||
      subcommand === 'lint' ||
      subcommand === 'ci' ||
      subcommand === 'format' ||
      args.includes('--version')
    ) {
      return false
    }
    return true
  }
  if (base === 'python' || base === 'python3') {
    if (args[0] === '-m') {
      const module = args[1]
      if (module === 'pytest' || module === 'unittest' || module === 'mypy') return false
      if (module === 'ruff') return commandWithArgsMutates('ruff', args.slice(2))
    }
    return true
  }
  if (base === 'node' || base === 'deno' || base === 'perl' || base === 'ruby') return true
  if (base === 'bun') return bunMutatesWorkspace(args)
  if (base === 'npm') return npmMutatesWorkspace(args)
  if (base === 'pnpm') return pnpmMutatesWorkspace(args)
  if (base === 'yarn') return yarnMutatesWorkspace(args)
  if (base === 'pip' || base === 'pip3') {
    const first = firstPositional(args)
    if (!first) return false
    if (['list', 'show', 'freeze', 'check', '--version'].includes(first.value)) return false
    return true
  }
  if (base === 'cargo') {
    if (args.some((arg) => arg === '--version' || arg === '-V')) return false
    const first = firstPositional(args, new Set(['--config', '--target-dir', '-C']), 'C')
    if (!first) return false
    if (first.value === 'test' || first.value === 'check' || first.value === 'clippy') {
      return hasFixFlag(args)
    }
    if (first.value === 'fmt') return !first.rest.includes('--check')
    if (first.value === 'metadata' || first.value === 'search') return false
    return true
  }
  if (base === 'go') {
    const first = firstPositional(args, new Set(['-C']), 'C')
    if (!first) return false
    return !['test', 'vet', 'version', 'env', 'list', 'doc'].includes(first.value)
  }
  if (TEST_RUNNER_COMMANDS.has(base)) return false
  if (READ_ONLY_BASE_COMMANDS.has(base)) return false
  // Default-mutating: unknown commands are assumed able to change the workspace.
  return true
}

/** Flags that make a linter or formatter rewrite files. */
function hasFixFlag(args: readonly string[]): boolean {
  return args.some((arg) =>
    /^--(?:fix|fix-only|unsafe-fixes|write|apply|apply-unsafe)(?:=(?!false$)[\s\S]*)?$/.test(arg),
  )
}

function hasOutputFlag(args: readonly string[]): boolean {
  return args.some((arg) => /^(?:-o|--output-file(?:=|$))/.test(arg))
}

function hasMutationFlag(args: readonly string[]): boolean {
  return hasFixFlag(args) || args.some((arg) => arg === '-w' || arg === '--update-snapshots' || arg === '-u')
}

function isReadOnlyScriptName(name: string | undefined): boolean {
  if (!name) return false
  // `lint:fix`, `format:write`, `test:update` rewrite files despite the prefix.
  if (/:(?:fix|write|update)(?:$|:)/.test(name)) return false
  return /^(?:test|typecheck|type-check|lint|check|format:check)(?::.*)?$/.test(name) || name.startsWith('test:')
}

function bunMutatesWorkspace(args: readonly string[]): boolean {
  const first = firstPositional(args, new Set(['--cwd', '--filter', '--config']), 'c')
  if (!first) return false
  if (first.value === 'test') return hasMutationFlag(first.rest)
  if (first.value === 'run' || first.value === 'run-script') {
    const script = firstPositional(first.rest)
    if (!script) return false
    if (hasMutationFlag(first.rest)) return true
    return !isReadOnlyScriptName(script.value)
  }
  if (first.value === 'x') {
    const rest = skipOptionArgs(first.rest, new Set(['--package']), 'p')
    if (rest.length === 0) return false
    return wordsMutateWorkspace(rest)
  }
  if (first.value === 'help' || first.value === '--version') return false
  return true
}

function npmMutatesWorkspace(args: readonly string[]): boolean {
  const first = firstPositional(args, new Set(['--registry', '--prefix', '--workspace', '--cwd']), 'C')
  if (!first) return false
  const subcommand = first.value
  if (
    ['test', 't', 'ls', 'list', 'view', 'info', 'show', 'outdated', 'why', 'explain', 'search', 'help'].includes(
      subcommand,
    )
  ) {
    return hasFixFlag(first.rest)
  }
  if (subcommand === 'audit') return first.rest.some((arg) => arg === 'fix' || arg === '--fix')
  if (subcommand === 'run' || subcommand === 'run-script') {
    const script = firstPositional(first.rest)
    if (!script) return false
    if (hasMutationFlag(first.rest)) return true
    return !isReadOnlyScriptName(script.value)
  }
  return true
}

function pnpmMutatesWorkspace(args: readonly string[]): boolean {
  const first = firstPositional(args, new Set(['--dir', '--filter', '--config']), 'C')
  if (!first) return false
  if (['test', 't', 'list', 'ls', 'why', 'info', 'outdated', 'help'].includes(first.value))
    return hasFixFlag(first.rest)
  if (first.value === 'run' || first.value === 'run-script') {
    const script = firstPositional(first.rest)
    if (!script) return false
    if (hasMutationFlag(first.rest)) return true
    return !isReadOnlyScriptName(script.value)
  }
  return true
}

function yarnMutatesWorkspace(args: readonly string[]): boolean {
  const first = firstPositional(args, new Set(['--cwd']), '')
  if (!first) return false
  if (['test', 'check', 'lint', 'list', 'why', 'info', 'help'].includes(first.value)) return hasFixFlag(first.rest)
  if (first.value === 'run') {
    const script = firstPositional(first.rest)
    if (!script) return false
    if (hasMutationFlag(first.rest)) return true
    return !isReadOnlyScriptName(script.value)
  }
  return true
}

function curlMutatesWorkspace(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      arg === '--output' ||
      arg.startsWith('--output=') ||
      arg === '--remote-name' ||
      arg === '--remote-name-all' ||
      /^-[A-Za-z]*[oO]/.test(arg),
  )
}

function prettierMutatesWorkspace(args: readonly string[]): boolean {
  if (args.some((arg) => arg === '--write' || arg === '-w')) return true
  if (args.some((arg) => arg === '--check' || arg === '-c' || arg === '--list-different' || arg === '-l')) {
    return false
  }
  if (args.some((arg) => arg === '--version' || arg === '-v' || arg === '--help' || arg === '-h')) return false
  // A formatter invoked without an explicit read-only mode is treated as
  // potentially rewriting files.
  return true
}

function gitSubcommand(args: readonly string[]): { subcommand?: string; rest: string[] } {
  let i = 0
  while (i < args.length) {
    const arg = args[i]!
    if (
      arg === '-C' ||
      arg === '-c' ||
      arg === '--git-dir' ||
      arg === '--work-tree' ||
      arg === '--namespace' ||
      arg === '--exec-path'
    ) {
      i += 2
      continue
    }
    if (
      arg.startsWith('--git-dir=') ||
      arg.startsWith('--work-tree=') ||
      arg.startsWith('--namespace=') ||
      arg.startsWith('--exec-path=') ||
      /^-[Cc].+/.test(arg)
    ) {
      i++
      continue
    }
    if (arg.startsWith('-')) {
      i++
      continue
    }
    return { subcommand: arg, rest: args.slice(i + 1) }
  }
  return { rest: [] }
}

function gitMutatesWorkspace(args: readonly string[]): boolean {
  const { subcommand, rest } = gitSubcommand(args)
  if (!subcommand) return false
  if (!GIT_READ_ONLY_SUBCOMMANDS.includes(subcommand as (typeof GIT_READ_ONLY_SUBCOMMANDS)[number])) {
    return true
  }
  if (subcommand === 'stash') {
    const action = firstPositional(rest)?.value
    return !(action === 'list' || action === 'show')
  }
  if (subcommand === 'branch') {
    if (
      rest.some(
        (arg) =>
          [
            '-d',
            '-D',
            '-m',
            '-M',
            '-c',
            '-C',
            '-u',
            '--delete',
            '--move',
            '--copy',
            '--create',
            '--set-upstream-to',
            '--unset-upstream',
            '--edit-description',
          ].includes(arg) ||
          arg.startsWith('--set-upstream-to=') ||
          arg.startsWith('--delete=') ||
          arg.startsWith('--move=') ||
          arg.startsWith('--copy='),
      )
    ) {
      return true
    }
    return (
      positionals(rest, new Set(['--contains', '--merged', '--no-merged', '--points-at', '--format', '--sort']), '')
        .length > 0
    )
  }
  if (subcommand === 'tag') {
    if (rest.some((arg) => ['-d', '--delete', '-a', '--annotate', '-s', '--sign', '-m', '--message'].includes(arg))) {
      return true
    }
    return positionals(rest, new Set(['--contains', '--points-at', '--format', '--sort']), '').length > 0
  }
  if (subcommand === 'remote') {
    const positional = positionals(rest, new Set(['--format']), '')
    if (positional.length === 0) return rest.includes('prune') || rest.includes('update')
    return !['show', 'get-url'].includes(positional[0]!)
  }
  if (subcommand === 'config') {
    if (rest.some((arg) => ['--list', '-l', '--get', '--get-all', '--get-regexp', '--get-urlmatch'].includes(arg))) {
      return false
    }
    if (
      rest.some((arg) => arg === '--unset' || arg === '--unset-all' || arg === '--add' || arg.startsWith('--unset'))
    ) {
      return true
    }
    const positional = positionals(rest, new Set(['--file', '-f', '--type', '--default']), 'f')
    return positional.length >= 2
  }
  return false
}

export function validateCommand(command: string, mode: PermissionMode, workspace: string): ValidationResult {
  const modeResult = validateMode(command, mode)
  if (modeResult.kind !== 'allow') return modeResult

  const sedResult = validateSed(command, mode)
  if (sedResult.kind !== 'allow') return sedResult

  const destructiveResult = checkDestructive(command)
  if (destructiveResult.kind !== 'allow') return destructiveResult

  return validatePaths(command, workspace)
}
