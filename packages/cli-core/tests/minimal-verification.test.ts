import { describe, expect, test } from 'bun:test'
import type { ToolResultPayload } from '../src/runtime/events'
import { MinimalVerificationTracker } from '../src/runtime/minimal-verification'

const FAILED = 'You edited files and your last verification command failed.'
const UNVERIFIED = 'You edited files without running a passing verification command afterward.'

const result = (fields: Partial<ToolResultPayload> = {}): ToolResultPayload => ({
  id: 'c1',
  content: '',
  isError: false,
  ...fields,
})
const RESULTS = {
  edited: result({ artifacts: [{ uri: '/tmp/a.ts', kind: 'file', action: 'modified' }] }),
  passed: result({ data: { exitCode: 0 } }),
  failed: result({ isError: true, data: { exitCode: 1 } }),
  timedOut: result({ isError: true, data: { exitCode: 124 } }),
  refused: result({ isError: true }),
  mutated: result({ mutatesWorkspace: true, data: { exitCode: 0 } }),
  mutatedAndFailed: result({ mutatesWorkspace: true, isError: true, data: { exitCode: 1 } }),
  // What `pty` returns when the command in the session exits non-zero.
  exitedNonZero: result({ data: { state: 'idle', exitCode: 1 } }),
  noData: result(),
  idle: result({ data: { session: 'main', state: 'idle', exitCode: 0 } }),
  running: result({ data: { session: 'main', state: 'running', exitCode: undefined } }),
  mutatedRunning: result({ mutatesWorkspace: true, data: { session: 'main', state: 'running' } }),
  exited: result({ data: { session: 'main', state: 'exited', exitCode: 0 } }),
  // `pty close` reports no exit code.
  closed: result({ data: { session: 'main', state: 'exited' } }),
  backgroundStarting: result({ data: { backgroundProcessId: 'p1', pid: 1, status: 'starting' } }),
  backgroundReady: result({ data: { backgroundProcessId: 'p1', pid: 1, status: 'ready' } }),
  backgroundExited: result({ data: { backgroundProcessId: 'p1', pid: 1, status: 'exited' } }),
  backgroundFailed: result({ isError: true, data: { backgroundProcessId: 'p1', pid: 1, status: 'failed' } }),
}
/** `tool:result`, `pty.action:result` or `pty.action@session:result`. A bare `pty` is a write to the default session. */
type Call = `${string}:${keyof typeof RESULTS}`
/** A call, or a `pty` write with its own input instead of the default `test` command. */
type Step = Call | [Call, { input: string; enter?: boolean }]

const finishing = {
  executionProfile: 'minimal',
  hasCompletionPolicy: false,
  stopReason: 'end_turn',
  toolCallCount: 0,
  remainingSteps: 10,
} as const

function track(steps: Step[]): MinimalVerificationTracker {
  const tracker = new MinimalVerificationTracker()
  for (const step of steps) {
    const [call, typed] = typeof step === 'string' ? [step, { input: 'test' }] : step
    const [name, outcome] = call.split(':') as [string, keyof typeof RESULTS]
    const [target, session] = name.split('@')
    const [tool, action = 'write'] = target!.split('.')
    const input = tool === 'pty' ? { action, session, ...(action === 'write' ? typed : {}) } : {}
    tracker.record(tool!, RESULTS[outcome], input)
  }
  return tracker
}

/** Session `b` starts a check while `a` is still mutating, then `end` finishes or drops `a`. */
function overlapEndedBy(end: Call): Array<[Step[], string | null]> {
  const overlap: Step[] = ['pty.write@a:mutatedRunning', 'pty.write@b:running', end]
  return [
    [[...overlap, 'pty.read@b:idle'], UNVERIFIED],
    [[...overlap, 'bash:failed', 'pty.read@b:idle'], FAILED],
    [[...overlap, 'bash:passed', 'pty.read@b:exitedNonZero'], null],
    [[...overlap, 'pty.read@b:idle', 'pty.write@b:idle'], null],
  ]
}

describe('MinimalVerificationTracker', () => {
  const cases: Array<[Step[], string | null]> = [
    [[], null],
    [['write_file:edited'], UNVERIFIED],
    [['apply_patch:noData'], UNVERIFIED],
    [['edit_file:noData', 'bash:passed', 'write_file:noData'], UNVERIFIED],
    [['custom:noData'], null],
    [['write_file:edited', 'custom:passed'], UNVERIFIED],
    [['custom:mutated'], UNVERIFIED],
    [['edit_file:refused'], null],
    [['write_file:edited', 'bash:passed'], null],
    [['write_file:edited', 'pty:passed'], null],
    [['write_file:edited', 'read_file:passed'], UNVERIFIED],
    [['bash:mutated'], UNVERIFIED],
    [['pty:mutated'], UNVERIFIED],
    [['bash:edited'], UNVERIFIED],
    [['bash:mutated', 'bash:passed'], null],
    [['write_file:edited', 'bash:passed', 'bash:mutated'], UNVERIFIED],
    [['bash:mutatedAndFailed'], FAILED],
    [['write_file:edited', 'bash:failed'], FAILED],
    [['write_file:edited', 'bash:timedOut'], FAILED],
    [['write_file:edited', 'pty:exitedNonZero'], FAILED],
    [['write_file:edited', 'bash:refused'], UNVERIFIED],
    [['write_file:edited', 'bash:passed', 'bash:failed'], FAILED],
    [['write_file:edited', 'bash:passed', 'bash:refused'], null],
    [['write_file:edited', 'bash:failed', 'bash:passed'], null],
    [['bash:failed'], null],
    [['pty:exitedNonZero'], null],

    // A pass needs an exit code.
    [['write_file:edited', 'bash:noData'], UNVERIFIED],
    [['write_file:edited', 'pty:noData'], UNVERIFIED],

    // Opening, closing or re-reading a session checks nothing.
    [['write_file:edited', 'pty.start:idle'], UNVERIFIED],
    [['write_file:edited', 'pty.start:running'], UNVERIFIED],
    [['write_file:edited', 'pty.start:running', 'pty.read:idle'], UNVERIFIED],
    [['write_file:edited', 'pty.close:closed'], UNVERIFIED],
    [['write_file:edited', 'pty.read:idle'], UNVERIFIED],
    [['write_file:edited', 'pty.read:exitedNonZero'], UNVERIFIED],
    [['write_file:edited', 'pty:idle', 'pty.close:closed'], null],

    // A command still running counts once a read sees it finish.
    [['write_file:edited', 'pty:running'], UNVERIFIED],
    [['write_file:edited', 'pty:running', 'pty.read:running'], UNVERIFIED],
    [['write_file:edited', 'pty:running', 'pty.read:running', 'pty.read:idle'], null],
    [['write_file:edited', 'pty:running', 'pty.read:exited'], null],
    [['write_file:edited', 'pty:running', 'pty.read:closed'], UNVERIFIED],
    [['write_file:edited', 'pty:running', 'pty.read:exitedNonZero'], FAILED],
    [['write_file:edited', 'pty:running', 'pty.read:refused', 'pty.read:idle'], null],
    [['pty:running', 'pty.read:exitedNonZero'], null],

    // Closing or restarting a session drops its running command.
    [['write_file:edited', 'pty:running', 'pty.close:closed', 'pty.read:idle'], UNVERIFIED],
    [['write_file:edited', 'pty:running', 'pty.start:idle', 'pty.read:idle'], UNVERIFIED],

    // Sessions are tracked apart, and an unnamed one is `main`.
    [['write_file:edited', 'pty.write@a:running', 'pty.read@b:idle'], UNVERIFIED],
    [['write_file:edited', 'pty.write@a:running', 'pty.read@a:idle'], null],
    [['write_file:edited', 'pty:running', 'pty.read@main:idle'], null],

    // A mutating command never verifies, however late it finishes.
    [['pty:mutatedRunning', 'pty.read:idle'], UNVERIFIED],
    [['pty:mutatedRunning', 'pty.read:exitedNonZero'], FAILED],
    [['pty:mutatedRunning', 'bash:passed', 'pty.read:idle'], UNVERIFIED],
    [['pty:mutatedRunning', 'pty.read:idle', 'pty:idle'], null],

    // An edit made while a check runs is not covered by it.
    [['write_file:edited', 'pty:running', 'write_file:edited', 'pty.read:idle'], UNVERIFIED],

    // A write that submits no command repeats an older exit code.
    [['write_file:edited', ['pty:idle', { input: '' }]], UNVERIFIED],
    [['write_file:edited', ['pty:idle', { input: '  \n  ' }]], UNVERIFIED],
    [['write_file:edited', ['pty:idle', { input: '# ok' }]], UNVERIFIED],
    [['write_file:edited', ['pty:idle', { input: 'test', enter: false }]], UNVERIFIED],
    [['write_file:edited', ['pty:idle', { input: '# ok\ntest', enter: false }]], UNVERIFIED],
    [['write_file:edited', ['pty:running', { input: 'test', enter: false }], 'pty.read:idle'], UNVERIFIED],
    [['write_file:edited', ['pty:exitedNonZero', { input: '' }]], UNVERIFIED],
    [['write_file:edited', 'bash:failed', ['pty:idle', { input: '' }]], FAILED],
    [['write_file:edited', 'bash:passed', ['pty:exitedNonZero', { input: '' }]], null],
    [['write_file:edited', ['pty:idle', { input: '# ok\ntest' }]], null],
    [['write_file:edited', ['pty:idle', { input: 'test\n', enter: false }]], null],

    // Input to a running check, even a bare Enter, continues that check.
    [['write_file:edited', 'pty:running', ['pty:idle', { input: '' }]], null],
    [['write_file:edited', 'pty:running', ['pty:idle', { input: 'y' }]], null],
    [['write_file:edited', 'pty:running', ['pty:exitedNonZero', { input: '' }]], FAILED],
    [['write_file:edited', 'pty:running', ['pty:running', { input: '' }], 'pty.read:idle'], null],

    // No check is final while a mutating command still runs.
    [['pty:mutatedRunning', 'bash:passed'], UNVERIFIED],
    [['pty:mutatedRunning', 'bash:failed', 'bash:passed'], UNVERIFIED],
    [['pty:mutatedRunning', 'bash:failed'], FAILED],
    [['pty.write@a:mutatedRunning', 'pty.write@b:idle'], UNVERIFIED],
    [['pty:mutatedRunning', ['pty:running', { input: 'y' }], 'bash:passed'], UNVERIFIED],
    [['pty:mutatedRunning', ['pty:idle', { input: 'y' }]], UNVERIFIED],
    [['pty:mutatedRunning', 'bash:passed', 'pty.read:idle', 'bash:passed'], null],
    [['pty:mutatedRunning', 'pty.close:closed'], UNVERIFIED],
    [['pty:mutatedRunning', 'pty.close:closed', 'bash:passed'], null],

    // However a mutating command ends, a check that overlapped it is out of date.
    ...overlapEndedBy('pty.read@a:idle'),
    ...overlapEndedBy('pty.close@a:closed'),
    ...overlapEndedBy('pty.start@a:idle'),
    [['pty.write@a:mutatedRunning', 'pty.write@b:running', 'pty.read@b:idle', 'pty.close@a:closed'], UNVERIFIED],
    // Closing a session that was only checking leaves other checks alone.
    [
      ['write_file:edited', 'pty.write@a:running', 'pty.write@b:running', 'pty.close@a:closed', 'pty.read@b:idle'],
      null,
    ],

    // A check that an edit made out of date changes nothing when it finishes.
    [['pty:running', 'write_file:edited', 'pty.read:exitedNonZero'], UNVERIFIED],
    [['pty:running', 'write_file:edited', 'bash:passed', 'pty.read:idle'], null],
    [['pty:running', 'write_file:edited', 'bash:passed', 'pty.read:exitedNonZero'], null],
    [['pty:running', 'write_file:edited', 'bash:failed', 'pty.read:idle'], FAILED],
    [['pty:running', 'write_file:edited', ['pty:idle', { input: 'y' }]], UNVERIFIED],
    [['pty:running', 'write_file:edited', 'bash:passed', ['pty:idle', { input: 'y' }]], null],
    [['pty:running', 'write_file:edited', 'pty.read:idle', 'pty:idle'], null],

    // A background launch has not finished, so it has not passed.
    [['write_file:edited', 'bash:backgroundStarting'], UNVERIFIED],
    [['write_file:edited', 'bash:backgroundReady'], UNVERIFIED],
    [['write_file:edited', 'bash:backgroundExited'], UNVERIFIED],
    [['write_file:edited', 'bash:backgroundFailed'], FAILED],
    [['write_file:edited', 'bash:passed', 'bash:backgroundReady'], null],
    [['write_file:edited', 'bash:backgroundReady', 'bash:passed'], null],

    // A successful edit after a failed check makes that failure out of date.
    [['write_file:edited', 'bash:failed', 'edit_file:edited'], UNVERIFIED],
    [['write_file:edited', 'bash:failed', 'bash:mutated'], UNVERIFIED],
    [['bash:mutatedAndFailed', 'bash:mutated'], UNVERIFIED],
  ]
  for (const [calls, expected] of cases) {
    test(`${JSON.stringify(calls)} ->${expected ?? 'no nudge'}`, () => {
      const nudge = track(calls).consumeNudge(finishing)
      if (expected === null) expect(nudge).toBeNull()
      else expect(nudge).toStartWith(expected)
    })
  }

  for (const command of [
    'pwd',
    'echo "bun test; ok"',
    'ls -la',
    'true',
    'pwd && /bin/ls; printf ok',
    '# test',
    'echo "$(bun test)"',
    '/usr/local/bin/true',
  ]) {
    test(`${command} cannot verify an edit or erase a failed check`, () => {
      const edited = track(['write_file:edited'])
      edited.record('bash', RESULTS.passed, { command })
      expect(edited.consumeNudge(finishing)).toStartWith(UNVERIFIED)

      const failed = track(['write_file:edited', 'bash:failed'])
      failed.record('bash', RESULTS.passed, { command })
      expect(failed.consumeNudge(finishing)).toStartWith(FAILED)
    })
  }

  for (const command of [
    'bun test || true',
    './verify||:',
    './verify || exit 0',
    'test -s output || /bin/true',
    'bun test; echo ok',
    './verify\nprintf done',
    'cd src && ./verify || echo failed && pwd',
    'bun test || exit 0',
    'bun test; exit 0',
    'bun test || /usr/local/bin/true',
    'bun test || command true',
    'bun test || git diff --check',
    'bun test; test -n ok',
    'bun test | tee out.log',
    'bun test |& tee out.log',
    'bun test & echo started',
    'bun test &',
    '(bun test; echo ok)',
    'set -e; set +e; bun test; echo ok',
    'set -e; bun test && echo ok; echo done',
    'set -e; bun test || true',
    './verify # echo ok\necho ok',
    'bun test || false | cat',
    'bun test || exit 1 | tee out.log',
    'bun test # $(\necho ok # )',
    'bun test # `\necho ok # `',
    'set -- -e; bun test; echo ok',
    'set -euo pipefail; set +o pipefail; bun test | cat',
    "bun test '$(' || echo ')'",
    'bun test # <<true\necho ok\ntrue',
    'set args -e; bun test; echo ok',
    'bun test a\\ # || echo ok',
    'bun test \\( || true',
    'set -e | cat; bun test; echo ok',
    '(set -e); test -f missing; echo ok',
    '(true; set -e); test -f missing; echo ok',
    'set -e; (set +e; bun test; echo ok)',
    'bun test || exit 256',
    'set -e; (test -f missing; echo ok) && echo done',
    '(set -e; bun test; echo ok)',
  ]) {
    test(`${command} cannot establish a pass`, () => {
      const edited = track(['write_file:edited'])
      edited.record('bash', RESULTS.passed, { command })
      expect(edited.consumeNudge(finishing)).toStartWith(UNVERIFIED)
      const failed = track(['write_file:edited', 'bash:failed'])
      failed.record('bash', RESULTS.passed, { command })
      expect(failed.consumeNudge(finishing)).toStartWith(FAILED)
      const write: Step = ['pty:running', { input: command }]
      expect(track(['write_file:edited', write, 'pty.read:idle']).consumeNudge(finishing)).toStartWith(UNVERIFIED)
    })
  }

  test('masked success leaves a clean run alone and a real retry can still pass', () => {
    const masked: Step = ['pty:idle', { input: './verify || true' }]
    expect(track(['write_file:edited', 'bash:passed', masked]).consumeNudge(finishing)).toBeNull()
    expect(track(['write_file:edited', 'bash:failed', masked]).consumeNudge(finishing)).toStartWith(FAILED)
    const retry: Step = ['pty:idle', { input: `grep -q '; echo ok' output && echo done` }]
    expect(track(['write_file:edited', 'bash:failed', masked, retry]).consumeNudge(finishing)).toBeNull()
  })

  test('PTY retains the submitted command classification through reads and further input', () => {
    const listing: Step = ['pty:running', { input: 'ls\ntest -s output', enter: false }]
    expect(track(['write_file:edited', listing, 'pty.read:idle']).consumeNudge(finishing)).toStartWith(UNVERIFIED)
    expect(track(['write_file:edited', 'bash:failed', listing, 'pty:idle']).consumeNudge(finishing)).toStartWith(FAILED)
    expect(track(['write_file:edited', ['pty:idle', { input: 'pwd' }]]).consumeNudge(finishing)).toStartWith(UNVERIFIED)
  })

  for (const command of [
    'test -s output',
    'echo sample | grep -q sample',
    'cd src && ./verify',
    './cat',
    'bin/date',
    'git diff --check',
    'bun test && echo ok',
    'echo setup; ./verify',
    `grep -q '|| true' output`,
    'test -n "; echo ok"',
    './verify # || true',
    './verify || exit 1',
    './verify || false',
    './verify; exit $?',
    './verify # echo ok\n&& echo ok',
    'bun test && \\\necho ok',
    'bun test &&\necho ok',
    'set -e; bun test; echo ok',
    'set -e; set +u; bun test; echo ok',
    'set -e; (set +e); bun test; echo ok',
    'set -e; test -n ok; (echo done)',
    'set -e; test -n ok; (echo done; echo bye)',
    'set -o pipefail; bun test || false | cat',
    'set -euo pipefail\nbun test | tee out.log\necho ok',
    './verify 2>&1',
    '{ ./verify; }',
    'diff <(sort a | uniq) b',
    "python3 - <<'EOF'\nassert True\nprint('ok')\nEOF",
  ]) {
    test(`${command} can fail and then pass on retry`, () => {
      const tracker = track(['write_file:edited', 'bash:passed'])
      tracker.record('bash', RESULTS.failed, { command })
      expect(tracker.consumeNudge(finishing)).toStartWith(FAILED)
      const retry = track(['write_file:edited'])
      retry.record('bash', RESULTS.failed, { command })
      retry.record('bash', RESULTS.passed, { command })
      expect(retry.consumeNudge(finishing)).toBeNull()
    })
  }

  test('PTY keeps a failed check through a masked command read later', () => {
    const masked: Step = ['pty:running', { input: 'bun test | tee out.log' }]
    const tracker = track(['write_file:edited', 'bash:failed', masked, 'pty.read:idle'])
    expect(tracker.consumeNudge(finishing)).toStartWith(FAILED)
  })

  test('a failed display command does not invalidate a completed check', () => {
    const tracker = track(['write_file:edited', 'bash:passed'])
    tracker.record('bash', RESULTS.failed, { command: 'cat missing.txt' })
    expect(tracker.consumeNudge(finishing)).toBeNull()
  })

  test('both reminders ask for independent checks against the request', () => {
    for (const tracker of [track(['write_file:edited']), track(['write_file:edited', 'bash:failed'])]) {
      const reminder = tracker.consumeNudge(finishing)
      expect(reminder).toContain('public interface')
      expect(reminder).toContain('end state')
      expect(reminder).toContain('assumptions')
      expect(reminder).toContain('self-consistency')
    }
  })

  test('shell results distinguish an actual edit from a test runner with write capability', () => {
    const tracker = new MinimalVerificationTracker()
    tracker.record('bash', RESULTS.mutated, { command: 'echo updated > a.ts' })
    tracker.record('bash', RESULTS.failed, { command: 'bun test' })
    tracker.record('bash', RESULTS.passed, { command: 'bun test' })
    expect(tracker.consumeNudge(finishing)).toBeNull()
  })

  test('a reported mutation overrides a read-only command profile', () => {
    const tracker = new MinimalVerificationTracker()
    tracker.record('bash', RESULTS.mutated, { command: 'cat a.ts' })
    expect(tracker.consumeNudge(finishing)).toStartWith(UNVERIFIED)
  })

  test('a withheld nudge is not used up, and a sent one is', () => {
    const tracker = track(['write_file:edited'])
    for (const blocked of [
      { executionProfile: 'direct' as const },
      { executionProfile: undefined },
      { hasCompletionPolicy: true },
      { stopReason: 'max_tokens' },
      { toolCallCount: 1 },
      { remainingSteps: 2 },
    ]) {
      expect(tracker.consumeNudge({ ...finishing, ...blocked })).toBeNull()
    }
    expect(tracker.consumeNudge({ ...finishing, remainingSteps: 3 })).toStartWith(UNVERIFIED)
    tracker.record('bash', RESULTS.failed)
    expect(tracker.consumeNudge(finishing)).toBeNull()
  })
})
