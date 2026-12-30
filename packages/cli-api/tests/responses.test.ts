import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSystemPrompt, ConversationRuntime, type ProviderRequest, type ThinkingBlock } from '@orchentra/cli-core'
import {
  buildResponsesBody,
  CODEX_BACKEND_URL,
  CodexBackendProvider,
  OPENAI_RESPONSES_CONFIG,
  ResponsesProvider,
  saveCredential,
  ZEN_GO_RESPONSES_CONFIG,
  ZEN_RESPONSES_CONFIG,
} from '../src/index'

const model = 'gpt-6.3-astra'
const image = { mediaType: 'image/png', data: 'YWJj' }
const imagePart = { type: 'input_image', image_url: 'data:image/png;base64,YWJj' }
const completed = { type: 'response.completed', response: { model } }
const openAiSource = `OpenAI:${OPENAI_RESPONSES_CONFIG.defaultBaseUrl}`

function request(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model,
    systemStatic: 'system',
    systemDynamic: '',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxOutputTokens: 1024,
    ...overrides,
  }
}

describe('Responses request', () => {
  test.each(['gpt-5.2', 'gpt-5.10', 'gpt-6.3-astra', 'codex-mini'])('enables xhigh on %s', (model) => {
    for (const effort of ['xhigh', 'max'] as const) {
      expect(buildResponsesBody(request({ model, effort }))).toMatchObject({
        reasoning: { effort: 'xhigh', summary: 'auto' },
        include: ['reasoning.encrypted_content'],
      })
    }
  })

  test.each(['gpt-5', 'gpt-5.0', 'gpt-5.1', 'o3', 'grok-4.6', 'muse-spark-1.3'])('caps effort on %s', (model) => {
    for (const effort of ['xhigh', 'max'] as const) {
      expect(buildResponsesBody(request({ model, effort })).reasoning).toEqual({ effort: 'high', summary: 'auto' })
    }
  })

  test('keeps optional fields off for plain requests and skips signed thinking', () => {
    const messages = [
      { role: 'assistant' as const, content: 'ok', thinking: [{ thinking: 'private', signature: 'sig' }] },
    ]
    expect(buildResponsesBody(request({ messages }))).toEqual({
      model,
      stream: true,
      store: false,
      instructions: 'system',
      max_output_tokens: 1024,
      input: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
    })
  })

  test('the standalone builder accepts only untagged and default OpenAI reasoning', () => {
    const thinking = [
      { thinking: '', encryptedContent: 'legacy' },
      { thinking: '', encryptedContent: 'openai', encryptedSource: openAiSource },
      { thinking: '', encryptedContent: 'other', encryptedSource: 'OpenAI:https://other.test/v1' },
    ]
    const body = buildResponsesBody(request({ messages: [{ role: 'assistant', content: '', thinking }] }))
    expect(body.input).toEqual([
      { type: 'reasoning', encrypted_content: 'legacy', summary: [] },
      { type: 'reasoning', encrypted_content: 'openai', summary: [] },
    ])
    expect(body.include).toEqual(['reasoning.encrypted_content'])
  })

  test('sends user images with or without text and rejects them on text-only models', () => {
    const messages: ProviderRequest['messages'] = [
      { role: 'user', content: 'look', images: [image] },
      { role: 'user', content: '', images: [image] },
    ]
    expect(buildResponsesBody(request({ messages })).input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'look' }, imagePart] },
      { role: 'user', content: [imagePart] },
    ])
    expect(() => buildResponsesBody(request({ messages, model: 'muse-spark-1.3' }))).toThrow(/does not support image/)
  })
})

describe('Responses streams', () => {
  const originalFetch = globalThis.fetch
  const saved = new Map<string, string | undefined>()
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'orchentra-responses-'))
    for (const key of ['XDG_CONFIG_HOME', 'CODEX_HOME', 'OPENAI_API_KEY', 'OPENAI_BASE_URL']) {
      saved.set(key, process.env[key])
    }
    process.env['XDG_CONFIG_HOME'] = home
    process.env['CODEX_HOME'] = home
    process.env['OPENAI_API_KEY'] = ''
    process.env['OPENAI_BASE_URL'] = ''
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(home, { recursive: true, force: true })
  })

  function mockStreams(...turns: object[][]) {
    const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = []
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const events = turns[calls.length]!
      calls.push({ url, headers: new Headers(init.headers), body: JSON.parse(init.body as string) })
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))
    }) as typeof fetch
    return calls
  }

  test.each(['OpenAI', 'Codex'])('%s replays encrypted reasoning across a real runtime tool turn', async (backend) => {
    const calls = mockStreams(
      [
        { type: 'response.created', response: { model: `${model}-2026-01-01` } },
        { type: 'response.reasoning_summary_text.delta', delta: 'Inspect' },
        { type: 'response.reasoning_summary_text.delta', delta: ' state' },
        {
          type: 'response.output_item.done',
          item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_abc' },
        },
        {
          type: 'response.output_item.done',
          item: { type: 'reasoning', encrypted_content: 'enc_def', summary: [{ type: 'summary_text', text: 'Next' }] },
        },
        { type: 'response.output_text.delta', delta: 'Checking' },
        {
          type: 'response.output_item.done',
          item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'snapshot', arguments: '{}' },
        },
        completed,
      ],
      [{ type: 'response.output_text.delta', delta: 'Done' }, completed],
    )
    saveCredential('openai', { accessToken: 'test-token', extra: { source: 'codex-chatgpt' } })
    const provider =
      backend === 'Codex' ? new CodexBackendProvider() : new ResponsesProvider(OPENAI_RESPONSES_CONFIG, 'key')
    let thinking: ThinkingBlock[] | undefined
    const runtime = new ConversationRuntime(
      {
        model,
        effort: 'xhigh',
        sessionId: 'test',
        cwd: home,
        maxOutputTokens: 1024,
        contextWindowTokens: 100000,
        compactionThreshold: 0.7,
        keepRecentOnCompact: 4,
        budget: { maxSteps: 4, maxTokens: 100000 },
      },
      {
        provider: {
          stream(req) {
            if (!calls.length) return provider.stream(req)
            thinking = req.messages.find((message) => message.role === 'assistant')?.thinking
            // The history alone must keep encrypted reasoning enabled.
            return provider.stream({ ...req, effort: undefined })
          },
        },
        tools: {
          register: () => {},
          list: () => [{ name: 'snapshot', description: 'capture', inputSchema: { type: 'object' } }],
          has: (name) => name === 'snapshot',
          execute: async () => ({ content: 'captured', isError: false, images: [image] }),
        },
        systemPrompt: buildSystemPrompt({ staticParts: ['system'], dynamicParts: [] }),
        traceSink: { append: () => {}, finalize: () => {} },
      },
    )
    const events = await Array.fromAsync(runtime.run({ userMessage: 'inspect' }))
    expect(events.filter((event) => event.kind === 'error')).toEqual([])
    expect(events.filter((event) => event.kind === 'reasoning').map((event) => event.delta)).toEqual([
      'Inspect',
      ' state',
    ])
    const encryptedSource = backend === 'Codex' ? `codex-chatgpt:${CODEX_BACKEND_URL}` : openAiSource
    expect(thinking).toEqual([
      { thinking: 'Inspect state', id: 'rs_1', encryptedContent: 'enc_abc', encryptedSource },
      { thinking: 'Next', encryptedContent: 'enc_def', encryptedSource },
    ])
    expect(calls).toHaveLength(2)
    const first = calls[0]!.body
    const second = calls[1]!.body
    expect(first.prompt_cache_key).toBeTruthy()
    expect(first.reasoning).toEqual({ effort: 'xhigh', summary: 'auto' })
    expect(second).not.toHaveProperty('reasoning')
    for (const { body } of calls) {
      expect(body).toMatchObject({
        store: false,
        parallel_tool_calls: true,
        include: ['reasoning.encrypted_content'],
        prompt_cache_key: first.prompt_cache_key,
      })
    }
    expect((second.input as unknown[]).slice(1)).toEqual([
      {
        type: 'reasoning',
        id: 'rs_1',
        encrypted_content: 'enc_abc',
        summary: [{ type: 'summary_text', text: 'Inspect state' }],
      },
      { type: 'reasoning', encrypted_content: 'enc_def', summary: [{ type: 'summary_text', text: 'Next' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Checking' }] },
      { type: 'function_call', call_id: 'call_1', name: 'snapshot', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'captured' },
      { role: 'user', content: [imagePart] },
    ])
  })

  test('switching from Zen to OpenAI drops foreign and untagged reasoning but keeps assistant text', async () => {
    const calls = mockStreams(
      [{ type: 'response.output_item.done', item: { type: 'reasoning', encrypted_content: 'enc_zen' } }, completed],
      [completed],
    )
    const zen = new ResponsesProvider(ZEN_RESPONSES_CONFIG, 'key', ZEN_RESPONSES_CONFIG.defaultBaseUrl)
    const events = await Array.fromAsync(zen.stream(request({ model: `zen/${model}` })))
    const item = events.find((event) => event.kind === 'reasoning-item')
    if (!item) throw new Error('missing reasoning item')
    expect(item.encryptedSource).toBe(`Zen:${ZEN_RESPONSES_CONFIG.defaultBaseUrl}#gpt`)
    const thinking = [
      { thinking: 'plan', encryptedContent: item.encryptedContent, encryptedSource: item.encryptedSource },
      { thinking: 'old', encryptedContent: 'untagged' },
    ]
    const openai = new ResponsesProvider(OPENAI_RESPONSES_CONFIG, 'key')
    await Array.fromAsync(openai.stream(request({ messages: [{ role: 'assistant', content: 'ok', thinking }] })))
    expect(calls[1]!.body.input).toEqual([
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
    ])
    expect(calls[1]!.body).not.toHaveProperty('include')
  })

  test.each([
    { from: 'go/grok-4.6', to: 'go/gpt-5.6-luna', replay: false },
    { from: 'go/gpt-5.6-luna', to: 'go/gpt-5.6-terra', replay: true },
  ])('switching from $from to $to sets encrypted reasoning replay to $replay', async ({ from, to, replay }) => {
    const reasoning = { type: 'reasoning', encrypted_content: 'enc_go', summary: [] }
    const calls = mockStreams(
      [{ type: 'response.output_item.done', item: reasoning }, { type: 'response.completed' }],
      [{ type: 'response.completed' }],
    )
    const go = new ResponsesProvider(ZEN_GO_RESPONSES_CONFIG, 'key')
    const events = await Array.fromAsync(go.stream(request({ model: from })))
    const item = events.find((event) => event.kind === 'reasoning-item')
    if (!item) throw new Error('missing reasoning item')
    const thinking = [{ thinking: '', encryptedContent: item.encryptedContent, encryptedSource: item.encryptedSource }]
    await Array.fromAsync(go.stream(request({ model: to, messages: [{ role: 'assistant', content: '', thinking }] })))
    expect(calls[1]!.body.input).toEqual(replay ? [reasoning] : [])
  })

  test.each([
    { event: { type: 'error', message: 'bad request' }, message: 'bad request' },
    { event: { type: 'error', error: { message: 'quota exceeded' } }, message: 'quota exceeded' },
    { event: { type: 'response.failed', response: { error: { message: 'overloaded' } } }, message: 'overloaded' },
    { event: { type: 'response.failed' }, message: 'OpenAI stream failed' },
  ])('reports a failed stream with the message "$message"', async ({ event, message }) => {
    mockStreams([event])
    const provider = new ResponsesProvider(OPENAI_RESPONSES_CONFIG, 'key')
    const stream = provider.stream(request())[Symbol.asyncIterator]()
    expect((await stream.next()).value).toEqual({ kind: 'finish', stopReason: 'error' })
    await expect(stream.next()).rejects.toThrow(`OpenAI API error: ${message}`)
  })

  test.each(['empty', 'after a tool call'])('a disconnect fails the turn (%s)', async (scenario) => {
    const call = { type: 'function_call', call_id: 'c', name: 'read', arguments: '{}' }
    mockStreams(scenario === 'empty' ? [] : [{ type: 'response.output_item.done', item: call }])
    const provider = new ResponsesProvider(OPENAI_RESPONSES_CONFIG, 'key')
    const stream = provider.stream(request())[Symbol.asyncIterator]()
    if (scenario !== 'empty') expect((await stream.next()).value.kind).toBe('tool-use')
    expect((await stream.next()).value).toEqual({ kind: 'finish', stopReason: 'error' })
    await expect(stream.next()).rejects.toThrow('OpenAI API error: stream ended before response.completed')
  })

  test('response.incomplete is a terminal event at the output limit', async () => {
    mockStreams([{ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }])
    const provider = new ResponsesProvider(OPENAI_RESPONSES_CONFIG, 'key')
    expect(await Array.fromAsync(provider.stream(request()))).toEqual([{ kind: 'finish', stopReason: 'max_tokens' }])
  })

  test('uses the Codex CLI key as a last resort and defaults an empty base URL', async () => {
    writeFileSync(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'codex-key' }))
    const calls = mockStreams([completed], [completed], [completed], [completed])
    const send = async (key?: string) =>
      Array.fromAsync(new ResponsesProvider(OPENAI_RESPONSES_CONFIG, key).stream(request()))
    await send('')
    saveCredential('openai', { apiKey: 'saved-key' })
    process.env['OPENAI_API_KEY'] = '   '
    await send()
    process.env['OPENAI_API_KEY'] = ' env-key '
    await send()
    await send('explicit-key')
    expect(calls[0]!.url).toBe('https://api.openai.com/v1/responses')
    expect(calls.map(({ headers }) => headers.get('Authorization'))).toEqual([
      'Bearer codex-key',
      'Bearer saved-key',
      'Bearer env-key',
      'Bearer explicit-key',
    ])
  })

  test('rejects a model substitution even with a dated suffix', async () => {
    mockStreams([{ type: 'response.created', response: { model: `${model}-mini-2026-01-01` } }])
    const provider = new ResponsesProvider(OPENAI_RESPONSES_CONFIG, 'key')
    await expect(Array.fromAsync(provider.stream(request()))).rejects.toThrow(/provenance/i)
  })

  test('uses the stripped gateway model for effort and the gateway session for caching', async () => {
    const calls = mockStreams([completed])
    const provider = new ResponsesProvider(ZEN_RESPONSES_CONFIG, 'key')
    await Array.fromAsync(provider.stream(request({ model: `zen/${model}`, effort: 'max' })))
    const { headers, body } = calls[0]!
    expect(body).toMatchObject({ model, reasoning: { effort: 'xhigh' } })
    expect(body.prompt_cache_key).toBe(headers.get('x-opencode-session'))
  })

  test('keeps parallel tool arguments separate and ignores empty encrypted content', async () => {
    const added = (id: string) => ({
      type: 'response.output_item.added',
      item: { type: 'function_call', id, name: 'read', call_id: `call_${id}` },
    })
    const done = (id: string) => ({ type: 'response.output_item.done', item: { type: 'function_call', id } })
    mockStreams([
      { type: 'response.reasoning_text.delta', delta: 'Read' },
      { type: 'response.output_item.done', item: { type: 'reasoning', encrypted_content: '' } },
      added('a'),
      added('b'),
      { type: 'response.function_call_arguments.delta', item_id: 'b', delta: '{"file":"b"}' },
      { type: 'response.function_call_arguments.delta', item_id: 'a', delta: '{"file":"a"}' },
      done('a'),
      done('b'),
      completed,
    ])
    const provider = new ResponsesProvider(OPENAI_RESPONSES_CONFIG, 'key')
    const events = await Array.fromAsync(provider.stream(request()))
    expect(events[0]).toEqual({ kind: 'thinking-delta', delta: 'Read' })
    expect(events.some((e) => e.kind === 'reasoning-item')).toBe(false)
    expect(events.filter((e) => e.kind === 'tool-use').map((e) => e.call)).toEqual([
      { id: 'call_a', name: 'read', input: { file: 'a' } },
      { id: 'call_b', name: 'read', input: { file: 'b' } },
    ])
  })
})
