import { describe, expect, test } from 'bun:test'
import { evaluate, type PolicyRule, type Ruleset } from '../src/permissions/policy'
import { nestedShellCommands } from '../src/permissions/shell-substitution'
import type { ToolCall } from '../src/runtime/events'

const empty: Ruleset = { version: 1, rules: [] }
const ghList: ToolCall = { id: 't', name: 'bash', input: { command: 'gh issue list --state open' } }
const npmPub: ToolCall = { id: 't', name: 'bash', input: { command: 'npm publish --access public' } }
const readCall: ToolCall = { id: 't', name: 'read', input: { path: '/tmp/x' } }

const rules = (...rs: PolicyRule[]): Ruleset => ({ version: 1, rules: rs })

describe('evaluate — empty ruleset', () => {
  test('returns no-match', () => {
    expect(evaluate(ghList, empty).kind).toBe('no-match')
  })
})

describe('evaluate — single rule', () => {
  test('allow rule that matches → allow', () => {
    const r = rules({ tool: 'bash', pattern: 'gh issue *', decision: 'allow' })
    const v = evaluate(ghList, r)
    expect(v.kind).toBe('allow')
    if (v.kind !== 'no-match') expect(v.rule.pattern).toBe('gh issue *')
  })

  test('tool names match case-insensitively', () => {
    const r = rules({ tool: 'Bash', pattern: 'gh issue *', decision: 'allow' })
    expect(evaluate(ghList, r).kind).toBe('allow')
  })

  test('deny rule that matches → deny', () => {
    const r = rules({ tool: 'bash', pattern: 'npm publish *', decision: 'deny' })
    expect(evaluate(npmPub, r).kind).toBe('deny')
  })

  test('rule for a different tool → no-match', () => {
    const r = rules({ tool: 'write', pattern: '*', decision: 'allow' })
    expect(evaluate(ghList, r).kind).toBe('no-match')
  })

  test('non-bash tool: pattern "*" matches', () => {
    const r = rules({ tool: 'read', pattern: '*', decision: 'allow' })
    expect(evaluate(readCall, r).kind).toBe('allow')
  })

  test('exact pattern matches the canonical form', () => {
    const r = rules({ tool: 'bash', pattern: 'gh issue list --state open', decision: 'allow' })
    expect(evaluate(ghList, r).kind).toBe('allow')
  })
})

describe('evaluate — precedence', () => {
  test('deny wins when both an allow and a deny rule match', () => {
    const r = rules(
      { tool: 'bash', pattern: 'gh *', decision: 'allow' },
      { tool: 'bash', pattern: 'gh issue *', decision: 'deny' },
    )
    expect(evaluate(ghList, r).kind).toBe('deny')
  })

  test('allow first then deny on the same pattern → deny (later wins for ties; deny wins anyway)', () => {
    const r = rules(
      { tool: 'bash', pattern: 'gh issue *', decision: 'allow' },
      { tool: 'bash', pattern: 'gh issue *', decision: 'deny' },
    )
    expect(evaluate(ghList, r).kind).toBe('deny')
  })

  test('deny first then allow on the same pattern → allow (later wins on ties)', () => {
    const r = rules(
      { tool: 'bash', pattern: 'gh issue *', decision: 'deny' },
      { tool: 'bash', pattern: 'gh issue *', decision: 'allow' },
    )
    const v = evaluate(ghList, r)
    expect(v.kind).toBe('deny') // deny still wins because both match — deny precedence is global, not per-pattern
  })

  test('different patterns: deny precedence wins over a more-general allow', () => {
    const r = rules(
      { tool: 'bash', pattern: '**', decision: 'allow' },
      { tool: 'bash', pattern: 'npm publish *', decision: 'deny' },
    )
    expect(evaluate(npmPub, r).kind).toBe('deny')
    expect(evaluate(ghList, r).kind).toBe('allow')
  })
})

describe('evaluate — glob mechanics', () => {
  test('"*" matches anything in any position', () => {
    const r = rules({ tool: 'bash', pattern: 'gh * list*', decision: 'allow' })
    expect(evaluate(ghList, r).kind).toBe('allow')
  })

  test('inner-segment glob like feat/* matches a substring within a token', () => {
    const call: ToolCall = { id: 't', name: 'bash', input: { command: 'git push origin feat/foo' } }
    const r = rules({ tool: 'bash', pattern: 'git push origin feat/*', decision: 'allow' })
    expect(evaluate(call, r).kind).toBe('allow')
  })

  test('non-matching pattern → no-match', () => {
    const r = rules({ tool: 'bash', pattern: 'git push *', decision: 'allow' })
    expect(evaluate(ghList, r).kind).toBe('no-match')
  })
})

describe('evaluate — last-rule-wins on same-decision conflicts', () => {
  test('two allow rules both match → allow with the later rule cited', () => {
    const r = rules(
      { tool: 'bash', pattern: 'gh *', decision: 'allow' },
      { tool: 'bash', pattern: 'gh issue *', decision: 'allow' },
    )
    const v = evaluate(ghList, r)
    expect(v.kind).toBe('allow')
    if (v.kind !== 'no-match') expect(v.rule.pattern).toBe('gh issue *')
  })
})

describe('evaluate — non-bash subject extraction', () => {
  test('read tool: pattern matches the path field', () => {
    const call: ToolCall = { id: 't', name: 'read', input: { path: '/tmp/foo.txt' } }
    const r = rules({ tool: 'read', pattern: '/tmp/*', decision: 'allow' })
    expect(evaluate(call, r).kind).toBe('allow')
  })

  test('write tool: pattern matches the file_path field', () => {
    const call: ToolCall = { id: 't', name: 'write', input: { file_path: '/etc/hosts', content: 'x' } }
    const r = rules({ tool: 'write', pattern: '/etc/*', decision: 'deny' })
    expect(evaluate(call, r).kind).toBe('deny')
  })

  test('write tool: camelCase filePath also matches', () => {
    const call: ToolCall = { id: 't', name: 'write', input: { filePath: '/etc/hosts', content: 'x' } }
    const r = rules({ tool: 'write', pattern: '/etc/*', decision: 'deny' })
    expect(evaluate(call, r).kind).toBe('deny')
  })

  test('web_fetch tool: pattern matches the url field', () => {
    const call: ToolCall = { id: 't', name: 'web_fetch', input: { url: 'https://internal.io/api/users' } }
    const r = rules({ tool: 'web_fetch', pattern: 'https://internal.io/*', decision: 'deny' })
    expect(evaluate(call, r).kind).toBe('deny')
  })

  test('grep tool: when only pattern is present, it is the subject', () => {
    const call: ToolCall = { id: 't', name: 'grep', input: { pattern: 'TODO' } }
    const r = rules({ tool: 'grep', pattern: 'TODO', decision: 'allow' })
    expect(evaluate(call, r).kind).toBe('allow')
  })

  test('grep tool with both path and pattern: path wins (key order)', () => {
    const call: ToolCall = { id: 't', name: 'grep', input: { pattern: 'TODO', path: 'src' } }
    const r = rules({ tool: 'grep', pattern: 'src', decision: 'allow' })
    expect(evaluate(call, r).kind).toBe('allow')
  })

  test('notebook_edit tool: notebook_path snake_case matches', () => {
    const call: ToolCall = { id: 't', name: 'notebook_edit', input: { notebook_path: '/work/x.ipynb' } }
    const r = rules({ tool: 'notebook_edit', pattern: '/work/*', decision: 'allow' })
    expect(evaluate(call, r).kind).toBe('allow')
  })

  test('notebook_edit tool: notebookPath camelCase matches', () => {
    const call: ToolCall = { id: 't', name: 'notebook_edit', input: { notebookPath: '/work/x.ipynb' } }
    const r = rules({ tool: 'notebook_edit', pattern: '/work/*', decision: 'allow' })
    expect(evaluate(call, r).kind).toBe('allow')
  })

  test('non-bash with no recognized subject keys: pattern "*" still matches', () => {
    const call: ToolCall = { id: 't', name: 'mystery', input: { foo: 'bar' } }
    const r = rules({ tool: 'mystery', pattern: '*', decision: 'allow' })
    expect(evaluate(call, r).kind).toBe('allow')
  })

  test('non-bash with no recognized subject keys: specific pattern does NOT match', () => {
    const call: ToolCall = { id: 't', name: 'mystery', input: { foo: 'bar' } }
    const r = rules({ tool: 'mystery', pattern: 'specific', decision: 'allow' })
    expect(evaluate(call, r).kind).toBe('no-match')
  })
})

describe('evaluate — ask rules', () => {
  test('ask rule that matches → ask', () => {
    const r = rules({ tool: 'bash', pattern: 'git push *', decision: 'ask' })
    const call: ToolCall = { id: 't', name: 'bash', input: { command: 'git push origin main' } }
    const v = evaluate(call, r)
    expect(v.kind).toBe('ask')
    if (v.kind === 'ask') expect(v.rule.pattern).toBe('git push *')
  })

  test('ask wins over allow when both match', () => {
    const r = rules(
      { tool: 'bash', pattern: 'git *', decision: 'allow' },
      { tool: 'bash', pattern: 'git push *', decision: 'ask' },
    )
    const call: ToolCall = { id: 't', name: 'bash', input: { command: 'git push origin main' } }
    expect(evaluate(call, r).kind).toBe('ask')
  })

  test('deny still wins over ask', () => {
    const r = rules(
      { tool: 'bash', pattern: 'git push *', decision: 'ask' },
      { tool: 'bash', pattern: 'git push --force*', decision: 'deny' },
    )
    const call: ToolCall = { id: 't', name: 'bash', input: { command: 'git push --force origin main' } }
    expect(evaluate(call, r).kind).toBe('deny')
  })

  test('two ask rules both match → ask with the later rule cited', () => {
    const r = rules(
      { tool: 'bash', pattern: 'git *', decision: 'ask' },
      { tool: 'bash', pattern: 'git push *', decision: 'ask' },
    )
    const call: ToolCall = { id: 't', name: 'bash', input: { command: 'git push origin main' } }
    const v = evaluate(call, r)
    expect(v.kind).toBe('ask')
    if (v.kind === 'ask') expect(v.rule.pattern).toBe('git push *')
  })
})

describe('evaluate — pty', () => {
  const pty = (input: unknown, pendingInput?: string[]): ToolCall => ({ id: 't', name: 'pty', input, pendingInput })
  const write = (input: string, pendingInput?: string[]): ToolCall => pty({ action: 'write', input }, pendingInput)
  const denyPush = rules({ tool: 'Bash', pattern: 'git push*', decision: 'deny' })

  test('bash deny rules cover typed text, whole or completing a queued line', () => {
    const denied: [string, string[]?][] = [
      ['git push'],
      ['FOO=1 /usr/bin/git   push origin'],
      ['cd repo\ngit push\n'],
      ['cd repo\rgit push'],
      ['git \\\npush'],
      ['sh origin main', ['git pu']],
      ['sh', ['g', 'it p', 'u']],
      ['', ['git push']],
      ['push', ['git ']],
      // The first fragments may already be gone: read after EOF, or by a pager.
      ['git push', ['q']],
      ['sh', ['q', 'git pu']],
      // A backslash inside a comment does not continue the line.
      ['# note \\\ngit push'],
    ]
    for (const [input, pending] of denied) {
      expect(evaluate(write(input, pending), denyPush).kind, JSON.stringify([input, pending])).toBe('deny')
    }
    expect(evaluate(write('git status', ['']), denyPush).kind).toBe('no-match')
    expect(evaluate(write('echo push'), denyPush).kind).toBe('no-match')
  })

  test('bash ask rules apply, bash allow rules do not', () => {
    const r = rules(
      { tool: 'bash', pattern: 'git *', decision: 'allow' },
      { tool: 'bash', pattern: 'git push*', decision: 'ask' },
    )
    expect(evaluate(write('sh', ['git pu']), r).kind).toBe('ask')
    expect(evaluate(write('git status'), r).kind).toBe('no-match')
  })

  test('pty rules match typed text; allow needs every line to match', () => {
    const allow = rules({ tool: 'pty', pattern: 'git *', decision: 'allow' })
    expect(evaluate(write('git status\ngit log\n'), allow).kind).toBe('allow')
    expect(evaluate(write('git status\nnpm publish'), allow).kind).toBe('no-match')
    expect(evaluate(write('npm publish'), rules({ tool: 'pty', pattern: 'npm *', decision: 'deny' })).kind).toBe('deny')
  })

  test('a blanket bash deny also blocks start, but never read or close', () => {
    const none = rules({ tool: 'bash', pattern: '*', decision: 'deny' })
    expect(evaluate(pty({ action: 'start' }), none).kind).toBe('deny')
    expect(evaluate(write('ls'), none).kind).toBe('deny')
    for (const action of ['read', 'signal', 'close']) expect(evaluate(pty({ action }), none).kind).toBe('no-match')
  })
})

describe('evaluate — command and process substitution', () => {
  const bash = (command: string): ToolCall => ({ id: 't', name: 'bash', input: { command } })
  const denyPush = rules({ tool: 'bash', pattern: 'git push*', decision: 'deny' })

  test('deny rules see every command a substitution runs', () => {
    for (const command of [
      'echo $(git push)',
      'cat <(git push)',
      'tee >(git push)',
      'echo `git push`',
      'echo $(echo $(git push))',
      'echo `echo \\`git push\\``',
      'echo "$(git push origin main)"',
      'echo "`git push`"',
      'echo "it\'s $(git push)"',
      'x=$(FOO=1 /usr/bin/git push)',
      'echo $(git \\\n  push)',
      'echo $(cd repo && git push)',
      'echo $(true; git push | cat)',
      'echo $( (git push) )',
      'echo $({ git push; })',
      'echo $(if true; then git push; fi)',
      'echo "$(case x in x) git push;; esac)"',
      'echo $(echo ")"; git push)',
      'echo "$(echo "$(echo ")")"; git push)"',
      'echo ${x:-$(git push)}',
      'echo "${x:-"\'"}$(git push)\'"',
      'echo $((1 + $(git push)))',
      "echo $'\\'' $(git push) ''",
      "echo $(echo hi # it's a comment\ngit push)",
      'echo \\ # $(git push)',
      'cat <<EOF\n$(git push)\nEOF',
      "cat <<'EOF'\nit's\nEOF\necho $(git push)",
      // No closing line, so nothing here can be trusted to be heredoc text.
      "cat <<'EOF'\n$(git push)",
      'echo $(git push',
    ]) {
      expect(evaluate(bash(command), denyPush).kind, command).toBe('deny')
    }
  })

  test('text the shell does not run is not a command', () => {
    for (const command of [
      "echo '$(git push)'",
      "echo '`git push`' '<(git push)'",
      "echo $'\\'$(git push)'",
      'echo \\$(git push\\)',
      'echo "\\$(git push)"',
      'echo "\\`git push\\`"',
      'echo "<(git push)"',
      'echo ok # $(git push)',
      "cat <<'EOF'\n$(git push)\nEOF",
      "echo $(echo 'git push')",
      'echo $(echo git push)',
      "echo $(echo '$(git push)')",
      'echo $(git status)',
    ]) {
      expect(evaluate(bash(command), denyPush).kind, command).toBe('no-match')
    }
  })

  test('ask rules see substitutions too, and win over an allow of the outer command', () => {
    const r = rules(
      { tool: 'bash', pattern: 'echo *', decision: 'allow' },
      { tool: 'bash', pattern: 'git push*', decision: 'ask' },
    )
    expect(evaluate(bash('echo $(git push)'), r).kind).toBe('ask')
    expect(evaluate(bash("echo '$(git push)'"), r).kind).toBe('allow')
  })

  test('text typed into a pty is checked the same way', () => {
    const write = (input: string, pendingInput?: string[]): ToolCall => ({
      id: 't',
      name: 'pty',
      input: { action: 'write', input },
      pendingInput,
    })
    expect(evaluate(write('echo $(git push)\n'), denyPush).kind).toBe('deny')
    expect(evaluate(write('sh)\n', ['cat <(git pu']), denyPush).kind).toBe('deny')
    expect(evaluate(write("echo '$(git push)'\n"), denyPush).kind).toBe('no-match')
  })
})

describe('evaluate — substitutions nested too deeply to scan', () => {
  const bash = (command: string): ToolCall => ({ id: 't', name: 'bash', input: { command } })
  const unclosed = '$('.repeat(20_000)

  test('the scanner gives up instead of overflowing, however the nesting is written', () => {
    for (const opener of ['$(', '(', '<(', '${', '"$(', 'echo $(( ', '$(`']) {
      expect(nestedShellCommands(opener.repeat(20_000)), opener).toBeNull()
    }
    expect(nestedShellCommands(`cat <<EOF\n${unclosed}\nEOF`)).toBeNull()
    expect(nestedShellCommands(`echo ${'$('.repeat(40)}git push${')'.repeat(40)}`)).toContain('git push')
  })

  test('what cannot be scanned counts as a match for deny and ask rules, not allow', () => {
    for (const decision of ['deny', 'ask'] as const) {
      const ruleset = rules({ tool: 'bash', pattern: 'git push*', decision })
      expect(evaluate(bash(unclosed), ruleset).kind).toBe(decision)
    }
    const allow = rules({ tool: 'bash', pattern: 'git push*', decision: 'allow' })
    expect(evaluate(bash(unclosed), allow).kind).toBe('no-match')
  })
})
