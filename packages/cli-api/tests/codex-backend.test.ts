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

// Eviction is only observable through the provider's per-model maps, so the
// eviction tests inspect them directly instead of inferring growth indirectly.
function providerQuotaMaps(provider: CodexBackendProvider): {
  snapshots: Map<string, unknown>
  generations: Map<string, number>
} {
  return provider as unknown as { snapshots: Map<string, unknown>; generations: Map<string, number> }
}

async function collect(iter: AsyncIterable<ProviderStreamEvent>): Promise<ProviderStreamEvent[]> {
  const out: ProviderStreamEvent[] = []
  for await (const e of iter) out.push(e)
  return out
}

// Drain the microtask queue so an in-flight stream reaches its fetch mock
// before the test drives another request.
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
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

  test('reads scoped quota from response headers and discards it on account change', async () => {
    const provider = new CodexBackendProvider()
    const request = baseRequest()
    const reset = Math.floor(Date.now() / 1000) + 300
    globalThis.fetch = (async () =>
      new Response(sse([{ type: 'response.completed' }]), {
        headers: {
          'x-codex-primary-used-percent': '23.5',
          'x-codex-primary-window-minutes': '300',
          'x-codex-primary-reset-at': String(reset),
          'x-codex-secondary-used-percent': '100',
          'x-codex-secondary-window-minutes': '10080',
        },
      })) as typeof fetch
    await collect(provider.stream(request))
    expect(provider.getSubscriptionUsage(request.model).fiveHour).toMatchObject({
      remainingPercent: 76.5,
      resetsAtMs: reset * 1000,
    })
    expect(provider.getSubscriptionUsage(request.model).weekly?.remainingPercent).toBe(0)
    expect(provider.getSubscriptionUsage('other')).toEqual({})
    saveCredential('openai', { accessToken: 'mock', extra: { source: 'codex-chatgpt', account_id: 'other' } })
    expect(provider.getSubscriptionUsage(request.model)).toEqual({})
  })

  test('observes stream limits by duration, rejecting expired, malformed and previous observations', async () => {
    const provider = new CodexBackendProvider()
    const request = baseRequest()
    let rateLimits: Record<string, unknown> = {
      primary: { used_percent: 40, window_minutes: 10080, reset_after_seconds: 100 },
      secondary: { used_percent: 1, window_minutes: 300, reset_at: 1 },
    }
    globalThis.fetch = (async () =>
      sseResponse(
        sse([{ type: 'codex.rate_limits', rate_limits: rateLimits }, { type: 'response.completed' }]),
      )) as typeof fetch
    await collect(provider.stream(request))
    expect(provider.getSubscriptionUsage(request.model).weekly?.remainingPercent).toBe(60)
    expect(provider.getSubscriptionUsage(request.model).fiveHour).toBeUndefined()
    rateLimits = { primary: { used_percent: -1, window_minutes: 10080 } }
    await collect(provider.stream(request))
    expect(provider.getSubscriptionUsage(request.model).weekly).toBeUndefined()
  })

  test('merges partial quota windows across response headers and SSE rate-limit events', async () => {
    const provider = new CodexBackendProvider()
    const request = baseRequest()
    globalThis.fetch = (async () =>
      new Response(
        sse([
          // The SSE event reports only the weekly window.
          {
            type: 'codex.rate_limits',
            rate_limits: {
              secondary: { used_percent: 25, window_minutes: 10080, reset_after_seconds: 2000 },
            },
          },
          { type: 'response.completed' },
        ]),
        {
          headers: {
            // The response headers report only the five-hour window.
            'x-codex-primary-used-percent': '40',
            'x-codex-primary-window-minutes': '300',
            'x-codex-primary-reset-after-seconds': '1000',
          },
        },
      )) as typeof fetch
    await collect(provider.stream(request))
    const usage = provider.getSubscriptionUsage(request.model)
    expect(usage.fiveHour?.remainingPercent).toBe(60)
    expect(usage.weekly?.remainingPercent).toBe(75)
  })

  test('merges partial quota windows across two SSE rate-limit events', async () => {
    const provider = new CodexBackendProvider()
    const request = baseRequest()
    globalThis.fetch = (async () =>
      sseResponse(
        sse([
          {
            type: 'codex.rate_limits',
            rate_limits: {
              secondary: { used_percent: 30, window_minutes: 10080, reset_after_seconds: 2000 },
            },
          },
          {
            type: 'codex.rate_limits',
            rate_limits: { primary: { used_percent: 55, window_minutes: 300, reset_after_seconds: 1000 } },
          },
          { type: 'response.completed' },
        ]),
      )) as typeof fetch
    await collect(provider.stream(request))
    const usage = provider.getSubscriptionUsage(request.model)
    expect(usage.fiveHour?.remainingPercent).toBe(45)
    expect(usage.weekly?.remainingPercent).toBe(70)
  })

  test('tracks quota snapshots independently per model on a shared provider', async () => {
    const provider = new CodexBackendProvider()
    const modelA = 'gpt-5-codex'
    const modelB = 'gpt-5.5'
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const model = JSON.parse(init?.body as string).model
      if (model === modelA) {
        return new Response(sse([{ type: 'response.completed' }]), {
          headers: {
            'x-codex-primary-used-percent': '40',
            'x-codex-primary-window-minutes': '300',
            'x-codex-primary-reset-after-seconds': '1000',
          },
        })
      }
      return new Response(sse([{ type: 'response.completed' }]), {
        headers: {
          'x-codex-secondary-used-percent': '20',
          'x-codex-secondary-window-minutes': '10080',
          'x-codex-secondary-reset-after-seconds': '2000',
        },
      })
    }) as typeof fetch

    await collect(provider.stream(baseRequest({ model: modelA })))
    await collect(provider.stream(baseRequest({ model: modelB })))

    // Each model keeps its own windows; neither request disturbed the other.
    expect(provider.getSubscriptionUsage(modelA).fiveHour?.remainingPercent).toBe(60)
    expect(provider.getSubscriptionUsage(modelA).weekly).toBeUndefined()
    expect(provider.getSubscriptionUsage(modelB).weekly?.remainingPercent).toBe(80)
    expect(provider.getSubscriptionUsage(modelB).fiveHour).toBeUndefined()

    // A follow-up request for model A that reports no quota data resets only
    // model A's snapshot.
    globalThis.fetch = (async () => sseResponse(sse([{ type: 'response.completed' }]))) as typeof fetch
    await collect(provider.stream(baseRequest({ model: modelA })))
    expect(provider.getSubscriptionUsage(modelA).fiveHour).toBeUndefined()
    expect(provider.getSubscriptionUsage(modelA).weekly).toBeUndefined()
    expect(provider.getSubscriptionUsage(modelB).weekly?.remainingPercent).toBe(80)

    // Data observed under a previous account is rejected for every model.
    saveCredential('openai', { accessToken: 'mock', extra: { source: 'codex-chatgpt', account_id: 'other' } })
    expect(provider.getSubscriptionUsage(modelA)).toEqual({})
    expect(provider.getSubscriptionUsage(modelB)).toEqual({})
  })

  test('evicts expired quota snapshots and generations when read', async () => {
    const provider = new CodexBackendProvider()
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const model = JSON.parse(init?.body as string).model as string
      const bucket = model === 'gpt-5-codex' ? 'primary' : 'secondary'
      const minutes = model === 'gpt-5-codex' ? '300' : '10080'
      return new Response(sse([{ type: 'response.completed' }]), {
        headers: {
          [`x-codex-${bucket}-used-percent`]: '40',
          [`x-codex-${bucket}-window-minutes`]: minutes,
          [`x-codex-${bucket}-reset-after-seconds`]: '3600',
        },
      })
    }) as typeof fetch
    await collect(provider.stream(baseRequest({ model: 'gpt-5-codex' })))
    await collect(provider.stream(baseRequest({ model: 'gpt-5.5' })))
    const maps = providerQuotaMaps(provider)
    expect(maps.snapshots.size).toBe(2)
    expect(maps.generations.size).toBe(2)

    // Quota windows expire 15 minutes after they are observed (see
    // readCodexUsage), well before their reset time.
    const realNow = Date.now
    Date.now = () => realNow() + 16 * 60_000
    try {
      expect(provider.getSubscriptionUsage('gpt-5-codex')).toEqual({})
      expect(maps.snapshots.size).toBe(0)
      expect(maps.generations.size).toBe(0)
    } finally {
      Date.now = realNow
    }
  })

  test('evicts expired quota entries when recording a new observation', async () => {
    const provider = new CodexBackendProvider()
    globalThis.fetch = (async () =>
      new Response(sse([{ type: 'response.completed' }]), {
        headers: {
          'x-codex-primary-used-percent': '40',
          'x-codex-primary-window-minutes': '300',
          'x-codex-primary-reset-after-seconds': '3600',
        },
      })) as typeof fetch
    await collect(provider.stream(baseRequest({ model: 'gpt-5-codex' })))
    await collect(provider.stream(baseRequest({ model: 'gpt-5.5' })))
    const maps = providerQuotaMaps(provider)
    expect(maps.snapshots.size).toBe(2)

    const realNow = Date.now
    Date.now = () => realNow() + 16 * 60_000
    try {
      await collect(provider.stream(baseRequest({ model: 'gpt-5.6' })))
      expect([...maps.snapshots.keys()]).toEqual(['gpt-5.6'])
      expect([...maps.generations.keys()]).toEqual(['gpt-5.6'])
      expect(provider.getSubscriptionUsage('gpt-5.6').fiveHour?.remainingPercent).toBe(60)
    } finally {
      Date.now = realNow
    }
  })

  test('records quota for an in-flight request while another model interleaves', async () => {
    const provider = new CodexBackendProvider()
    const modelA = 'gpt-5-codex'
    const modelB = 'gpt-5.5'
    let calls = 0
    let releaseFirst: (response: Response) => void = () => {}
    const firstResponse = new Promise<Response>((resolve) => {
      releaseFirst = resolve
    })
    globalThis.fetch = (async () => {
      calls += 1
      if (calls === 1) return firstResponse
      return new Response(sse([{ type: 'response.completed' }]), {
        headers: {
          'x-codex-secondary-used-percent': '20',
          'x-codex-secondary-window-minutes': '10080',
          'x-codex-secondary-reset-after-seconds': '2000',
        },
      })
    }) as typeof fetch

    const pendingA = collect(provider.stream(baseRequest({ model: modelA })))
    await flush()
    expect(calls).toBe(1)
    await collect(provider.stream(baseRequest({ model: modelB })))

    // Model A's response arrives only after model B's request finished; its
    // observation must still be recorded under model A.
    releaseFirst(
      new Response(sse([{ type: 'response.completed' }]), {
        headers: {
          'x-codex-primary-used-percent': '50',
          'x-codex-primary-window-minutes': '300',
          'x-codex-primary-reset-after-seconds': '1000',
        },
      }),
    )
    await pendingA

    expect(provider.getSubscriptionUsage(modelA).fiveHour?.remainingPercent).toBe(50)
    expect(provider.getSubscriptionUsage(modelB).weekly?.remainingPercent).toBe(80)
  })

  test('rejects quota observations from a superseded request for the same model', async () => {
    const provider = new CodexBackendProvider()
    const request = baseRequest()
    let calls = 0
    let releaseFirst: (response: Response) => void = () => {}
    const firstResponse = new Promise<Response>((resolve) => {
      releaseFirst = resolve
    })
    globalThis.fetch = (async () => {
      calls += 1
      if (calls === 1) return firstResponse
      return new Response(sse([{ type: 'response.completed' }]), {
        headers: {
          'x-codex-primary-used-percent': '10',
          'x-codex-primary-window-minutes': '300',
          'x-codex-primary-reset-after-seconds': '1000',
        },
      })
    }) as typeof fetch

    const pendingFirst = collect(provider.stream(request))
    await flush()
    // A newer request for the same model supersedes the in-flight one and
    // records its own window (90% remaining).
    await collect(provider.stream(request))

    // The superseded request resolves late; its header and SSE observations
    // are stale and must not overwrite the newer snapshot.
    releaseFirst(
      new Response(
        sse([
          {
            type: 'codex.rate_limits',
            rate_limits: { primary: { used_percent: 95, window_minutes: 300, reset_after_seconds: 500 } },
          },
          { type: 'response.completed' },
        ]),
        {
          headers: {
            'x-codex-primary-used-percent': '90',
            'x-codex-primary-window-minutes': '300',
            'x-codex-primary-reset-after-seconds': '1000',
          },
        },
      ),
    )
    await pendingFirst

    expect(provider.getSubscriptionUsage(request.model).fiveHour?.remainingPercent).toBe(90)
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
