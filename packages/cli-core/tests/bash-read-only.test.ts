import { expect, test } from 'bun:test'
import { isBashReadOnly } from '../src/permissions/bash-read-only'
import { withOnlyShell } from './shell-path'

for (const command of [
  'A=$[ touch x ] echo ok',
  'A=$[ npm publish ] git status',
  'A=$[ shred f',
  "A=$'\\' npm publish #'",
  'a[; npm publish; echo ]',
  'a[; npm publish; echo ]=1 echo ok',
  'echo $[1; npm publish; echo ]',
  "echo $'a\\'; npm publish; echo '",
  "a[ # ]; echo '\nnpm publish\n'",
  'git status &>/tmp/x npm publish',
  'git status &>>/tmp/x npm publish',
]) {
  test('sh fallback requires approval for ' + JSON.stringify(command), () => {
    withOnlyShell('sh', () => {
      expect(isBashReadOnly(command)).toBe(false)
    })
  })
}

for (const command of [
  'git status \\>& npm publish',
  'echo x \\>& npm publish',
  'echo x \\>| sh',
  'echo x \\<& npm publish',
  "echo x '>'& npm publish",
  'echo x \\>& git push',
  'echo x \\>& shred f',
  "echo [\ncat <<EOF\necho '\nEOF\nnpm publish",
  'false && echo $[ #]; npm publish',
  'false && echo $\\\n[ #]; npm publish',
  'a[ #]; npm publish',
  'a\\\nb[ #]; npm publish',
  'a\\\nb=/bin/echo npm publish',
  'a[1<<E]\nnpm publish\nE]',
  "echo [ # '\nnpm publish",
  'a[b[0]]=/bin/echo npm publish',
  'echo "$[1<<$(npm publish)]"',
  'A=1 <input a[b[0]<<E]+=1\nnpm publish\nE]+=1',
  'echo a[; npm publish; echo ]=1',
  'echo $[1<<E]\nnpm publish\nE]',
  'echo $[$[1<<E]]\nnpm publish\nE]]',
  'echo $[1<<$(npm publish)]',
  'a[1<<E]=1\nnpm publish\nE]=1',
  'function f { git push; }; f',
  'coproc git push',
  'coproc NAME git push',
  '>/dev/null git push',
  '2>/dev/null git push',
  '>/tmp/echo npm publish',
  '>/tmp/git npm publish',
  'FOO=/bin/echo npm publish',
  'git push -o "a\nb"',
  '>/tmp/echo echo ok',
  'echo ok>file',
  'echo ok>>file',
  'echo ok&>file',
  'echo ok 2>file',
  'grep x a 2>&1',
  'ls 2>/dev/null',
  'echo $(cat f>file)',
]) {
  test('requires approval for ' + JSON.stringify(command), () => {
    expect(isBashReadOnly(command)).toBe(false)
  })
}

test('literal redirect characters and safe prefixes remain readable', () => {
  for (const command of ['echo \\>', "echo '>'", 'FOO=/bin/echo git status', '<input cat']) {
    expect(isBashReadOnly(command), command).toBe(true)
  }
})
