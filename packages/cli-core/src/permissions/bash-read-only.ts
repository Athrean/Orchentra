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
 * editing always require a prompt. Every command in a chain must pass the same rule.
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
  'awk',
  'yq',
  'xxd',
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

const GH_READ_SUBCOMMANDS = new Set(['issue', 'pr', 'repo', 'release', 'workflow', 'run', 'auth'])

const GH_READ_VERBS_FOR_SUBCOMMAND: Record<string, ReadonlySet<string>> = {
  issue: new Set(['list', 'view', 'status']),
  pr: new Set(['list', 'view', 'status', 'checks', 'diff']),
  repo: new Set(['list', 'view']),
  release: new Set(['list', 'view']),
  workflow: new Set(['list', 'view']),
  run: new Set(['list', 'view', 'watch']),
  auth: new Set(['status']),
}

export function isBashReadOnly(command: string): boolean {
  // scanShell finds command boundaries, but is deliberately tolerant of
  // incomplete syntax. Only accept literal words and simple foreground chains.
  // Mask complete quoted/escaped literals before checking shell metacharacters.
  if (/[^\S \t\n]|\0|\\\n/.test(command)) return false
  // Only allow substitutions as entire display operands. Their output must
  // never be interpreted as a command, option or destination filename.
  const display = /^echo[ \t]+(?:"\$\(([\w ./|_-]+)\)"|\$\(([\w ./|_-]+)\))$/.exec(command)
  if (display) return isBashReadOnly(display[1] ?? display[2]!)
  if (/^echo[ \t]+\$\(\([0-9 ()+*/%-]+\)\)$/.test(command)) {
    const parsed = scanShell(command)
    return !!parsed && !parsed.outputRedirect && !parsed.nested.length && parsed.commands.length === 1
  }
  const comparison = /^diff[ \t]+<\(([\w ./|_-]+)\)[ \t]+<\(([\w ./|_-]+)\)$/.exec(command)
  if (comparison) return isBashReadOnly(comparison[1]!) && isBashReadOnly(comparison[2]!)
  const syntax = command.replace(/'[^']*'|"(?:[^"\\$`]|\\.)*"|\\./g, 'x').trim()
  if (/['"\\$`{}()*?[#>]/.test(syntax)) return false
  if (/<\s*\/dev\/(tcp|udp)\//.test(command)) return false
  if (syntax.includes('<') && !/^<\s*[\w./-]+[ \t]+[^<]+$/.test(syntax)) return false
  if (
    syntax
      .replace(/;$/, '')
      .split(/&&|\|\|?|;|\n/)
      .some((part) => !part.trim() || part.includes('&'))
  )
    return false
  const scan = scanShell(command)
  return !!scan && !scan.outputRedirect && scan.commands.length > 0 && scan.commands.every(isReadOnlyCommand)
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
])

function isReadOnlyCommand(command: string): boolean {
  const tokens = commandTokens(command)
  const head = tokens[0]
  if (!head) return false
  const args = tokens.slice(1)
  // commandTokens strips paths and assignments. Don't implicitly trust an
  // arbitrary executable with the same basename or environment overrides.
  const simple = command
    .replace(/^<\s*[\w./-]+[ \t]+/, '')
    .replace(/^(?:(?:LANG|LC_ALL|TZ|NO_COLOR)=[\w./-]+[ \t]+)+/, '')
  if (simple.split(/[ \t]/, 1)[0] !== head) return false
  if (head === 'git') return isReadOnlyGit(args)
  if (head === 'gh') return isReadOnlyGh(args)
  if (!PURE_READ.has(head)) return false
  switch (head) {
    case 'file':
      return !args.some((arg) => /^-[^-]*C/.test(arg) || arg.startsWith('--co'))
    case 'awk': {
      // No general awk programs, external scripts, pipes or redirections.
      const index = /^-F[^\s]$/.test(args[0] ?? '') ? 1 : 0
      return (
        /^\{[ \t]*print(?:[ \t]+\$\d+(?:[ \t]*,[ \t]*\$\d+)*)?[ \t]*\}$/.test(args[index] ?? '') &&
        args.slice(index + 1).every((arg) => !/^[-@]/.test(arg) && !arg.includes('='))
      )
    }
    case 'yq': {
      const index = ['eval', 'e'].includes(args[0] ?? '') ? 1 : 0
      return (
        /^\.(?:[\w-]+(?:\.[\w-]+)*)?$/.test(args[index] ?? '') &&
        args.slice(index + 1).every((arg) => !arg.startsWith('-'))
      )
    }
    case 'uniq':
    case 'xxd':
      return hasSingleInput(head, args)
    case 'tree':
      return args.every(
        (arg) =>
          !arg.startsWith('-') ||
          /^-[aAdDfFilnpqrsStuChvJx]+$|^-L\d*$|^-[PI]$/.test(arg) ||
          /^--(?:dirsfirst|noreport|gitignore|du|help|version)$/.test(arg),
      )
    case 'date':
      return isReadOnlyDate(args)
    case 'rg':
      // -z can spawn external decompressors.
      return args.every((arg) =>
        arg.startsWith('--') ? RG_READ_OPTIONS.has(arg.split('=', 1)[0]!) : !/^-[^-]*z/.test(arg),
      )
    case 'test':
      return !args.includes('-v') && !args.includes('-R')
    case 'printf': {
      // Bash %n assigns to a variable, potentially evaluating a subscript.
      const format = args[0] === '--' ? args[1] : args[0]
      return (
        !!format &&
        (args[0] === '--' || !format.startsWith('-')) &&
        !format.replace(/%%|%[-+ #0'\d.*]*[bcdieEfgGosuqxX]/g, '').includes('%')
      )
    }
    case 'diff':
      return !args.some((arg) => arg.startsWith('--pa') || /^-[^-]*l/.test(arg))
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

const RG_READ_OPTIONS = new Set([
  '--',
  '--files',
  '--files-with-matches',
  '--files-without-match',
  '--hidden',
  '--no-ignore',
  '--no-config',
  '--no-heading',
  '--heading',
  '--line-number',
  '--column',
  '--count',
  '--json',
  '--ignore-case',
  '--smart-case',
  '--fixed-strings',
  '--word-regexp',
  '--regexp',
  '--glob',
  '--iglob',
  '--type',
  '--type-not',
  '--max-depth',
  '--max-count',
  '--context',
  '--only-matching',
  '--color',
  '--stats',
  '--pretty',
  '--multiline',
  '--pcre2',
  '--help',
  '--version',
])

// Both tools treat a second positional operand as an output path. Require
// options before the input and consume only known numeric option values.
function hasSingleInput(tool: 'uniq' | 'xxd', args: readonly string[]): boolean {
  const flag = tool === 'uniq' ? /^-[cdiuzD]+$|^--(?:count|repeated|unique|ignore-case)$/ : /^-(?:p|ps|b|i|u|e|C)$/
  const numeric = tool === 'uniq' ? /^-[fsw](\d*)$/ : /^-[cgls](\d*|0x[\da-fA-F]+)$/
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') return args.length - i <= 2
    if (arg === '-' || !arg.startsWith('-')) return i === args.length - 1
    if (flag.test(arg)) continue
    const match = numeric.exec(arg)
    if (!match || (!match[1] && !/^\d+$/.test(args[++i] ?? ''))) return false
  }
  return true
}

function isReadOnlyDate(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg.startsWith('+')) return i === args.length - 1
    if (
      /^-(?:[uR]+|I(?:date|hours|minutes|seconds|ns)?)$|^--(?:utc|universal|rfc-email|iso-8601|help|version)$/.test(arg)
    )
      continue
    if (/^--(?:date|reference)=.+$/.test(arg)) continue
    if (!['-d', '--date', '-r', '--reference'].includes(arg)) return false
    const value = args[++i]
    if (!value || value.startsWith('-')) return false
  }
  return true
}

const GIT_READ_OPTIONS = new Set([
  '--',
  '--short',
  '--porcelain',
  '--branch',
  '--untracked-files',
  '--ignored',
  '--show-stash',
  '--oneline',
  '--graph',
  '--decorate',
  '--no-decorate',
  '--all',
  '--branches',
  '--tags',
  '--remotes',
  '--pretty',
  '--format',
  '--date',
  '--since',
  '--until',
  '--author',
  '--grep',
  '--max-count',
  '--skip',
  '--reverse',
  '--no-merges',
  '--first-parent',
  '--follow',
  '--stat',
  '--shortstat',
  '--numstat',
  '--name-only',
  '--name-status',
  '--summary',
  '--check',
  '--cached',
  '--staged',
  '--patch',
  '--no-patch',
  '--color',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--diff-filter',
  '--unified',
  '--raw',
  '--exit-code',
  '--no-index',
  '--word-diff',
  '--ignore-space-change',
  '--ignore-all-space',
  '--abbrev-ref',
  '--show-toplevel',
  '--git-dir',
  '--is-inside-work-tree',
  '--verify',
  '--quiet',
  '--long',
  '--dirty',
  '--always',
  '--full-tree',
  '--full-name',
  '--show-prefix',
  '--others',
  '--exclude-standard',
  '--stage',
])

function isReadOnlyGit(args: readonly string[]): boolean {
  const sub = args[0] ?? ''
  if (!GIT_READ_SUBCOMMANDS.has(sub)) return false
  const rest = args.slice(1)
  if (sub === 'tag') return rest.every((arg) => ['-l', '--list'].includes(arg))
  if (sub === 'remote') return rest.every((arg) => ['-v', '--verbose'].includes(arg))
  if (sub === 'config') {
    return (
      (rest.length === 1 && ['-l', '--list'].includes(rest[0]!)) ||
      (rest.length === 2 && ['--get', '--get-all'].includes(rest[0]!) && !rest[1]!.startsWith('-'))
    )
  }
  if (sub === 'branch') return isReadOnlyGitBranch(rest)
  return rest.every(
    (arg) =>
      !arg.startsWith('-') ||
      /^-(?:[abBcCdDeEfFgGhiklmMnNpPqrRsStTuUvVwWz]+\d*|\d+)$/.test(arg) ||
      GIT_READ_OPTIONS.has(arg.split('=', 1)[0]!),
  )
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
  if (sub === 'auth' && args.some((arg) => arg.startsWith('--show-token') || /^-[^-]*t/.test(arg))) return false
  if (!GH_READ_SUBCOMMANDS.has(sub)) return false
  const allowedVerbs = GH_READ_VERBS_FOR_SUBCOMMAND[sub]
  if (!allowedVerbs) return false
  const verb = args[1] ?? ''
  return allowedVerbs.has(verb) && !args.slice(2).some((arg) => arg.startsWith('--web') || /^-[^-]*w/.test(arg))
}

function isReadOnlyEnv(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--') return i === args.length - 1
    if (arg === '-') continue
    // After the first assignment even an option-looking word can be a command.
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
      return args.slice(i).every((word) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word))
    }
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
