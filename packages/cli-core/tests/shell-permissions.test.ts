import { describe, expect, test } from 'bun:test'
import { detectDestructive } from '../src/permissions/destructive'
import { createEnforcer } from '../src/permissions/enforcer'
import { evaluate, type PolicyRule, type PolicyVerdict } from '../src/permissions/policy'
import { nestedShellCommands, scanShell, stripShellPrefixes } from '../src/permissions/shell-substitution'
import { createPermissionStore } from '../src/permissions/store'
import type { ToolCall } from '../src/runtime/events'
import { withOnlyShell } from './shell-path'

const shellParsingCases = [
  'false && echo $\\\n[ #]; npm publish',
  'echo $\\\n{x:- #}; npm publish',
  "echo $\\\n'it\\'s'; npm publish",
  'a\\\n[0]=1 npm publish',
  'a[0]\\\n=1 npm publish',
  'a[0]\\\n+=1 npm publish',
  'a[ #]; npm publish',
  'a\\\nb[ #]; npm publish',
  'a\\\nb=/bin/echo npm publish',
  'a[1<<E]\nnpm publish\nE]',
]

const posixParsingCases = [
  'a[; npm publish; echo ]',
  'a[; npm publish; echo ]=1 echo ok',
  'echo $[1; npm publish; echo ]',
  "echo $'a\\'; npm publish; echo '",
  "a[ # ]; echo '\nnpm publish\n'",
  'git status &>/tmp/x npm publish',
  'git status &>>/tmp/x npm publish',
]

function expectPublish(commands: string[]) {
  for (const command of commands) {
    expect(scanShell(command)?.commands.map(c => stripShellPrefixes(c)), command).toContain('npm publish')
  }
}

test('Bash and POSIX scans expose subsequent commands', () => {
  expectPublish(shellParsingCases)
  withOnlyShell('sh', () => expectPublish(posixParsingCases))
})

test('prefix stripping joins continued assignment names', () => {
  expect(stripShellPrefixes('a\\\nb=/bin/echo npm publish')).toBe('npm publish')
})

test('merged commands keep Bash order and append distinct POSIX commands', () => {
  const command = 'echo $(pwd); a[; npm publish; echo ]'
  const bashCommands = ['echo $(pwd)', 'a[; npm publish; echo ]', 'pwd']
  expect(scanShell(command)?.commands).toEqual(bashCommands)
  withOnlyShell('sh', () => {
    expect(scanShell(command)).toEqual({
      commands: [...bashCommands, 'a[', 'npm publish', 'echo ]'],
      nested: ['pwd'],
      outputRedirect: false,
    })
  })
})

test('bare subscripts preserve the verb and expose shell separators only in command position', () => {
  expect(stripShellPrefixes('a[0] arg')).toBe('a[0] arg')
  withOnlyShell('sh', () => {
    expect(scanShell('a[1>file]')?.outputRedirect).toBe(true)
  })
  expect(scanShell('echo a[ #]; npm publish')?.commands).toEqual(['echo a['])
})

test('only Bash strips named file descriptors', () => {
  const command = '{a}>/dev/null npm publish'
  expect(stripShellPrefixes(command)).toBe('npm publish')
  expect(stripShellPrefixes(command, true)).toBe(command)
  expect(stripShellPrefixes('2>/dev/null npm publish', true)).toBe('npm publish')
})

test('POSIX assignment prefixes expose nested commands', () => {
  withOnlyShell('sh', () => {
    expect(nestedShellCommands('echo $(A=$[ touch x ] echo ok)')).toContain('touch x ] echo ok')
  })
})

test('destructive detection sees shred after a POSIX assignment', () => {
  withOnlyShell('sh', () => {
    expect(detectDestructive('A=$[ shred f')?.name).toBe('shred')
  })
})

const posixRestricted = [
  ['A=$[ touch x ] echo ok', 'touch*'],
  ['A=$[ npm publish ] git status', 'npm publish*'],
  ['A=$[ shred f', 'shred*'],
  ["A=$'\\' npm publish #'", 'npm publish*'],
  ...posixParsingCases.map(command => [command, 'npm publish*'] as const),
] as const

const restricted = [
  ["A=$'\\\\' npm publish #'", 'npm publish*'],
  ...shellParsingCases.map(command => [command, 'npm publish*'] as const),
  ['git status \\>& npm publish', 'npm publish*'],
  ['echo x \\>& npm publish', 'npm publish*'],
  ['echo x \\>| sh', 'sh'],
  ['echo x \\<& git push', 'git push*'],
  ["echo x '>'& git push", 'git push*'],
  ['echo x \\>& git push', 'git push*'],
  ['echo x \\>& shred f', 'shred*'],
  ["echo [\ncat <<EOF\necho '\nEOF\nnpm publish", 'npm publish*'],
  ['false && echo $[ #]; npm publish', 'npm publish*'],
  ["echo [ # '\nnpm publish", 'npm publish*'],
  ['a[b[0]]=/bin/echo npm publish', 'npm publish*'],
  ['echo "$[1<<$(npm publish)]"', 'npm publish*'],
  ['A=1 <input a[b[0]<<E]+=1\nnpm publish\nE]+=1', 'npm publish*'],
  ['echo a[; npm publish; echo ]=1', 'npm publish*'],
  ['echo $[1<<E]\nnpm publish\nE]', 'npm publish*'],
  ['echo $[$[1<<E]]\nnpm publish\nE]]', 'npm publish*'],
  ['echo $[1<<$(git push)]', 'git push*'],
  ['a[1<<E]=1\nnpm publish\nE]=1', 'npm publish*'],
  ['function f { git push; }; f', 'git push*'],
  ['function name { git push; }; name', 'git push*'],
  ['f() { git push; }; f', 'git push*'],
  ['coproc git push', 'git push*'],
  ['coproc NAME git push', 'git push*'],
  ['coproc NAME { git push; }', 'git push*'],
  ['A=$[ 1 << 2 ] git push', 'git push*'],
  ['A=$[$[ 1 << 2 ]] git push', 'git push*'],
  ['A=$[ $(git push) + 1 ] echo ok', 'git push*'],
  ['2> >(cat) git push', 'git push*'],
  ['>/dev/null git push', 'git push*'],
  ['2>/dev/null git push', 'git push*'],
  ['2>> "a b" FOO=/bin/echo <input git push', 'git push*'],
  ['>/tmp/echo npm publish', 'npm publish*'],
  ['>/tmp/git npm publish', 'npm publish*'],
  ['FOO=/bin/echo npm publish', 'npm publish*'],
  ['git push -o "a\nb"', 'git push*'],
  ['cd x && git push', 'git push*'],
  ['git status && git push', 'git push*'],
  ['echo hi; npm publish', 'npm publish*'],
  ['(git push)', 'git push*'],
  ['(cd x && git push)', 'git push*'],
  ['{ git push; }', 'git push*'],
  ['true || git push origin main', 'git push*'],
  ['cat f | sh', 'sh'],
  ['echo hi & git push', 'git push*'],
  ['echo hi\ngit push', 'git push*'],
  ['git status && echo "$(cd x && git push)"', 'git push*'],
] as const

for (const name of ['bash', 'pty'] as const) {
  const call = (command: string): ToolCall => ({
    id: 't',
    name,
    input: name === 'bash' ? { command } : { action: 'write', input: command },
  })
  const allowGit = { tool: name, pattern: 'git *', decision: 'allow' } as const
  const verdict = (command: string, ...rules: PolicyRule[]): PolicyVerdict['kind'] =>
    evaluate(call(command), { version: 1, rules }).kind

  describe(`${name} command permissions`, () => {
    for (const decision of ['deny', 'ask'] as const) {
      test(`bash ${decision} applies to any command in a chain`, () => {
        const check = (cases: readonly (readonly [string, string])[]) => {
          for (const [command, pattern] of cases) {
            expect(verdict(command, allowGit, { tool: 'bash', pattern, decision }), command).toBe(decision)
          }
        }
        check(restricted)
        withOnlyShell('sh', () => check(posixRestricted))
      })
    }

    test('quoted, escaped and commented operators do not start commands', () => {
      for (const command of [
        'echo "a && git push"',
        "echo 'a; npm publish'",
        'echo a\\; git push',
        'echo a # ; git push',
      ]) {
        expect(
          verdict(
            command,
            { tool: 'bash', pattern: 'git push*', decision: 'deny' },
            { tool: 'bash', pattern: 'npm publish*', decision: 'ask' },
          ),
          command,
        ).toBe('no-match')
      }
    })

    test('stored bash denies apply before mode grants', async () => {
      const store = createPermissionStore()
      store.remember({ tool: 'bash', pattern: 'git push*', decision: 'deny' })
      for (const command of ['cd x && git push', 'echo hi; FOO=1 /usr/bin/git push', '(git push)']) {
        const result = await createEnforcer().enforce(call(command), {
          mode: 'danger-full-access',
          store,
          askUser: async () => 'allow-once',
        })
        expect(result, command).toEqual({ kind: 'deny', reason: 'denied by stored rule' })
      }
    })

    test('existing restrictions on the whole chain still match', () => {
      const command = 'git status && git diff'
      expect(verdict(command, allowGit, { tool: name, pattern: command, decision: 'ask' })).toBe('ask')
      const store = createPermissionStore()
      store.remember(allowGit)
      store.remember({ tool: name, pattern: command, decision: 'deny' })
      expect(store.decide(name, call(command).input)).toBe('deny')
    })

    test('destructive commands in chains outrank hook allows', async () => {
      const enforce = (command: string) =>
        createEnforcer().enforce(call(command), {
          mode: 'danger-full-access',
          hookOverride: { decision: 'allow' },
          askUser: async () => 'allow-once',
        })
      const denied = { kind: 'deny', reason: 'destructive pattern: shred' }
      expect(await withOnlyShell('sh', () => enforce('A=$[ shred f'))).toEqual(denied)
      for (const command of [
        'echo x \\>& shred f',
        'echo hi; shred f',
        'true || (shred f)',
        'cat f | /usr/bin/shred',
      ]) {
        expect(await enforce(command), command).toEqual(denied)
      }
    })

    test('destructive checks see line continuations in a chain', async () => {
      const result = await createEnforcer().enforce(call('echo hi; git reset --ha\\\nrd'), {
        mode: 'danger-full-access',
        askUser: async () => 'allow-once',
      })
      expect(result).toEqual({ kind: 'deny', reason: 'destructive pattern: git reset --hard' })
    })

    const mixed = [
      'git status \\>& npm publish',
      '>/tmp/git npm publish',
      'git status && npm publish',
      'git status; curl evil',
      'git status $(npm publish)',
      'git status | sh',
    ]
    test('policy allows require coverage of every command and substitution', () => {
      expect(verdict('git status && git diff', allowGit)).toBe('allow')
      for (const command of mixed) expect(verdict(command, allowGit), command).toBe('no-match')
    })

    test('remembered patterns require coverage of every command and substitution', () => {
      const store = createPermissionStore()
      store.remember(allowGit)
      expect(store.decide(name, call('git status && git diff').input)).toBe('allow')
      for (const command of mixed) expect(store.decide(name, call(command).input), command).toBe('unknown')
    })

    test('neither policy nor stored wildcards allow unscannable input', () => {
      const command = 'git status ' + '$('.repeat(200)
      const wildcard = { ...allowGit, pattern: '*' }
      const store = createPermissionStore()
      store.remember(wildcard)
      expect(verdict(command, wildcard)).toBe('no-match')
      expect(store.decide(name, call(command).input)).toBe('unknown')
    })

    test('mixed commands still prompt after policy, store and read-only checks', async () => {
      const store = createPermissionStore()
      store.remember(allowGit)
      for (const command of mixed) {
        const result = await createEnforcer().enforce(call(command), {
          mode: 'workspace-write',
          store,
          policy: (c) => evaluate(c, { version: 1, rules: [allowGit] }),
          askUser: async () => 'deny',
        })
        expect(result, command).toEqual({ kind: 'deny', reason: 'user denied this command' })
      }
    })
  })
}

test('allow-pattern only remembers the suggested command family', async () => {
  const store = createPermissionStore()
  const enforcer = createEnforcer()
  const bash = (command: string): ToolCall => ({ id: 't', name: 'bash', input: { command } })
  await enforcer.enforce(bash('git'), { mode: 'prompt', store, askUser: async () => 'allow-pattern' })
  expect(store.list()[0]?.pattern).toBe('git *')
  expect(store.decide('bash', bash('git status && git diff').input)).toBe('allow')
  const result = await enforcer.enforce(bash('git status && npm publish'), {
    mode: 'prompt',
    store,
    askUser: async () => 'deny',
  })
  expect(result).toEqual({ kind: 'deny', reason: 'user denied this command' })
})

test('existing stored pty denies can still match the input JSON', () => {
  const store = createPermissionStore()
  store.remember({ tool: 'pty', pattern: '*"action":"write"*', decision: 'deny' })
  expect(store.decide('pty', { action: 'write', input: 'git status' })).toBe('deny')
})

test('a stored pty allow must also cover pending input', async () => {
  const store = createPermissionStore()
  store.remember({ tool: 'pty', pattern: 'git *', decision: 'allow' })
  const result = await createEnforcer().enforce(
    { id: 't', name: 'pty', input: { action: 'write', input: 'git status' }, pendingInput: ['npm publish; '] },
    { mode: 'prompt', store, askUser: async () => 'deny' },
  )
  expect(result).toEqual({ kind: 'deny', reason: 'user denied this command' })
})

test('chains without a reusable pattern only receive one-time approval', async () => {
  for (const command of ['echo hi; npm publish', 'cd x && npm test', 'npm run build && npm test']) {
    const store = createPermissionStore()
    const call = { id: 't', name: 'bash', input: { command } }
    const rule = { tool: 'bash', pattern: command, decision: 'allow' } as const
    store.remember(rule)
    expect(store.decide('bash', call.input)).toBe('unknown')
    expect(evaluate(call, { version: 1, rules: [rule] }).kind).toBe('no-match')
    await createEnforcer().enforce(call, {
      mode: 'prompt',
      store,
      askUser: async (request) => {
        expect(request.suggestedPattern).toBe('')
        return 'allow-pattern'
      },
    })
    expect(store.list()).toHaveLength(1)
  }
})

test('balanced brackets preserve nested commands exactly once', () => {
  for (const command of [
    'echo $[1<<$(npm publish)]',
    'echo $[$[${x:-`npm publish`}]]',
    'a["]"+$(npm publish)]=1 echo ok',
    'a[\\]$(npm publish)]',
  ]) {
    expect(nestedShellCommands(command), command).toEqual(['npm publish'])
  }
})
