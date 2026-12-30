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
  'cat a | tee b',
  'tee out.txt',
  'find . -delete',
  'find . {-name,x,-delete}',
  'sort {-o,out.txt} in.txt',
  'sort --o=out in',
  'sort --co=sh in',
  'sed --i s/a/b/ file.txt',
  'sed {-i.bak,s/a/b/} file.txt',
  "sed $'-i.bak' s/a/b/ file.txt",
  "sed -n 'w out.txt' in.txt",
  "sed '1e echo test' f",
  "sed 's/a/b/' -e 'w out' f",
  "awk 'BEGIN {system(\"echo test\")}'",
  'git tag -d v1',
  'git remote remove origin',
  'git config user.name x',
  'git diff --output=f',
  'yq -i . file.yaml',
  'find . -exec rm {} \\;',
  'find . -execdir rm {} +',
  'find . -ok rm {} \\;',
  'find . -okdir rm {} \\;',
  'find . -fprint out.txt',
  'find . -fprintf out.txt %p',
  'find . -fls out.txt',
  'env rm -rf build',
  'env -i rm -rf build',
  'env FOO=1 rm -rf build',
  'sort -o out.txt input.txt',
  'sort --output out.txt input.txt',
  'sort --output=out.txt input.txt',
  'sort --out=out.txt input.txt',
  'sort --compress-program=sh input.txt',
  'sed -i s/a/b/ file.txt',
  'sed -i.bak s/a/b/ file.txt',
  'sed -I s/a/b/ file.txt',
  'sed -nI s/a/b/ file.txt',
  'sed --in-place s/a/b/ file.txt',
  'sed --in-pl s/a/b/ file.txt',
  'git branch -d old',
  'git branch -D old',
  'git branch -m old new',
  'git branch -M old new',
  'git branch -c old new',
  'git branch -C old new',
  'git branch --delete old',
  'git branch --move old new',
  'git branch --copy old new',
  'git branch --set-upstream-to=origin/main',
  'git branch --unset-upstream',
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

test('read-only forms of the tightened commands remain readable', () => {
  for (const command of [
    'find . -name "*.ts"',
    'env',
    'env -u FOO',
    'sort input.txt',
    'sort -rn input.txt',
    "sed 's/a/b/' file.txt",
    'sed -n 1,5p file.txt',
    'git branch',
    'git branch -a',
    'git branch --show-current',
    'git branch --merged main',
    'env | grep PATH',
    'git branch -a | grep foo',
    'sort a | grep -o x',
  ]) {
    expect(isBashReadOnly(command), command).toBe(true)
  }
})
