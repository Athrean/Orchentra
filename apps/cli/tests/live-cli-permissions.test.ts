import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PermissionMode, Provider, RuntimeEvent } from '@orchentra/cli-core'
import { DefaultToolRegistry } from '@orchentra/cli-tools'
import { CliCoreHookAdapter } from '../src/hooks/cli-core-adapter'
import { LiveCli, type ModelResolver } from '../src/live-cli'
import type { AskUser, PromptRequest } from '@orchentra/cli-core'
import { scriptedProvider as fakeProvider, sharedState } from './support/provider'

describe('LiveCli permissions', () => {
  test('allow mode returns a hard denial without waiting for UI acknowledgment', async () => {
    await checkHardDenial('allow', [])
  })

  const modes: PermissionMode[] = ['prompt', 'read-only', 'workspace-write', 'danger-full-access']
  test.each(modes)('hard denial still notifies after switching from allow to %s', async (mode) => {
    await checkHardDenial(mode, ['destructive pattern: shred'])
  })

  async function checkHardDenial(mode: PermissionMode, expectedNotices: string[]): Promise<void> {
    const provider = fakeProvider([
      [
        { kind: 'tool-use', call: { id: 'probe', name: 'bash', input: { command: 'shred' } } },
        { kind: 'finish', stopReason: 'tool_use' },
      ],
      [{ kind: 'finish', stopReason: 'end_turn' }],
    ])
    let executions = 0
    const cli = new LiveCli({
      model: 'test-model',
      permissionMode: mode === 'allow' ? 'prompt' : 'allow',
      provider,
      resolveModel: (model) => ({ model, provider, providerName: 'test' }),
      tools: new DefaultToolRegistry([
        {
          name: 'bash',
          description: 'inert permission probe',
          level: 'admin',
          inputSchema: { type: 'object' },
          execute: async () => {
            executions++
            return { content: 'ran', isError: false }
          },
        },
      ]),
      cwd: mkdtempSync(join(tmpdir(), 'orchentra-live-perms-')),
      sessionId: 'test-session',
      sharedState: sharedState(),
    })
    const events: RuntimeEvent[] = []
    const notices: string[] = []
    cli.setEventSink((event) => {
      events.push(event)
    })
    cli.setNotifyDeny(async ({ reason }) => {
      notices.push(reason)
      if (mode === 'allow') return new Promise<void>(() => {})
    })
    cli.setPermissionMode(mode)
    await cli.runTurn('check permissions')

    const reason = 'destructive pattern: shred'
    expect(executions).toBe(0)
    expect(notices).toEqual(expectedNotices)
    expect(events.find((event) => event.kind === 'tool_result')).toMatchObject({
      result: { isError: true, content: `permission denied: ${reason}` },
    })
  }

  test('passes registry-derived tool requirements into the runtime enforcer', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'orchentra-live-perms-'))
    const provider = fakeProvider([
      [
        { kind: 'tool-use', call: { id: 'tc1', name: 'admin_probe', input: { url: 'https://example.com' } } },
        { kind: 'finish', stopReason: 'tool_use' },
      ],
      [{ kind: 'finish', stopReason: 'end_turn' }],
    ])
    const resolveModel: ModelResolver = (model) => ({ model, provider, providerName: 'test' })
    const cli = new LiveCli({
      model: 'test-model',
      permissionMode: 'workspace-write',
      provider,
      resolveModel,
      tools: new DefaultToolRegistry([
        {
          name: 'admin_probe',
          description: 'test permission escalation',
          level: 'admin',
          inputSchema: { type: 'object' },
          execute: async () => ({ content: 'ran', isError: false }),
        },
      ]),
      cwd,
      sessionId: 'test-session',
      sharedState: sharedState(),
    })

    const events: RuntimeEvent[] = []
    let prompt: PromptRequest | undefined
    cli.setEventSink((event) => {
      events.push(event)
    })
    cli.setAskToolUser((async (request) => {
      prompt = request
      return 'deny'
    }) as AskUser)

    await cli.runTurn('fetch a page')

    expect(prompt?.toolName).toBe('admin_probe')
    expect(prompt?.requiredMode).toBe('danger-full-access')
    expect(prompt?.currentMode).toBe('workspace-write')
    const result = events.find((event) => event.kind === 'tool_result')
    expect(result).toMatchObject({ kind: 'tool_result', result: { isError: true } })
  })

  test.each([
    ['rules', 'permissions.json', { version: 1, rules: [{ tool: 'bash', pattern: 'git push*', decision: 'deny' }] }],
    [
      'pre-tool hooks',
      'hooks.json',
      { version: 1, hooks: [{ event: 'pre_tool_use', tools: ['bash'], command: '! grep -q "git push"' }] },
    ],
  ])('deny %s reach the reviewer replays of the completion gate', async (_kind, file, config) => {
    const cwd = mkdtempSync(join(tmpdir(), 'orchentra-replay-perms-'))
    mkdirSync(join(cwd, '.orchentra'))
    writeFileSync(join(cwd, '.orchentra', file), JSON.stringify(config))
    // Reviewers try the denied command first; everyone then verifies and stops.
    const provider: Provider = {
      async *stream(request) {
        const reviewer = request.systemStatic.includes('reviewer sub-agent')
        const script = reviewer ? ['git push origin main', 'bun test'] : ['bun test']
        const command = script[request.messages.filter((message) => message.role === 'tool').length]
        if (command) yield { kind: 'tool-use', call: { id: `call-${command}`, name: 'bash', input: { command } } }
        yield { kind: 'finish', stopReason: command ? 'tool_use' : 'end_turn' }
      },
    }
    const ran: string[] = []
    const cli = new LiveCli({
      model: 'test-model',
      permissionMode: 'workspace-write',
      provider,
      resolveModel: (model) => ({ model, provider, providerName: 'test' }),
      tools: new DefaultToolRegistry([
        {
          name: 'bash',
          description: 'test shell',
          level: 'admin',
          inputSchema: { type: 'object' },
          execute: async (args) => {
            ran.push((args as { command: string }).command)
            return { content: 'ok', isError: false, evidence: [{ kind: 'exit-status', summary: 'exit code 0' }] }
          },
        },
      ]),
      cwd,
      hookRunner: new CliCoreHookAdapter(cwd),
      sessionId: 'test-session',
      sharedState: sharedState(),
    })
    cli.setEventSink(() => {})
    let prompts = 0
    cli.setAskToolUser(async () => {
      prompts++
      return 'allow-once'
    })
    cli.setNotifyDeny(async () => {})
    cli.setNotifyPolicy(async () => {})

    const result = await cli.runTurn('verify it', { verify: true })

    expect(result).toEqual({ ok: true, reason: 'stop' })
    // One root run plus three replays, and only the root run may prompt.
    expect(ran).toEqual(['bun test', 'bun test', 'bun test', 'bun test'])
    expect(prompts).toBe(1)
  })
})
