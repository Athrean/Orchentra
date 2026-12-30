import { describe, expect, test } from 'bun:test'
import {
  canEffectsRunConcurrently,
  type CapabilityEffect,
  inferToolEffects,
  isEffectParallelCommutative,
} from '../src/permissions/effects'
import { normalizeToolScheduling } from '../src/runtime/tools'
import { runScenario } from './support/scenario'

const pure = normalizeToolScheduling({
  pure: true,
  idempotent: true,
  concurrencySafe: true,
  resourceClass: 'filesystem',
})

function infer(name: string, input?: unknown): ReadonlySet<CapabilityEffect> {
  return inferToolEffects({ name, input })
}

describe('tool effects', () => {
  for (const [names, expected] of [
    [['read_file', 'glob', 'glob_search', 'grep', 'grep_search', 'list_dir'], ['fs:read']],
    [
      ['write_file', 'edit_file', 'apply_patch', 'notebook_edit'],
      ['fs:read', 'fs:write'],
    ],
    [['web_fetch', 'web_search'], ['net:io']],
    [['ask_user'], ['ui:prompt']],
    [['todo_write', 'enter_plan_mode', 'exit_plan_mode', 'context_read', 'context_store'], ['context:mutate']],
  ] as const) {
    for (const name of names) {
      test(name, () => expect(infer(name)).toEqual(new Set(expected)))
    }
  }

  test('bash must prove the whole command read-only', () => {
    expect(infer('bash', { command: 'cat a | wc -l' })).toEqual(new Set(['fs:read', 'proc:exec']))
    const tooDeep = 'echo $('.repeat(120) + 'ls' + ')'.repeat(120)
    for (const command of [undefined, 123, '', '   ', 'echo x > file', 'ls && touch x', tooDeep]) {
      expect(infer('bash', { command })).toEqual(new Set(['fs:read', 'fs:write', 'proc:exec']))
    }
  })

  test('incomplete commands cannot authorize a read-only launch', () => {
    for (const command of ['cat "file', 'echo $(ls', 'ls &&', 'cat a |', 'ls <', 'echo `pwd', 'ls\\']) {
      expect(infer('bash', { command }).has('fs:write')).toBe(true)
      expect(infer('pty', { action: 'start', command }).has('fs:write')).toBe(true)
    }
    for (const command of ['cat "file name"', "echo 'a | b'", 'echo "$(pwd)"']) {
      expect(infer('bash', { command }).has('fs:write')).toBe(false)
    }
  })

  test('session polls and read-only starts still hold the session', () => {
    expect(infer('pty', { action: 'status' })).toEqual(new Set(['pty:session']))
    for (const data of ['', undefined]) {
      expect(infer('pty', { action: 'write', data, enter: false })).toEqual(new Set(['pty:session', 'fs:read']))
      expect(infer('pty', { action: 'start', command: 'ls', data })).toEqual(
        new Set(['pty:session', 'fs:read', 'proc:exec']),
      )
    }
  })

  test('pty writes that press Enter fail closed', () => {
    for (const input of [
      { action: 'write', data: '' },
      { action: 'write', data: '', enter: true },
      { action: 'write', input: '', enter: true },
      { action: 'write', data: undefined, input: undefined },
    ]) {
      expect(infer('pty', input)).toEqual(new Set(['pty:session', 'fs:read', 'fs:write', 'proc:exec']))
    }
    expect(infer('pty', { action: 'write', input: '', enter: false })).toEqual(new Set(['pty:session', 'fs:read']))
  })

  test('typed input and unrecognized session operations fail closed', () => {
    for (const input of [
      null,
      { action: 'close' },
      { action: 'unknown' },
      { action: 'start', command: '' },
      { action: 'start', command: 'touch x' },
      { action: 'start', command: 'ls', data: '\n' },
      { action: 'write', data: 'ls' },
      { action: 'write', input: 'ls', data: '' },
    ]) {
      expect(infer('pty', input)).toEqual(new Set(['pty:session', 'fs:read', 'fs:write', 'proc:exec']))
    }
  })

  test('write-capable shell commands fail closed', () => {
    for (const command of [
      'cat a | tee b',
      'find . -delete',
      'find . -exec rm {} \\;',
      'find . -execdir rm {} +',
      'find . -ok rm {} \\;',
      'find . -okdir rm {} \\;',
      'find . -fprint out.txt',
      'find . -fprintf out.txt %p',
      'find . -fls out.txt',
      'env rm -rf build',
      'sort -o out.txt input.txt',
      'sort --output out.txt input.txt',
      'sed -i s/a/b/ file.txt',
      'sed -i.bak s/a/b/ file.txt',
      'sed --in-place s/a/b/ file.txt',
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
      expect(infer('bash', { command }), command).toEqual(new Set(['fs:read', 'fs:write', 'proc:exec']))
      expect(infer('pty', { action: 'start', command }), command).toEqual(
        new Set(['pty:session', 'fs:read', 'fs:write', 'proc:exec']),
      )
    }
  })

  test('only trusted scheduling facts narrow custom tool effects', () => {
    const call = { name: 'mcp__lookup', input: { readOnly: true, scheduling: pure } }
    expect(inferToolEffects(call)).toEqual(new Set(['fs:read', 'fs:write', 'proc:exec', 'net:io']))
    expect(inferToolEffects(call, pure)).toEqual(new Set(['fs:read']))
  })

  test('interactive and browser tools fail closed despite pure metadata', () => {
    for (const resourceClass of ['interactive', 'browser'] as const) {
      const scheduling = normalizeToolScheduling({
        pure: true,
        idempotent: true,
        concurrencySafe: true,
        resourceClass,
      })
      const effects = inferToolEffects({ name: 'mcp__action', input: {} }, scheduling)
      expect(effects).toEqual(new Set(['fs:read', 'fs:write', 'proc:exec', 'net:io']))
      expect(isEffectParallelCommutative(effects)).toBe(false)
    }
  })
})

describe('concurrency contracts', () => {
  const read = infer('read_file')
  test('empty declarations cannot authorize overlap', () => {
    expect(isEffectParallelCommutative(new Set())).toBe(false)
    expect(() => canEffectsRunConcurrently(new Set(), read)).toThrow('non-empty')
    expect(() => canEffectsRunConcurrently(read, new Set())).toThrow('non-empty')
  })

  test('reads, execution and network effects commute in any combination', () => {
    const sets = [read, infer('bash', { command: 'ls' }), infer('web_fetch')]
    for (const a of sets) for (const b of sets) expect(canEffectsRunConcurrently(a, b)).toBe(true)
  })

  for (const exclusive of ['fs:write', 'pty:session', 'context:mutate', 'ui:prompt'] as const) {
    test(`${exclusive} excludes every peer in either order`, () => {
      const barrier = new Set<CapabilityEffect>(['fs:read', exclusive])
      expect(isEffectParallelCommutative(barrier)).toBe(false)
      expect(canEffectsRunConcurrently(read, barrier)).toBe(false)
      expect(canEffectsRunConcurrently(barrier, read)).toBe(false)
      expect(canEffectsRunConcurrently(barrier, barrier)).toBe(false)
    })
  }
})

// Give every tool identical scheduling facts so only the effect gate can break the batch.
for (const [name, input] of [
  ['write_file', {}],
  ['edit_file', {}],
  ['apply_patch', {}],
  ['pty', { action: 'status' }],
  ['ask_user', {}],
  ['todo_write', {}],
  ['context_read', {}],
  ['bash', { command: 'touch x' }],
  ['bash', { command: 'ls &&' }],
  ['bash', {}],
] as const) {
  test(`${name} ${JSON.stringify(input)} stops dispatch despite parallel-safe metadata`, async () => {
    const calls = [
      { id: 'a', name: 'custom_lookup', input: {} },
      { id: 'b', name: 'bash', input: { command: 'ls' } },
      { id: 'c', name, input },
      { id: 'd', name: 'read_file', input: {} },
    ]
    const log: string[] = []
    await runScenario({
      name: 'effect barrier',
      input: 'go',
      turns: [
        [...calls.map((call) => ({ kind: 'tool-use' as const, call })), { kind: 'finish', stopReason: 'tool_use' }],
        [{ kind: 'finish', stopReason: 'end_turn' }],
      ],
      tools: {
        list: () => [],
        has: () => true,
        scheduling: () => pure,
        execute: async (tool) => {
          log.push(tool)
          await Bun.sleep(1)
          log.push('done')
          return { content: 'ok', isError: false }
        },
      },
      expect: {},
    })
    expect(log).toEqual(['custom_lookup', 'bash', 'done', 'done', name, 'done', 'read_file', 'done'])
  })
}
