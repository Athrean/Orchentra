import { commandTokens } from './classifier'
import { scanShell } from './shell-substitution'

/**
 * Tighter "is this bash command safe to auto-allow without prompting" check.
 *
 * Deliberately stricter than the read-only-mode gate in cli-tools'
 * bash-validation: runners like `git`, `cargo`, `python`, `node` whose second
 * token can mutate state are excluded here, because a looser predicate is
 * only appropriate for users who explicitly opted into read-only mode — NOT
 * for unconditional auto-allow.
 *
 * Rule: first token must be in PURE_READ. For `git`/`gh` the second token
 * must be in the per-tool sub-verb whitelist. Output redirects and in-place
 * editing always require a prompt. Every command in a chain or substitution
 * must pass the same rule.
 */
const PURE_READ = new Set([
  'cat',
  'head',
  'tail',
  'wc',
  'ls',
  'find',
  'grep',
  'rg',
  'sed',
  'echo',
  'printf',
  'which',
  'where',
  'whoami',
  'pwd',
  'env',
  'printenv',
  'date',
  'cal',
  'df',
  'du',
  'free',
  'uptime',
  'uname',
  'file',
  'stat',
  'diff',
  'sort',
  'uniq',
  'tr',
  'cut',
  'paste',
  'test',
  'true',
  'false',
  'type',
  'readlink',
  'realpath',
  'basename',
  'dirname',
  'sha256sum',
  'md5sum',
  'b3sum',
  'hexdump',
  'od',
  'strings',
  'tree',
  'jq',
])

const GIT_READ_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'branch',
  'tag',
  'remote',
  'ls-files',
  'ls-tree',
  'cat-file',
  'rev-parse',
  'describe',
  'shortlog',
  'blame',
  'config',
])

const GH_READ_SUBCOMMANDS = new Set(['issue', 'pr', 'repo', 'release', 'workflow', 'run', 'api', 'auth', 'browse'])

const GH_READ_VERBS_FOR_SUBCOMMAND: Record<string, ReadonlySet<string>> = {
  issue: new Set(['list', 'view', 'status']),
  pr: new Set(['list', 'view', 'status', 'checks', 'diff']),
  repo: new Set(['list', 'view']),
  release: new Set(['list', 'view']),
  workflow: new Set(['list', 'view']),
  run: new Set(['list', 'view', 'watch']),
  api: new Set(['']),
  auth: new Set(['status']),
  browse: new Set(['']),
}

export function isBashReadOnly(command: string): boolean {
  const scan = scanShell(command)
  return (
    !!scan &&
    !scan.outputRedirect &&
    scan.commands.length > 0 &&
    scan.commands.every(isReadOnlyCommand)
  )
}

const MUTATING_FIND_ACTIONS = new Set([
  '-delete',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
])

const GIT_BRANCH_MUTATING_LONG = new Set([
  '--delete',
  '--move',
  '--copy',
  '--set-upstream-to',
  '--unset-upstream',
  '--set-upstream',
  '--edit-description',
  '--force',
])

const GIT_BRANCH_READ_VALUE_LONG = new Set([
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--list',
  '--format',
  '--sort',
])

const GIT_BRANCH_READ_FLAG_LONG = new Set([
  '--all',
  '--remotes',
  '--show-current',
  '--color',
  '--no-color',
  '--column',
  '--no-column',
  '--ignore-case',
  '--omit-empty',
  '--abbrev',
  '--no-abbrev',
  '--verbose',
  '--quiet',
  '--help',
])

function isReadOnlyCommand(command: string): boolean {
  const tokens = commandTokens(command)
  const head = tokens[0]
  if (!head) return false
  const args = tokens.slice(1)
  // Expansion can manufacture options that were absent during tokenization.
  if (['find', 'env', 'sort', 'sed', 'git', 'gh', 'rg'].includes(head) && /[{$`]/.test(command)) return false
  if (head === 'git') return isReadOnlyGit(args)
  if (head === 'gh') return isReadOnlyGh(args)
  if (!PURE_READ.has(head)) return false
  switch (head) {
    case 'uniq':
      return args.length === 0
    case 'rg':
      return !args.some((arg) => arg.startsWith('--pre') || arg.startsWith('--host'))
    case 'find':
      return !args.some((arg) => MUTATING_FIND_ACTIONS.has(arg))
    case 'env':
      return isReadOnlyEnv(args)
    case 'sort':
      return isReadOnlySort(args)
    case 'sed':
      return isReadOnlySed(args)
    default:
      return true
  }
}

function isReadOnlyGit(args: readonly string[]): boolean {
  const sub = args[0] ?? ''
  if (!GIT_READ_SUBCOMMANDS.has(sub)) return false
  const rest = args.slice(1)
  if (rest.some((arg) => arg.startsWith('--out') || arg.startsWith('--ext-diff') || arg.startsWith('--textconv'))) return false
  if (sub === 'tag') return rest.length === 0 || rest.every((arg) => ['-l', '--list'].includes(arg))
  if (sub === 'remote') return rest.length === 0 || rest.every((arg) => ['-v', '--verbose'].includes(arg))
  if (sub === 'config') {
    return (rest.length === 1 && ['-l', '--list'].includes(rest[0]!)) ||
      (rest.length === 2 && ['--get', '--get-all'].includes(rest[0]!) && !rest[1]!.startsWith('-'))
  }
  if (sub === 'branch') return isReadOnlyGitBranch(args.slice(1))
  return true
}

function isReadOnlyGitBranch(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--') return i === args.length - 1
    if (arg.startsWith('--')) {
      const name = arg.split('=', 1)[0] ?? ''
      if (GIT_BRANCH_MUTATING_LONG.has(name)) return false
      if (GIT_BRANCH_READ_VALUE_LONG.has(name)) {
        if (!arg.includes('=') && i + 1 < args.length && !args[i + 1]!.startsWith('-')) i += 1
        continue
      }
      if (GIT_BRANCH_READ_FLAG_LONG.has(name)) continue
      return false
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const flags = arg.slice(1)
      if (Array.from(flags).some((flag) => 'dDmMcCfu'.includes(flag))) return false
      if (Array.from(flags).some((flag) => !'arvli'.includes(flag))) return false
      if (flags.includes('l') && i + 1 < args.length && !args[i + 1]!.startsWith('-')) i += 1
      continue
    }
    return false
  }
  return true
}

function isReadOnlyGh(args: readonly string[]): boolean {
  const sub = args[0] ?? ''
  if (!GH_READ_SUBCOMMANDS.has(sub)) return false
  const allowedVerbs = GH_READ_VERBS_FOR_SUBCOMMAND[sub]
  if (!allowedVerbs) return false
  const verb = args[1] ?? ''
  return allowedVerbs.has(verb)
}

function isReadOnlyEnv(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--') return i === args.length - 1
    if (arg === '-') continue
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) continue
    if (arg.startsWith('--')) {
      const name = arg.split('=', 1)[0] ?? ''
      if (name === '--unset' || name === '--chdir') {
        if (arg.includes('=')) continue
        if (i + 1 >= args.length) return false
        i += 1
        continue
      }
      if (name === '--ignore-environment' || name === '--null' || name === '--debug') {
        if (arg.includes('=')) return false
        continue
      }
      if (arg === '--help' || arg === '--version') continue
      return false
    }
    if (arg.startsWith('-') && arg.length > 1) {
      for (let j = 1; j < arg.length; j += 1) {
        const flag = arg[j]!
        if (flag === 'i' || flag === '0' || flag === 'v') continue
        if (flag === 'u' || flag === 'C') {
          if (j === arg.length - 1) {
            if (i + 1 >= args.length) return false
            i += 1
          }
          break
        }
        return false
      }
      continue
    }
    return false
  }
  return true
}

function isReadOnlySort(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg.startsWith('--o') || arg.startsWith('--co')) return false
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('o')) return false
  }
  return true
}

function isReadOnlySed(args: readonly string[]): boolean {
  const index = args[0] === '-n' ? 1 : 0
  const script = args[index] ?? ''
  // Only simple print ranges and substitutions. Additional options can supply
  // another script, and arbitrary sed programs can write files or run commands.
  if (args.slice(index + 1).some((arg) => arg.startsWith('-'))) return false
  return /^\d+(?:,\d+)?p$/.test(script) || /^s\/[^/\\\r\n]*\/[^/\\\r\n]*\/[gpI0-9]*$/.test(script)
}
