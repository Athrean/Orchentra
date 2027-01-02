import { afterEach, describe, expect, test } from 'bun:test'
import { emptyUsage } from '@orchentra/cli-core'
import type { ChatMessage, ProviderRequest, ProviderStreamEvent, ProviderToolSchema } from '@orchentra/cli-core'

import {
  OpenAiCompatProvider,
  OPENAI_CONFIG,
  OPENROUTER_CONFIG,
  XAI_CONFIG,
  LOCAL_CONFIG,
  ZEN_CONFIG,
} from '../src/openai-compat'
import { convertMessage, convertMessages, convertTool } from '../src/openai-compat/client'

function request(overrides?: Partial<ProviderRequest>): ProviderRequest {
  return {
    systemStatic: 'system',
    systemDynamic: '',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    model: 'gpt-5',
    maxOutputTokens: 1024,
    ...overrides,
  }
}

function successStream(): string {
  return ['data: {"choices":[{"delta":{"content":"ok"}}]}', 'data: [DONE]', ''].join('\n\n')
}

describe('OpenAiCompatProvider effort', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test('sends reasoning_effort for OpenAI-compatible OpenAI requests', async () => {
    const bodies: unknown[] = []
    globalThis.fetch = mockFetch(bodies)

    const provider = new OpenAiCompatProvider(OPENAI_CONFIG, 'key', 'https://example.test/v1')
    await drain(provider.stream(request({ effort: 'high' })))

    expect(bodies[0]).toMatchObject({ reasoning_effort: 'high' })
    expect(bodies[0]).toMatchObject({ stream_options: { include_usage: true } })
  })

  test.each(['gpt-6.3-astra', 'codex-mini', 'o2', 'gpt-9'])('uses completion tokens for OpenAI %s', async (model) => {
    const bodies: unknown[] = []
    globalThis.fetch = mockFetch(bodies)
    const provider = new OpenAiCompatProvider(OPENAI_CONFIG, 'key', 'https://example.test/v1')
    await drain(provider.stream(request({ model, effort: 'medium' })))
    await drain(provider.stream(request({ model })))
    expect(bodies[0]).toMatchObject({ reasoning_effort: 'medium', max_completion_tokens: 1024 })
    expect(bodies[1]).toHaveProperty('max_completion_tokens', 1024)
    expect(bodies[1]).not.toHaveProperty('reasoning_effort')
    for (const body of bodies) expect(body).not.toHaveProperty('max_tokens')
  })

  test.each(['~openai/gpt-6.3-astra', 'openai/codex-mini', 'openai/o3', '~openai/gpt-oss-120b', 'x/reasoning'])(
    'OpenRouter sends effort with max_tokens for %s',
    async (model) => {
      const bodies: unknown[] = []
      globalThis.fetch = mockFetch(bodies)
      const provider = new OpenAiCompatProvider(OPENROUTER_CONFIG, 'key', 'https://example.test/v1')
      await drain(provider.stream(request({ model, effort: 'low' })))
      expect(bodies[0]).toMatchObject({ reasoning_effort: 'low', max_tokens: 1024 })
      expect(bodies[0]).not.toHaveProperty('max_completion_tokens')
    },
  )

  test('does not send reasoning_effort to non-OpenAI compatible providers', async () => {
    const bodies: unknown[] = []
    globalThis.fetch = mockFetch(bodies)

    const provider = new OpenAiCompatProvider(XAI_CONFIG, 'key', 'https://example.test/v1')
    await drain(provider.stream(request({ model: 'grok-3', effort: 'high' })))

    expect(bodies[0]).not.toHaveProperty('reasoning_effort')
  })

  test('does not send reasoning_effort to non-reasoning OpenAI chat models', async () => {
    const bodies: unknown[] = []
    globalThis.fetch = mockFetch(bodies)

    const provider = new OpenAiCompatProvider(OPENAI_CONFIG, 'key', 'https://example.test/v1')
    await drain(provider.stream(request({ model: 'gpt-4o', effort: 'high' })))

    expect(bodies[0]).not.toHaveProperty('reasoning_effort')
    expect(bodies[0]).toHaveProperty('max_tokens', 1024)
    expect(bodies[0]).not.toHaveProperty('max_completion_tokens')
  })

  test('passes the abort signal to fetch', async () => {
    const bodies: unknown[] = []
    const signals: (AbortSignal | null | undefined)[] = []
    const controller = new AbortController()
    globalThis.fetch = mockFetch(bodies, undefined, signals)

    const provider = new OpenAiCompatProvider(OPENAI_CONFIG, 'key', 'https://example.test/v1')
    await drain(provider.stream(request({ signal: controller.signal })))

    expect(signals[0]).toBe(controller.signal)
  })
})

describe('OpenAiCompatProvider local (Ollama) preset', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test('LOCAL_CONFIG defaults to the Ollama OpenAI-compatible endpoint', () => {
    expect(LOCAL_CONFIG.defaultBaseUrl).toBe('http://localhost:11434/v1')
    expect(LOCAL_CONFIG.baseUrlEnv).toBe('OLLAMA_BASE_URL')
  })

  test('posts to the local base URL and strips the ollama/ prefix from the wire model', async () => {
    const bodies: unknown[] = []
    const urls: string[] = []
    globalThis.fetch = mockFetch(bodies, urls)

    const provider = new OpenAiCompatProvider(LOCAL_CONFIG)
    await drain(provider.stream(request({ model: 'ollama/llama3' })))

    expect(urls[0]).toBe('http://localhost:11434/v1/chat/completions')
    expect(bodies[0]).toMatchObject({ model: 'llama3' })
  })

  test('honours OLLAMA_BASE_URL override for a self-hosted OpenAI-compatible server', async () => {
    const bodies: unknown[] = []
    const urls: string[] = []
    globalThis.fetch = mockFetch(bodies, urls)

    const provider = new OpenAiCompatProvider(LOCAL_CONFIG, undefined, 'http://192.168.1.9:1234/v1')
    await drain(provider.stream(request({ model: 'ollama/qwen2.5-coder' })))

    expect(urls[0]).toBe('http://192.168.1.9:1234/v1/chat/completions')
    expect(bodies[0]).toMatchObject({ model: 'qwen2.5-coder' })
  })

  test('does not send reasoning_effort to the local provider', async () => {
    const bodies: unknown[] = []
    globalThis.fetch = mockFetch(bodies)

    const provider = new OpenAiCompatProvider(LOCAL_CONFIG)
    await drain(provider.stream(request({ model: 'ollama/qwen2.5-coder', effort: 'high' })))

    expect(bodies[0]).not.toHaveProperty('reasoning_effort')
    expect(bodies[0]).not.toHaveProperty('stream_options')
  })
})

describe('OpenAiCompatProvider cache accounting', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test('reports cached prompt tokens as a disjoint category', async () => {
    const sse = [
      'data: {"model":"gpt-5","choices":[{"delta":{"content":"ok"}}]}',
      'data: {"model":"gpt-5","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":5,"total_tokens":105,"prompt_tokens_details":{"cached_tokens":80}}}',
      'data: [DONE]',
      '',
    ].join('\n\n')
    globalThis.fetch = (async (_url: string) =>
      ({
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sse))
            controller.close()
          },
        }),
      }) as Response) as typeof globalThis.fetch

    const provider = new OpenAiCompatProvider(OPENAI_CONFIG, 'key', 'https://example.test/v1')
    const events: Array<{ kind: string; usage?: unknown }> = []
    for await (const event of provider.stream(request())) events.push(event)
    expect(events.find((event) => event.kind === 'usage' && event.usage)).toMatchObject({
      cacheReadReported: true,
      usage: { inputTokens: 20, outputTokens: 5, cacheReadTokens: 80, cacheCreationTokens: 0 },
    })
  })
})

describe('OpenAiCompatProvider model provenance', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  function streamFetch(sse: string): typeof globalThis.fetch {
    return (async (_url: string) =>
      ({
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sse))
            controller.close()
          },
        }),
      }) as Response) as typeof globalThis.fetch
  }

  async function collectText(iterable: AsyncIterable<{ kind: string; delta?: string }>): Promise<string> {
    let text = ''
    for await (const ev of iterable) {
      if (ev.kind === 'text-delta' && ev.delta) text += ev.delta
    }
    return text
  }

  async function collectEvents(sse: string): Promise<ProviderStreamEvent[]> {
    globalThis.fetch = streamFetch(sse)
    const provider = new OpenAiCompatProvider(OPENAI_CONFIG, 'key', 'https://example.test/v1')
    const events = []
    for await (const event of provider.stream(request())) events.push(event)
    return events
  }

  test('flushes a length finish at EOF without a newline or DONE marker', async () => {
    const events = await collectEvents('data: {"choices":[{"delta":{},"finish_reason":"length"}]}')
    expect(events).toEqual([
      { kind: 'usage', usage: emptyUsage() },
      { kind: 'finish', stopReason: 'max_tokens' },
    ])
  })

  test('recognizes a final DONE marker without a newline or finish reason', async () => {
    expect(await collectEvents('data:[DONE]')).toEqual([
      { kind: 'usage', usage: emptyUsage() },
      { kind: 'finish', stopReason: 'end_turn' },
    ])
  })

  test('pending tool calls take precedence over length at EOF', async () => {
    const call = { index: 0, id: 'a', function: { name: 'lookup', arguments: '{}' } }
    const choice = { delta: { tool_calls: [call] }, finish_reason: 'length' }
    const events = await collectEvents(`data: ${JSON.stringify({ choices: [choice] })}\n\n`)
    expect(events).toEqual([
      { kind: 'tool-use', call: { id: 'a', name: 'lookup', input: {} } },
      { kind: 'usage', usage: emptyUsage() },
      { kind: 'finish', stopReason: 'tool_use' },
    ])
  })

  test('reports a length limit even with a trailing usage chunk', async () => {
    const events = await collectEvents(
      [
        'data: {"choices":[{"delta":{},"finish_reason":"length"}]}',
        'data: {"choices":[],"usage":{"completion_tokens":12}}',
        'data: [DONE]',
        '',
      ].join('\n\n'),
    )
    expect(events.at(-1)).toEqual({ kind: 'finish', stopReason: 'max_tokens' })
  })

  test('streams when the returned model matches the requested model', async () => {
    globalThis.fetch = streamFetch(
      ['data: {"model":"gpt-5","choices":[{"delta":{"content":"ok"}}]}', 'data: [DONE]', ''].join('\n\n'),
    )
    const provider = new OpenAiCompatProvider(OPENAI_CONFIG, 'key', 'https://example.test/v1')
    const text = await collectText(provider.stream(request({ model: 'gpt-5' })))
    expect(text).toBe('ok')
  })

  test('fails closed when a hosted provider returns a different model', async () => {
    globalThis.fetch = streamFetch(
      ['data: {"model":"gpt-5.5","choices":[{"delta":{"content":"leaked"}}]}', 'data: [DONE]', ''].join('\n\n'),
    )
    const provider = new OpenAiCompatProvider(OPENAI_CONFIG, 'key', 'https://example.test/v1')

    let text = ''
    try {
      text = await collectText(provider.stream(request({ model: 'gpt-5' })))
      expect.unreachable('Should have thrown on model mismatch')
    } catch (err: unknown) {
      expect((err as { name: string }).name).toBe('ModelProvenanceError')
      expect((err as { requestedModel: string }).requestedModel).toBe('gpt-5')
      expect((err as { actualModel: string }).actualModel).toBe('gpt-5.5')
    }
    expect(text).toBe('')
  })

  test('does not enforce provenance for local servers that rewrite model tags', async () => {
    // Ollama returns `llama3:latest` for a `llama3` request — a tag rewrite, not
    // a reroute. The local carve-out keeps this request-side verified only.
    globalThis.fetch = streamFetch(
      ['data: {"model":"llama3:latest","choices":[{"delta":{"content":"ok"}}]}', 'data: [DONE]', ''].join('\n\n'),
    )
    const provider = new OpenAiCompatProvider(LOCAL_CONFIG)
    const text = await collectText(provider.stream(request({ model: 'ollama/llama3' })))
    expect(text).toBe('ok')
  })

  test('rejects mismatched provenance before attributing a usage-only chunk', async () => {
    globalThis.fetch = streamFetch(
      [
        'data: {"model":"gpt-5.5","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":5}}',
        'data: [DONE]',
        '',
      ].join('\n\n'),
    )
    const provider = new OpenAiCompatProvider(OPENAI_CONFIG, 'key', 'https://example.test/v1')
    const events: string[] = []
    await expect(
      (async () => {
        for await (const event of provider.stream(request({ model: 'gpt-5' }))) events.push(event.kind)
      })(),
    ).rejects.toMatchObject({ name: 'ModelProvenanceError' })
    expect(events).toEqual([])
  })
})

describe('convertMessage', () => {
  test('converts user message', () => {
    const msg: ChatMessage = { role: 'user', content: 'hello' }
    const result = convertMessage(msg)
    expect(result).toEqual({ role: 'user', content: 'hello' })
  })

  test('converts assistant message with text', () => {
    const msg: ChatMessage = { role: 'assistant', content: 'response' }
    const result = convertMessage(msg)
    expect(result).toEqual({ role: 'assistant', content: 'response' })
  })

  test('converts assistant message with tool calls', () => {
    const msg: ChatMessage = {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'call_1', name: 'bash', input: { command: 'ls' } }],
    }
    const result = convertMessage(msg)
    expect(result.role).toBe('assistant')
    expect(result.tool_calls).toHaveLength(1)
    expect(result.tool_calls?.[0]).toEqual({
      id: 'call_1',
      type: 'function',
      function: { name: 'bash', arguments: '{"command":"ls"}' },
    })
  })

  test('converts tool result message', () => {
    const msg: ChatMessage = { role: 'tool', content: 'file.txt', toolCallId: 'call_1' }
    const result = convertMessage(msg)
    expect(result).toEqual({ role: 'tool', content: 'file.txt', tool_call_id: 'call_1' })
  })
})

describe('convertTool', () => {
  test('converts tool schema to OpenAI function format', () => {
    const tool: ProviderToolSchema = {
      name: 'bash',
      description: 'Run a bash command',
      inputSchema: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
      },
    }
    const result = convertTool(tool)
    expect(result).toEqual({
      type: 'function',
      function: {
        name: 'bash',
        description: 'Run a bash command',
        parameters: tool.inputSchema,
      },
    })
  })
})

function mockFetch(
  bodies: unknown[],
  urls?: string[],
  signals?: (AbortSignal | null | undefined)[],
): typeof globalThis.fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    if (urls) urls.push(String(url))
    if (signals) signals.push(init?.signal)
    if (typeof init?.body === 'string') bodies.push(JSON.parse(init.body))
    return {
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(successStream()))
          controller.close()
        },
      }),
    } as Response
  }) as typeof globalThis.fetch
}

async function drain(iterable: AsyncIterable<unknown>): Promise<void> {
  for await (const event of iterable) {
    void event
  }
}

test('Zen requests carry the gateway session header the gateway requires', async () => {
  // The gateway rejects a session-less request with MissingSessionID, which
  // surfaced as an empty answer and a bare `error` done reason, not as a
  // provider failure a reader could act on.
  const seen: Record<string, string>[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    seen.push(init.headers as Record<string, string>)
    return new Response(successStream(), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  }) as unknown as typeof fetch
  try {
    const provider = new OpenAiCompatProvider(ZEN_CONFIG, 'k')
    await drain(provider.stream(request({ model: 'zen/glm-5.2' })))
  } finally {
    globalThis.fetch = originalFetch
  }
  expect(seen[0]?.['x-opencode-session']).toMatch(/^ses_[0-9a-f]{32}$/)
})

test('parallel tool replies precede their combined images', () => {
  const messages = convertMessages([
    { role: 'tool', toolCallId: 'a', content: 'first', images: [{ mediaType: 'image/png', data: 'YQ==' }] },
    { role: 'tool', toolCallId: 'b', content: 'second', images: [{ mediaType: 'image/png', data: 'Yg==' }] },
  ])
  expect(messages).toEqual([
    { role: 'tool', tool_call_id: 'a', content: 'first' },
    { role: 'tool', tool_call_id: 'b', content: 'second' },
    {
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,YQ==' } },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,Yg==' } },
      ],
    },
  ])
})

test('an assistant turn separates the images from successive tool groups', () => {
  const tool = (id: string): ChatMessage => ({
    role: 'tool',
    toolCallId: id,
    content: id,
    images: [{ mediaType: 'image/png', data: id }],
  })
  const assistant: ChatMessage = { role: 'assistant', content: 'Next pair' }
  const first = [tool('a'), tool('b')]
  const second = [tool('c'), tool('d')]
  expect(convertMessages([...first, assistant, ...second])).toEqual([
    ...convertMessages(first),
    assistant,
    ...convertMessages(second),
  ])
})
