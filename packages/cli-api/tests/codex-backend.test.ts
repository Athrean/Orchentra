import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OptimizationTracker, emptyUsage, type ProviderRequest, type ProviderStreamEvent } from '@orchentra/cli-core'
import { CodexBackendProvider, CODEX_BACKEND_URL, saveCredential, clearCredential } from '../src/index'

function baseRequest(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    systemStatic: 'You are helpful.',
    systemDynamic: '',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    model: 'gpt-5-codex',
    maxOutputTokens: 1024,
    ...overrides,
  }
}

function sseResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

// Two SSE frames per event: `data:` line then a blank line.
function sse(events: Array<Record<string, unknown>>): string {
  return events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')
}

async function collect(iter: AsyncIterable<ProviderStreamEvent>): Promise<ProviderStreamEvent[]> {
  const out: ProviderStreamEvent[] = []
  for await (const e of iter) out.push(e)
  return out
}

describe('CodexBackendProvider', () => {
  const originalFetch = globalThis.fetch
  const originalCodexHome = process.env['CODEX_HOME']
  const originalConfigHome = process.env['XDG_CONFIG_HOME']
  const originalOpenAiKey = process.env['OPENAI_API_KEY']
  let configHome: string

  beforeEach(() => {
    configHome = mkdtempSync(join(tmpdir(), 'codex-backend-test-'))
    process.env['XDG_CONFIG_HOME'] = configHome
    delete process.env['CODEX_HOME']
    delete process.env['OPENAI_API_KEY']
    // A ChatGPT-backend login: access token, no api key, source marker.
    saveCredential('openai', {
      accessToken: 'chatgpt-access',
      refreshToken: 'chatgpt-refresh',
      extra: { source: 'codex-chatgpt', account_id: 'acc_9' },
    })
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    rmSync(configHome, { recursive: true, force: true })
    if (originalCodexHome === undefined) delete process.env['CODEX_HOME']
    else process.env['CODEX_HOME'] = originalCodexHome
    if (originalConfigHome === undefined) delete process.env['XDG_CONFIG_HOME']
    else process.env['XDG_CONFIG_HOME'] = originalConfigHome
    if (originalOpenAiKey === undefined) delete process.env['OPENAI_API_KEY']
    else process.env['OPENAI_API_KEY'] = originalOpenAiKey
  })

  test('posts a Responses-API request to the ChatGPT backend with Codex auth headers', async () => {
    let capturedUrl = ''
    let capturedInit: RequestInit | undefined
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      capturedUrl = url
      capturedInit = init
      return sseResponse(
        sse([
          { type: 'response.created', response: { model: 'gpt-5-codex' } },
          { type: 'response.output_text.delta', delta: 'ok' },
          {
            type: 'response.completed',
            response: { model: 'gpt-5-codex', usage: { input_tokens: 4, output_tokens: 1 } },
          },
        ]),
      )
    }) as typeof globalThis.fetch

    const provider = new CodexBackendProvider()
    await collect(
      provider.stream(
        baseRequest({
          tools: [{ name: 'get_weather', description: 'weather', inputSchema: { type: 'object' } }],
        }),
      ),
    )

    expect(capturedUrl).toBe(CODEX_BACKEND_URL)
    const headers = capturedInit?.headers as Record<string, string>
    expect(headers['Authorization']).toBe('Bearer chatgpt-access')
    expect(headers['chatgpt-account-id']).toBe('acc_9')
    expect(headers['originator']).toBe('codex_cli_rs')
    expect(headers['Accept']).toBe('text/event-stream')

    const body = JSON.parse(capturedInit?.body as string)
    expect(body.model).toBe('gpt-5-codex')
    expect(body.stream).toBe(true)
    expect(body.store).toBe(false)
    expect(body.instructions).toBe('You are helpful.')
    // Responses API input items, not chat/completions messages.
    expect(body.input[0]).toEqual({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] })
    // Flat function tools (no nested `function` wrapper).
    expect(body.tools[0]).toMatchObject({ type: 'function', name: 'get_weather' })
    expect(body.tool_choice).toBe('auto')
    expect(body.parallel_tool_calls).toBe(true)
    expect(body).not.toHaveProperty('max_output_tokens')
    expect(body).not.toHaveProperty('include')
  })

  test.each([
    ['gpt-5.1', 'high'],
    ['o3', 'high'],
    ['gpt-5.2', 'xhigh'],
    ['gpt-6.3-astra', 'xhigh'],
    ['codex-mini', 'xhigh'],
  ])('maps max effort for %s to %s and requests encrypted reasoning', async (model, effort) => {
    let body: unknown
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string)
      return sseResponse(sse([{ type: 'response.completed', response: { model } }]))
    }) as typeof globalThis.fetch
    const provider = new CodexBackendProvider()
    await collect(provider.stream(baseRequest({ model, effort: 'max' })))
    expect(body).toMatchObject({ reasoning: { effort, summary: 'auto' }, include: ['reasoning.encrypted_content'] })
  })

  test('reuses one prompt cache key per provider so follow-up calls can hit the cache', async () => {
    const keys: string[] = []
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      const key = JSON.parse(init.body as string).prompt_cache_key
      expect(new Headers(init.headers).get('session_id')).toBe(key)
      keys.push(key)
      return sseResponse(sse([{ type: 'response.completed', response: { model: 'gpt-5-codex' } }]))
    }) as typeof globalThis.fetch

    const provider = new CodexBackendProvider()
    await collect(provider.stream(baseRequest()))
    await collect(provider.stream(baseRequest({ messages: [{ role: 'user', content: 'next' }] })))
    await collect(new CodexBackendProvider().stream(baseRequest()))

    expect(keys[0]).toBeTruthy()
    expect(keys[1]).toBe(keys[0]!)
    expect(keys[2]).not.toBe(keys[0]!)
  })

  test('streams text, a tool call, usage, and a tool_use finish', async () => {
    globalThis.fetch = (async (_url: string) =>
      sseResponse(
        sse([
          { type: 'response.created', response: { model: 'gpt-5-codex' } },
          { type: 'response.output_text.delta', delta: 'Hello' },
          { type: 'response.output_text.delta', delta: ' world' },
          {
            type: 'response.output_item.added',
            item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_weather', arguments: '' },
          },
          { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"city":' },
          { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '"SF"}' },
          {
            type: 'response.output_item.done',
            item: {
              type: 'function_call',
              id: 'fc_1',
              call_id: 'call_1',
              name: 'get_weather',
              arguments: '{"city":"SF"}',
            },
          },
          {
            type: 'response.completed',
            response: {
              model: 'gpt-5-codex',
              usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 3 } },
            },
          },
        ]),
      )) as typeof globalThis.fetch

    const provider = new CodexBackendProvider()
    const events = await collect(provider.stream(baseRequest()))

    const text = events
      .filter((e) => e.kind === 'text-delta')
      .map((e) => (e as { delta: string }).delta)
      .join('')
    expect(text).toBe('Hello world')

    const toolUse = events.find((e) => e.kind === 'tool-use') as
      { call: { id: string; name: string; input: unknown } } | undefined
    expect(toolUse?.call).toEqual({ id: 'call_1', name: 'get_weather', input: { city: 'SF' } })

    const usage = events.find((e) => e.kind === 'usage') as
      { usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number } } | undefined
    expect(usage?.usage).toMatchObject({ inputTokens: 7, outputTokens: 5, cacheReadTokens: 3 })

    const finish = events.at(-1) as { kind: string; stopReason: string }
    expect(finish).toEqual({ kind: 'finish', stopReason: 'tool_use' })
  })

  test('flushes a final response.completed frame without a trailing blank line', async () => {
    const frame = sse([{ type: 'response.completed', response: { usage: { output_tokens: 7 } } }]).trimEnd()
    globalThis.fetch = (async () => sseResponse(frame)) as typeof globalThis.fetch
    const events = await collect(new CodexBackendProvider().stream(baseRequest()))
    expect(events).toMatchObject([
      { kind: 'usage', usage: { outputTokens: 7 } },
      { kind: 'finish', stopReason: 'end_turn' },
    ])
  })

  test.each(['empty', 'after a tool call'])('a disconnect fails the turn (%s)', async (scenario) => {
    const item = { type: 'function_call', call_id: 'c', name: 'read', arguments: '{}' }
    const body = scenario === 'empty' ? '' : sse([{ type: 'response.output_item.done', item }])
    globalThis.fetch = (async () => sseResponse(body)) as typeof globalThis.fetch
    const stream = new CodexBackendProvider().stream(baseRequest())[Symbol.asyncIterator]()
    if (scenario !== 'empty') expect((await stream.next()).value.kind).toBe('tool-use')
    expect((await stream.next()).value).toEqual({ kind: 'finish', stopReason: 'error' })
    await expect(stream.next()).rejects.toThrow('ChatGPT backend: stream ended before response.completed')
  })

  test('reports usage and the output limit on response.incomplete', async () => {
    globalThis.fetch = (async () =>
      sseResponse(
        sse([
          {
            type: 'response.incomplete',
            response: {
              incomplete_details: { reason: 'max_output_tokens' },
              usage: { input_tokens: 10, output_tokens: 6, input_tokens_details: { cached_tokens: 3 } },
            },
          },
        ]),
      )) as typeof globalThis.fetch

    expect(await collect(new CodexBackendProvider().stream(baseRequest()))).toEqual([
      {
        kind: 'usage',
        usage: { inputTokens: 7, outputTokens: 6, cacheReadTokens: 3, cacheCreationTokens: 0 },
        cacheReadReported: true,
      },
      { kind: 'finish', stopReason: 'max_tokens' },
    ])
  })

  test.each(['error', 'response.failed'])('surfaces the top-level message on %s', async (type) => {
    globalThis.fetch = (async () => sseResponse(sse([{ type, message: 'too busy' }]))) as typeof globalThis.fetch
    await expect(collect(new CodexBackendProvider().stream(baseRequest()))).rejects.toThrow('ChatGPT backend: too busy')
  })

  test('reports cached input only as cache reads, not again as uncached input', async () => {
    globalThis.fetch = (async (_url: string) =>
      sseResponse(
        sse([
          {
            type: 'response.completed',
            response: {
              model: 'gpt-5-codex',
              usage: { input_tokens: 100, output_tokens: 5, input_tokens_details: { cached_tokens: 80 } },
            },
          },
        ]),
      )) as typeof globalThis.fetch

    const events = await collect(new CodexBackendProvider().stream(baseRequest()))

    expect(events.find((e) => e.kind === 'usage')).toMatchObject({
      usage: { inputTokens: 20, outputTokens: 5, cacheReadTokens: 80, cacheCreationTokens: 0 },
    })
  })

  for (const [name, details, reported] of [
    ['cached tokens', { cached_tokens: 80 }, true],
    ['an explicit zero', { cached_tokens: 0 }, true],
    ['no cache details', undefined, false],
  ] as const) {
    test(`tells optimization metrics whether the backend reported ${name}`, async () => {
      globalThis.fetch = (async (_url: string) =>
        sseResponse(
          sse([
            {
              type: 'response.completed',
              response: {
                model: 'gpt-5-codex',
                usage: { input_tokens: 100, output_tokens: 5, input_tokens_details: details },
              },
            },
          ]),
        )) as typeof globalThis.fetch

      const events = await collect(new CodexBackendProvider().stream(baseRequest()))
      const usage = events.find((e) => e.kind === 'usage')
      if (usage?.kind !== 'usage') throw new Error('no usage event')
      expect(usage.cacheReadReported).toBe(reported)

      const tracker = new OptimizationTracker('prefix')
      tracker.observe({
        kind: 'usage',
        step: 1,
        turn: usage.usage,
        cumulative: emptyUsage(),
        cacheReadReported: usage.cacheReadReported,
      })
      expect(tracker.snapshot(null).cache.unreportedInputTokens).toBe(reported ? 0 : 100)
    })
  }

  test('fails closed when the backend answers as a different model family', async () => {
    globalThis.fetch = (async (_url: string) =>
      sseResponse(
        sse([
          { type: 'response.created', response: { model: 'gpt-4o' } },
          { type: 'response.output_text.delta', delta: 'nope' },
        ]),
      )) as typeof globalThis.fetch

    const provider = new CodexBackendProvider()
    await expect(collect(provider.stream(baseRequest({ model: 'gpt-5-codex' })))).rejects.toThrow(/provenance/i)
  })

  test('fails closed when a shorter model id is substituted (gpt-5.5 -> gpt-5)', async () => {
    globalThis.fetch = (async (_url: string) =>
      sseResponse(
        sse([
          { type: 'response.created', response: { model: 'gpt-5' } },
          { type: 'response.output_text.delta', delta: 'substituted' },
        ]),
      )) as typeof globalThis.fetch

    const provider = new CodexBackendProvider()
    await expect(collect(provider.stream(baseRequest({ model: 'gpt-5.5' })))).rejects.toThrow(/provenance/i)
  })

  test('accepts a resolved dated variant of the requested model', async () => {
    globalThis.fetch = (async (_url: string) =>
      sseResponse(
        sse([
          { type: 'response.created', response: { model: 'gpt-5-codex-2026-01-01' } },
          { type: 'response.output_text.delta', delta: 'ok' },
          {
            type: 'response.completed',
            response: { model: 'gpt-5-codex-2026-01-01', usage: { input_tokens: 1, output_tokens: 1 } },
          },
        ]),
      )) as typeof globalThis.fetch

    const provider = new CodexBackendProvider()
    const events = await collect(provider.stream(baseRequest({ model: 'gpt-5-codex' })))
    expect(events.some((e) => e.kind === 'text-delta')).toBe(true)
  })

  test('turns a 429 usage-limit body into a readable message with the reset time', async () => {
    globalThis.fetch = (async (_url: string) =>
      new Response(
        JSON.stringify({
          error: {
            type: 'usage_limit_reached',
            message: 'The usage limit has been reached',
            plan_type: 'plus',
            resets_in_seconds: 7200,
          },
        }),
        { status: 429 },
      )) as typeof globalThis.fetch

    const provider = new CodexBackendProvider()
    await expect(collect(provider.stream(baseRequest()))).rejects.toThrow(
      /ChatGPT plus usage limit reached — resets in 2h/,
    )
  })

  test('turns a 400 unsupported-model body into a hint to switch models', async () => {
    globalThis.fetch = (async (_url: string) =>
      new Response(
        JSON.stringify({ detail: "The 'gpt-5-codex' model is not supported when using Codex with a ChatGPT account." }),
        { status: 400 },
      )) as typeof globalThis.fetch

    const provider = new CodexBackendProvider()
    await expect(collect(provider.stream(baseRequest({ model: 'gpt-5-codex' })))).rejects.toThrow(
      /use `\/model gpt-5\.5`/,
    )
  })

  test('throws a clear error when not signed in to the ChatGPT backend', async () => {
    clearCredential('openai')
    const provider = new CodexBackendProvider()
    await expect(collect(provider.stream(baseRequest()))).rejects.toThrow(/Not signed in to the ChatGPT backend/)
  })
})
