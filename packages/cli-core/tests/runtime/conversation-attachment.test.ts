import { expect, test } from 'bun:test'
import { ConversationRuntime, type RunInput } from '../../src/runtime/conversation'
import type { ChatMessage } from '../../src/runtime/provider'
import { buildSystemPrompt } from '../../src/runtime/system-prompt'
import type { TraceEvent } from '../../src/runtime/trace'
import { scriptedProvider } from '../support/provider'

const image = { data: 'aGVsbG8=', mediaType: 'image/png' }

async function run(input: RunInput): Promise<{ sent: ChatMessage[]; recorded: TraceEvent[] }> {
  const sent: ChatMessage[] = []
  const recorded: TraceEvent[] = []
  const scripted = scriptedProvider([[{ kind: 'finish', stopReason: 'end_turn' }]])
  const runtime = new ConversationRuntime(
    {
      model: 'claude-sonnet-5',
      maxOutputTokens: 1024,
      contextWindowTokens: 100_000,
      compactionThreshold: 0.7,
      keepRecentOnCompact: 4,
      budget: { maxSteps: 2, maxTokens: 100_000 },
      sessionId: 'attachments',
      cwd: '/tmp',
    },
    {
      provider: {
        stream: (request) => {
          sent.push(...request.messages)
          return scripted.stream(request)
        },
      },
      tools: { list: () => [], has: () => false, execute: async () => ({ content: '', isError: false }) },
      systemPrompt: buildSystemPrompt({ staticParts: ['sys'], dynamicParts: [] }),
      traceSink: {
        append: (event) => {
          if (event.kind === 'user_message') recorded.push(event)
        },
        finalize: () => {},
      },
    },
  )
  await Array.fromAsync(runtime.run(input))
  return { sent, recorded }
}

test('user images reach the provider and the user_message event', async () => {
  const { sent, recorded } = await run({ userMessage: 'look', images: [image] })
  expect(sent).toEqual([{ role: 'user', content: 'look', images: [image] }])
  expect(recorded).toEqual([{ kind: 'user_message', content: 'look', images: [image] }])
})

test('text-only turns have no images field', async () => {
  for (const images of [undefined, []]) {
    const { sent, recorded } = await run({ userMessage: 'hi', images })
    expect(JSON.stringify(sent)).toBe('[{"role":"user","content":"hi"}]')
    expect(JSON.stringify(recorded)).toBe('[{"kind":"user_message","content":"hi"}]')
  }
})
