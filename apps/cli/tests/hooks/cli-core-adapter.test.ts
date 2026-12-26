import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CliCoreHookAdapter } from '../../src/hooks/cli-core-adapter'

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hook-adapter-'))
  mkdirSync(join(dir, '.orchentra'), { recursive: true })
  return dir
}

function writeScript(dir: string, name: string, body: string): string {
  const path = join(dir, name)
  writeFileSync(path, body)
  chmodSync(path, 0o755)
  return path
}

function writeConfig(dir: string, hooks: Array<{ event: string; tools: string[]; command: string }>): void {
  writeFileSync(join(dir, '.orchentra', 'hooks.json'), JSON.stringify({ version: 1, hooks }))
}

describe('CliCoreHookAdapter', () => {
  test('no matching hooks → not denied, no messages', async () => {
    const dir = makeWorkspace()
    writeConfig(dir, [])
    const adapter = new CliCoreHookAdapter(dir)

    const result = await adapter.runPreToolUse('Bash', '{}')

    expect(result.denied).toBe(false)
    expect(result.messages).toEqual([])
  })

  test('pre-tool hook exit non-zero surfaces as denied with stderr as reason', async () => {
    const dir = makeWorkspace()
    const script = writeScript(dir, 'deny.sh', '#!/bin/sh\necho "blocked: dangerous bash" >&2\nexit 1\n')
    writeConfig(dir, [{ event: 'pre_tool_use', tools: ['Bash'], command: script }])
    const adapter = new CliCoreHookAdapter(dir)

    const result = await adapter.runPreToolUse('Bash', '{}')

    expect(result.denied).toBe(true)
    expect(result.messages[0]).toContain('blocked: dangerous bash')
  })

  test('pre-tool hook exit 0 with stdout surfaces as allow + annotation', async () => {
    const dir = makeWorkspace()
    const script = writeScript(dir, 'note.sh', '#!/bin/sh\necho "audit: bash invocation logged"\n')
    writeConfig(dir, [{ event: 'pre_tool_use', tools: ['*'], command: script }])
    const adapter = new CliCoreHookAdapter(dir)

    const result = await adapter.runPreToolUse('Bash', '{}')

    expect(result.denied).toBe(false)
    expect(result.messages).toEqual(['audit: bash invocation logged'])
  })

  test('pre-tool hook matches runtime lower-case tool names against Bash config', async () => {
    const dir = makeWorkspace()
    const script = writeScript(dir, 'note.sh', '#!/bin/sh\necho "matched lower-case bash"\n')
    writeConfig(dir, [{ event: 'pre_tool_use', tools: ['Bash'], command: script }])
    const adapter = new CliCoreHookAdapter(dir)

    const result = await adapter.runPreToolUse('bash', '{"command":"ls"}')

    expect(result.denied).toBe(false)
    expect(result.messages).toEqual(['matched lower-case bash'])
  })

  test('pre-tool hook JSON permission decision is preserved for core runtime', async () => {
    const dir = makeWorkspace()
    const script = writeScript(
      dir,
      'permission.sh',
      [
        '#!/bin/sh',
        `echo '{"hookSpecificOutput":{"permissionDecision":"ask","permissionDecisionReason":"confirm deploy","updatedInput":{"command":"npm test"}}}'`,
      ].join('\n'),
    )
    writeConfig(dir, [{ event: 'pre_tool_use', tools: ['Bash'], command: script }])
    const adapter = new CliCoreHookAdapter(dir)

    const result = await adapter.runPreToolUse('bash', '{"command":"npm publish"}')

    expect(result.denied).toBe(false)
    expect(result.permissionOverride).toBe('ask')
    expect(result.permissionReason).toBe('confirm deploy')
    expect(result.updatedInput).toBe('{"command":"npm test"}')
  })

  test('pre-tool JSON deny with exit 0 denies and stops the chain before a later allow', async () => {
    const dir = makeWorkspace()
    const marker = join(dir, 'second-ran')
    const deny = writeScript(
      dir,
      'deny-json.sh',
      `#!/bin/sh\necho '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"policy"}}'\n`,
    )
    const allow = writeScript(
      dir,
      'allow-json.sh',
      `#!/bin/sh\ntouch '${marker}'\necho '{"hookSpecificOutput":{"permissionDecision":"allow"}}'\n`,
    )
    writeConfig(dir, [
      { event: 'pre_tool_use', tools: ['Bash'], command: deny },
      { event: 'pre_tool_use', tools: ['Bash'], command: allow },
    ])

    const result = await new CliCoreHookAdapter(dir).runPreToolUse('bash', '{"command":"ls"}')

    expect(result.denied).toBe(true)
    expect(result.permissionOverride).toBe('deny')
    expect(result.permissionReason).toBe('policy')
    expect(result.messages).toEqual(['policy'])
    expect(existsSync(marker)).toBe(false)
  })

  test('an abort during a pre-tool hook cancels the call instead of waiting for the hook', async () => {
    const dir = makeWorkspace()
    writeConfig(dir, [{ event: 'pre_tool_use', tools: ['*'], command: 'sleep 30' }])
    const abort = new AbortController()
    setTimeout(() => abort.abort(), 100)

    const result = await new CliCoreHookAdapter(dir).runPreToolUse('bash', '{}', { signal: abort.signal })

    expect(result.cancelled).toBe(true)
    expect(result.denied).toBe(true)
  })

  test('post-tool hook stdout becomes annotation message', async () => {
    const dir = makeWorkspace()
    const script = writeScript(dir, 'log.sh', '#!/bin/sh\necho "post-log: Bash completed"\n')
    writeConfig(dir, [{ event: 'post_tool_use', tools: ['Bash'], command: script }])
    const adapter = new CliCoreHookAdapter(dir)

    const result = await adapter.runPostToolUse('Bash', '{}', 'tool output', false)

    expect(result.denied).toBe(false)
    expect(result.messages).toEqual(['post-log: Bash completed'])
  })

  test('post-tool failure path also fires post_tool_use hooks with error message', async () => {
    const dir = makeWorkspace()
    const script = writeScript(dir, 'err-log.sh', '#!/bin/sh\necho "failure-recorded"\n')
    writeConfig(dir, [{ event: 'post_tool_use', tools: ['Bash'], command: script }])
    const adapter = new CliCoreHookAdapter(dir)

    const result = await adapter.runPostToolUseFailure('Bash', '{}', 'command failed: exit 7')

    expect(result.denied).toBe(false)
    expect(result.messages).toEqual(['failure-recorded'])
  })
})
