import { describe, expect, test } from 'bun:test'
import { RunContextStore } from '../src/runtime/context-store'
import {
  ProgramEnvironmentError,
  RlmProgramEnvironment,
  type ProgramEnvironmentOptions,
} from '../src/runtime/program-environment'
import {
  ModelJobManager,
  type ModelFunctionHost,
  type ModelJobResult,
  type ModelJobSnapshot,
} from '../src/runtime/model-functions'
import { CompletionPolicy } from '../src/runtime/completion-policy'
import { emptyUsage, type ToolEffectStep, type ToolResultPayload } from '../src/runtime/events'
import { createRunState, recordToolResult } from '../src/runtime/run-state'
import type { ProgramEffects } from '../src/runtime/program-environment'

function environment(overrides: Partial<ProgramEnvironmentOptions> = {}): RlmProgramEnvironment {
  return new RlmProgramEnvironment({
    contextStore: new RunContextStore('program-test'),
    listTools: () => [],
    callTool: async (name) => ({ id: 'tool-1', content: `called ${name}`, isError: false }),
    ...overrides,
  })
}

interface FaultInjectableContext {
  callFunction: (...args: unknown[]) => unknown
  newString: (value: string) => { alive: boolean }
}

function injectCallFunctionFaults(env: RlmProgramEnvironment): (failureCount: number) => void {
  const context = (env as unknown as { context: FaultInjectableContext }).context
  const original = context.callFunction
  let failures = 0
  context.callFunction = function (this: FaultInjectableContext, ...args: unknown[]): unknown {
    if (failures > 0) {
      failures--
      throw new Error('injected settlement failure')
    }
    return original.apply(this, args)
  }
  return (failureCount) => {
    failures = failureCount
  }
}

describe('RlmProgramEnvironment', () => {
  test('has no ambient host, filesystem, network, process, environment, module, clock, or randomness API', async () => {
    const env = environment()
    try {
      const result = await env.execute(`({
        process: typeof process,
        Bun: typeof Bun,
        require: typeof require,
        fetch: typeof fetch,
        WebSocket: typeof WebSocket,
        XMLHttpRequest: typeof XMLHttpRequest,
        setTimeout: typeof setTimeout,
        Date: typeof Date,
        crypto: typeof crypto,
        Deno: typeof Deno,
        provider: typeof provider,
        fs: typeof fs,
        host: typeof __orchentra_call,
        random: (() => { try { Math.random(); return 'available' } catch { return 'blocked' } })(),
      })`)
      expect(result.value).toEqual({
        process: 'undefined',
        Bun: 'undefined',
        require: 'undefined',
        fetch: 'undefined',
        WebSocket: 'undefined',
        XMLHttpRequest: 'undefined',
        setTimeout: 'undefined',
        Date: 'undefined',
        crypto: 'undefined',
        Deno: 'undefined',
        provider: 'undefined',
        fs: 'undefined',
        host: 'function',
        random: 'blocked',
      })
    } finally {
      await env.close()
    }
  })

  test('keeps state within one run and disposes it at close', async () => {
    const env = environment()
    await env.execute('globalThis.total = 40; total')
    expect((await env.execute('total += 2; total')).value).toBe(42)
    await env.close()
    await expect(env.execute('total')).rejects.toThrow('closed')

    const nextRun = environment()
    try {
      expect((await nextRun.execute('typeof total')).value).toBe('undefined')
    } finally {
      await nextRun.close()
    }
  })

  test('routes ctx operations through the run store and records each crossing', async () => {
    const store = new RunContextStore('program-context')
    const descriptor = await store.store({
      kind: 'text',
      trust: 'untrusted',
      provenance: { kind: 'user-input' },
      value: { text: 'alpha NEEDLE omega' },
    })
    const env = environment({ contextStore: store })
    try {
      const result = await env.execute(`(async () => {
        const hit = (await ctx.search(${JSON.stringify(descriptor.handle)}, 'needle')).matches[0]
        const text = (await ctx.read(${JSON.stringify(descriptor.handle)})).text
        const copy = await ctx.store(text, 'copy')
        return { offset: hit.offset, copy: copy.handle, count: (await ctx.list()).length }
      })()`)
      expect(result.value).toMatchObject({ offset: 6, count: 2 })
      expect(result.operations.map((operation) => operation.kind)).toEqual([
        'ctx.search',
        'ctx.read',
        'ctx.store',
        'ctx.list',
      ])
      expect(result.operations.every((operation) => operation.status === 'ok')).toBe(true)
      expect(result.operations[0]).toMatchObject({
        arguments: [descriptor.handle, 'needle'],
        result: { matches: [expect.objectContaining({ offset: 6 })] },
      })
    } finally {
      await env.close()
    }
  })

  test('routes tools.call through the host and preserves typed effects', async () => {
    const calls: Array<{ name: string; input: unknown }> = []
    const env = environment({
      listTools: () => [{ name: 'inspect', description: 'inspect', inputSchema: { type: 'object' } }],
      callTool: async (name, input) => {
        calls.push({ name, input })
        return {
          id: 'inspect-1',
          content: 'visible',
          isError: false,
          images: [{ data: 'aGVsbG8=', mediaType: 'image/png' }],
          evidence: [{ kind: 'assertion', summary: 'visible' }],
          artifacts: [{ uri: '/tmp/a.png', kind: 'file', action: 'created' }],
        }
      },
    })
    try {
      const result = await env.execute(`(async () => ({
        tools: (await tools.list()).map(t => t.name),
        result: await tools.call('inspect', { id: 7 }),
      }))()`)
      expect(calls).toEqual([{ name: 'inspect', input: { id: 7 } }])
      expect(result.value).toMatchObject({
        tools: ['inspect'],
        result: { content: 'visible', isError: false, images: [{ mediaType: 'image/png', bytes: 5 }] },
      })
      expect(result.effects.images).toEqual([{ data: 'aGVsbG8=', mediaType: 'image/png' }])
      expect(result.effects.evidence).toEqual([{ kind: 'assertion', summary: 'visible' }])
      expect(result.effects.artifacts).toEqual([{ uri: '/tmp/a.png', kind: 'file', action: 'created' }])
    } finally {
      await env.close()
    }
  })

  test('preserves ordered effects and mutation info across edits, verification, and exceptions', async () => {
    const env = environment({
      listTools: () => [
        { name: 'read_file', description: 'read', inputSchema: { type: 'object' } },
        { name: 'edit_file', description: 'edit', inputSchema: { type: 'object' } },
        { name: 'verify', description: 'verify', inputSchema: { type: 'object' } },
      ],
      callTool: async (name) => {
        if (name === 'read_file') {
          return {
            id: name,
            content: 'read',
            isError: false,
            evidence: [{ kind: 'file-read', summary: 'read file' }],
          }
        }
        if (name === 'edit_file') {
          return {
            id: name,
            content: 'edited',
            isError: false,
            artifacts: [{ uri: '/tmp/app.ts', kind: 'file', action: 'modified' }],
            evidence: [{ kind: 'diff', summary: '1 hunk' }],
          }
        }
        return {
          id: name,
          content: 'verified',
          isError: false,
          evidence: [{ kind: 'exit-status', summary: 'exit code 0' }],
        }
      },
    })
    try {
      const success = await env.execute(`(async () => {
        await tools.call('read_file', {})
        await tools.call('edit_file', {})
        await tools.call('verify', {})
      })()`)
      expect(success.effects.steps?.map((step) => step.evidence?.map((item) => item.kind))).toEqual([
        ['file-read'],
        ['diff'],
        ['exit-status'],
      ])
      expect(success.effects.steps?.[1]?.artifacts).toEqual([{ uri: '/tmp/app.ts', kind: 'file', action: 'modified' }])
      expect(success.effects.mutatesWorkspace).toBe(true)

      const failure = await env
        .execute(
          `(async () => {
          await tools.call('edit_file', {})
          throw new Error('program blew up after edit')
        })()`,
        )
        .catch((error) => error)
      expect(failure).toBeInstanceOf(ProgramEnvironmentError)
      const effects = (failure as ProgramEnvironmentError).effects
      expect(effects?.mutatesWorkspace).toBe(true)
      expect(effects?.steps?.[0]?.artifacts).toEqual([{ uri: '/tmp/app.ts', kind: 'file', action: 'modified' }])
    } finally {
      await env.close()
    }
  })

  test('overlaps only explicitly safe tool calls and caps admission at four', async () => {
    const state = { running: 0, peak: 0 }
    const env = environment({
      toolScheduling: () => ({
        pure: true,
        idempotent: true,
        concurrencySafe: true,
        speculativeSafe: false,
        resourceClass: 'filesystem',
      }),
      callTool: async (_name, input) => {
        state.running++
        state.peak = Math.max(state.peak, state.running)
        await new Promise((resolve) => setTimeout(resolve, 10))
        state.running--
        return { id: `read-${String((input as { index: number }).index)}`, content: 'ok', isError: false }
      },
    })
    try {
      const execution = await env.execute(`(async () => Promise.all(
        [0, 1, 2, 3, 4, 5].map(index => tools.call('safe-read', { index }))
      ))()`)
      expect(state.peak).toBe(4)
      expect(execution.scheduler.parallelSubmitted).toBe(6)
      expect(execution.scheduler.serialSubmitted).toBe(0)
      expect(execution.scheduler.peakRunning).toBe(4)
      expect(execution.operations.every((operation) => operation.parallelized)).toBe(true)
    } finally {
      await env.close()
    }
  })

  test('unknown or effectful calls are serial barriers around safe batches', async () => {
    const order: string[] = []
    const env = environment({
      toolScheduling: (name) => ({
        pure: name.startsWith('read'),
        idempotent: name.startsWith('read'),
        concurrencySafe: name.startsWith('read'),
        speculativeSafe: false,
        resourceClass: name.startsWith('read') ? 'filesystem' : 'unknown',
      }),
      callTool: async (name) => {
        order.push(`start:${name}`)
        await new Promise((resolve) => setTimeout(resolve, 5))
        order.push(`end:${name}`)
        return { id: name, content: name, isError: false }
      },
    })
    try {
      const execution = await env.execute(`(async () => Promise.all([
        tools.call('read-before'),
        tools.call('unknown-write'),
        tools.call('read-after'),
      ]))()`)
      expect(order).toEqual([
        'start:read-before',
        'end:read-before',
        'start:unknown-write',
        'end:unknown-write',
        'start:read-after',
        'end:read-after',
      ])
      expect(execution.scheduler.parallelSubmitted).toBe(2)
      expect(execution.scheduler.serialSubmitted).toBe(1)
    } finally {
      await env.close()
    }
  })

  test('routes leaf, recursive, and async job functions through the runtime-owned host', async () => {
    const calls: string[] = []
    const snapshot: ModelJobSnapshot = {
      jobId: 'model-job-1',
      callKind: 'recursive',
      status: 'running',
      model: 'test-model',
      depth: 1,
      attempt: 1,
      startedAt: '2026-09-03T00:00:00.000Z',
    }
    const result: ModelJobResult = {
      ...snapshot,
      status: 'completed',
      endedAt: '2026-09-03T00:00:01.000Z',
      doneReason: 'stop',
      contextHandle: 'ctx_result',
      text: 'model answer',
      isError: false,
      usage: { inputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 },
      images: [{ data: 'aGVsbG8=', mediaType: 'image/png' }],
      evidence: [{ kind: 'child-proof', summary: 'verified' }],
      artifacts: [{ uri: '/tmp/result.txt', kind: 'file', action: 'created' }],
    }
    let activeQueries = 0
    let peakQueries = 0
    const modelFunctions: ModelFunctionHost = {
      query: async (kind, input) => {
        calls.push(`query:${kind}:${String(input)}`)
        activeQueries++
        peakQueries = Math.max(peakQueries, activeQueries)
        await new Promise((resolve) => setTimeout(resolve, 5))
        activeQueries--
        return { ...result, jobId: `query-${String(input)}`, callKind: kind }
      },
      start: async (kind, input) => {
        calls.push(`start:${kind}:${String(input)}`)
        return { ...snapshot, callKind: kind }
      },
      status: (id) => {
        calls.push(`status:${String(id)}`)
        return snapshot
      },
      wait: async (id) => {
        calls.push(`wait:${String(id)}`)
        return result
      },
      cancel: async (id) => {
        calls.push(`cancel:${String(id)}`)
        return { ...snapshot, status: 'cancelled' }
      },
      send: async (id, message) => {
        calls.push(`send:${String(id)}:${String(message)}`)
        return { job: snapshot, queued: false }
      },
      resume: async (id, message) => {
        calls.push(`resume:${String(id)}:${String(message)}`)
        return snapshot
      },
      close: async () => {},
    }
    const env = environment({ modelFunctions })
    try {
      const execution = await env.execute(`(async () => {
        const leaf = await lm.query('extract')
        const recursive = await rlm.start('investigate')
        await jobs.status(recursive.jobId)
        await jobs.send(recursive.jobId, 'new evidence')
        await jobs.cancel(recursive.jobId)
        await jobs.resume(recursive.jobId, 'continue')
        const waited = await jobs.wait(recursive.jobId)
        return { leaf: leaf.text, waited: waited.contextHandle }
      })()`)

      expect(execution.value).toEqual({ leaf: 'model answer', waited: 'ctx_result' })
      expect(calls).toEqual([
        'query:leaf:extract',
        'start:recursive:investigate',
        // The environment watches the child itself, so its effects are recorded
        // even if the program never waits.
        'wait:model-job-1',
        'status:model-job-1',
        'send:model-job-1:new evidence',
        'cancel:model-job-1',
        'resume:model-job-1:continue',
        'wait:model-job-1',
      ])
      expect(execution.operations.map((operation) => operation.kind)).toEqual([
        'lm.query',
        'rlm.start',
        'jobs.status',
        'jobs.send',
        'jobs.cancel',
        'jobs.resume',
        'jobs.wait',
      ])
      expect(execution.effects.images).toHaveLength(2)
      expect(execution.effects.evidence).toEqual([
        { kind: 'child-proof', summary: 'verified' },
        { kind: 'child-proof', summary: 'verified' },
      ])
      expect(execution.effects.artifacts).toHaveLength(2)
      const batch = await env.execute(`(async () => Promise.all(
        [1, 2, 3, 4, 5, 6].map(i => lm.query('leaf-' + i))
      ))()`)
      expect(batch.value).toHaveLength(6)
      expect(peakQueries).toBe(4)
      expect(activeQueries).toBe(0)
      expect(batch.scheduler.peakRunning).toBe(4)
    } finally {
      await env.close()
    }
  })

  test('fails model functions closed when the runtime host is absent', async () => {
    const env = environment()
    try {
      await expect(env.execute(`(async () => lm.query('work'))()`)).rejects.toThrow('model functions are unavailable')
    } finally {
      await env.close()
    }
  })

  test('rejects imports and recursive environment calls', async () => {
    const env = environment()
    try {
      await expect(env.execute(`import x from 'host-module'; x`)).rejects.toBeInstanceOf(ProgramEnvironmentError)
      await expect(env.execute(`(async () => tools.call('rlm_execute', { code: '1' }))()`)).rejects.toThrow(
        'Recursive rlm_execute calls are not allowed',
      )
    } finally {
      await env.close()
    }
  })

  test('interrupts infinite computation and enforces code, result, and operation caps', async () => {
    const wallTime = environment({ limits: { maxWallTimeMs: 10 } })
    await expect(wallTime.execute('while (true) {}')).rejects.toThrow('wall-time limit exceeded')
    await wallTime.close()

    const caps = environment({
      limits: { maxCodeChars: 80, maxResultChars: 10, maxOperationsPerExecution: 1, maxOperationsPerRun: 2 },
    })
    try {
      await expect(caps.execute('x'.repeat(81))).rejects.toThrow('code exceeds')
      await expect(caps.execute(`'${'x'.repeat(11)}'`)).rejects.toThrow('result exceeds')
      await expect(caps.execute('(async()=>{await ctx.list();await ctx.list()})()')).rejects.toThrow(
        'operation cap exceeded',
      )
    } finally {
      await caps.close()
    }

    const memory = environment()
    try {
      await expect(memory.execute('new Uint8Array(40 * 1024 * 1024).byteLength')).rejects.toThrow('out of memory')
    } finally {
      await memory.close()
    }

    const stack = environment()
    try {
      await expect(stack.execute('(function recurse(){ return recurse() })()')).rejects.toThrow()
    } finally {
      await stack.close()
    }

    const runCap = environment({ limits: { maxOperationsPerExecution: 2, maxOperationsPerRun: 2 } })
    try {
      await runCap.execute('(async()=>ctx.list())()')
      await runCap.execute('(async()=>ctx.list())()')
      await expect(runCap.execute('(async()=>ctx.list())()')).rejects.toThrow('per run')
    } finally {
      await runCap.close()
    }
  })

  test('closes cleanly after a stack overflow even when a larger stack limit is requested', async () => {
    // Regression: 512KB exceeded Bun/JSC's native WASM stack before QuickJS's
    // own guard, throwing a host RangeError through WASM and leaking GC
    // objects so runtime.dispose() aborted on gc_obj_list.
    const env = environment({ limits: { maxStackBytes: 1024 * 1024 } })
    try {
      await expect(env.execute('(function recurse(){ return recurse() })()')).rejects.toThrow(/stack overflow/i)
      expect((await env.execute('6 * 7')).value).toBe(42)
    } finally {
      await env.close()
    }
  })

  test('clamps the stack cap to 64KB so deeply nested JSON recursion stays catchable', async () => {
    // Nested JSON.stringify recursion still crashed 25/25 runs at 256KB;
    // 64KB is the verified-safe cap on both Bun and Node.
    const env = environment({ limits: { maxStackBytes: 1024 * 1024 } })
    try {
      await expect(
        env.execute(`var o = {}, p = o
          for (let i = 0; i < 200000; i++) { p.a = {}; p = p.a }
          JSON.stringify(o)`),
      ).rejects.toThrow(/stack overflow/i)
      expect((await env.execute('6 * 7')).value).toBe(42)
    } finally {
      await env.close()
    }
  })

  test('disposes temporary settlement handles when promise resolution throws', async () => {
    const env = environment()
    try {
      await env.execute('1')
      const context = (env as unknown as { context: FaultInjectableContext }).context
      const createdStrings: Array<{ alive: boolean }> = []
      const newString = context.newString.bind(context)
      context.newString = (value: string) => {
        const handle = newString(value)
        createdStrings.push(handle)
        return handle
      }
      const failNextCalls = injectCallFunctionFaults(env)
      failNextCalls(1)
      await expect(env.execute('(async () => tools.list())()')).rejects.toThrow('injected settlement failure')
      expect(createdStrings.length).toBeGreaterThan(0)
      expect(createdStrings.every((handle) => !handle.alive)).toBe(true)
      expect((await env.execute('6 * 7')).value).toBe(42)
    } finally {
      await env.close()
    }
  })

  test('disposes temporary rejection handles when promise rejection throws', async () => {
    const env = environment({
      callTool: async () => {
        throw new Error('tool failed')
      },
    })
    try {
      await env.execute('1')
      const failNextCalls = injectCallFunctionFaults(env)
      failNextCalls(1)
      await expect(env.execute(`(async () => tools.call('broken', {}))()`)).rejects.toThrow(
        'injected settlement failure',
      )
      expect((await env.execute('6 * 7')).value).toBe(42)
    } finally {
      await env.close()
    }
  })

  test('disposes the fallback rejection handle when both settlement attempts throw', async () => {
    const env = environment({ limits: { maxWallTimeMs: 20 } })
    try {
      await env.execute('1')
      const failNextCalls = injectCallFunctionFaults(env)
      failNextCalls(2)
      await expect(env.execute('(async () => tools.list())()')).rejects.toThrow('wall-time limit exceeded')
    } finally {
      await env.close()
    }
  })

  test('rejects bridge admission during close after a fire-and-forget follow-up', async () => {
    const env = environment()
    try {
      await expect(env.execute('tools.list().then(() => tools.list()); throw new Error("stop")')).rejects.toThrow(
        'stop',
      )
    } finally {
      await env.close()
    }
  })

  test('disposes the runtime even if pending-job execution throws during close', async () => {
    const env = environment()
    await env.execute('1')
    const state = env as unknown as {
      runtime: { alive: boolean; executePendingJobs: () => unknown } | null
      context: { alive: boolean } | null
    }
    const runtime = state.runtime!
    runtime.executePendingJobs = () => {
      throw new Error('injected pending-job failure')
    }
    await expect(env.close()).rejects.toThrow('injected pending-job failure')
    expect(runtime.alive).toBe(false)
    expect(state.runtime).toBeNull()
    expect(state.context).toBeNull()
  })

  test('times out a promise with no progress and rejects fire-and-forget operations', async () => {
    const pending = environment({ limits: { maxWallTimeMs: 20 } })
    try {
      await expect(pending.execute('new Promise(() => {})')).rejects.toThrow('wall-time limit exceeded')
    } finally {
      await pending.close()
    }

    const unawaited = environment()
    try {
      await expect(unawaited.execute('ctx.list(); 42')).rejects.toThrow('before all governed operations were awaited')
    } finally {
      await unawaited.close()
    }
  })

  test('cancels while an otherwise-pending guest promise is awaiting progress', async () => {
    const abort = new AbortController()
    const env = environment({ signal: abort.signal, limits: { maxWallTimeMs: 1_000 } })
    const execution = env.execute('new Promise(() => {})')
    setTimeout(() => abort.abort(), 10)
    try {
      await expect(execution).rejects.toThrow('aborted')
    } finally {
      await env.close()
    }
  })

  test('fails before execution when the run is already cancelled', async () => {
    const abort = new AbortController()
    abort.abort()
    const env = environment({ signal: abort.signal })
    await expect(env.execute('1 + 1')).rejects.toThrow('aborted')
    await env.close()
  })
})

describe('async child effects', () => {
  const VERIFIED: ToolEffectStep = { evidence: [{ kind: 'exit-status', summary: 'exit code 0' }] }
  const MUTATED: ToolEffectStep = { mutatesWorkspace: true }
  const policy = new CompletionPolicy({
    obligations: [{ id: 'verify', description: 'verification passes', evidenceKinds: ['exit-status'] }],
    k: 1,
  })

  /** Real job manager whose children produce `effects`, optionally held open until `finish()`. */
  function setup(
    effects: readonly ToolEffectStep[],
    held = false,
    limits: ProgramEnvironmentOptions['limits'] = {},
  ): { env: RlmProgramEnvironment; finish: () => void; close: () => Promise<void> } {
    let finish = (): void => {}
    const gate = held ? new Promise<void>((resolve) => (finish = resolve)) : Promise.resolve()
    const jobs = new ModelJobManager({
      model: 'test',
      depth: 0,
      run: async () => {
        await gate
        return { model: 'test', text: 'child done', isError: false, doneReason: 'stop', usage: emptyUsage(), effects }
      },
      storeResult: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2))
        return undefined
      },
    })
    const env = environment({
      modelFunctions: jobs,
      limits,
      callTool: async (name): Promise<ToolResultPayload> => {
        if (name === 'finish_child') finish()
        return {
          id: name,
          content: name,
          isError: false,
          ...(name === 'edit' ? MUTATED : {}),
          ...(name === 'verify' ? { evidence: [...VERIFIED.evidence!] } : {}),
        }
      },
    })
    return {
      env,
      finish: () => finish(),
      close: async () => {
        await env.close()
        await jobs.close()
      },
    }
  }

  /** Gate verdict for a run that was verified before the given program effects. */
  function gatePasses(...executions: readonly ProgramEffects[]): boolean {
    let state = createRunState('goal', policy.obligations)
    for (const effectSteps of [[VERIFIED], ...executions.map((effects) => effects.steps ?? [])]) {
      state = recordToolResult(state, { id: 'step', content: '', isError: false, effectSteps }, 'now')
    }
    return policy.assert(state).passed
  }

  test('repeated jobs.wait never replays child evidence past a later edit', async () => {
    const { env, close } = setup([VERIFIED])
    try {
      const first = await env.execute(`(async () => {
        globalThis.job = await rlm.start('verify')
        await jobs.wait(job.jobId)
        await tools.call('edit')
        await jobs.wait(job.jobId)
      })()`)
      expect(first.effects.evidence).toHaveLength(1)
      expect(gatePasses(first.effects)).toBe(false)

      const again = await env.execute('(async () => { await jobs.wait(job.jobId) })()')
      expect(again.effects.evidence).toEqual([])
      expect(gatePasses(first.effects, again.effects)).toBe(false)

      const fresh = await env.execute(`(async () => { await tools.call('verify') })()`)
      expect(gatePasses(first.effects, again.effects, fresh.effects)).toBe(true)
    } finally {
      await close()
    }
  })

  test('waiting on a finished query does not replay its evidence', async () => {
    const { env, close } = setup([VERIFIED])
    try {
      const result = await env.execute(`(async () => {
        const child = await rlm.query('verify')
        await tools.call('edit')
        await jobs.wait(child.jobId)
      })()`)
      expect(gatePasses(result.effects)).toBe(false)
    } finally {
      await close()
    }
  })

  test.each(['return', 'throw'])('jobs.status alone captures a completed child mutation (%s)', async (ending) => {
    const { env, close } = setup([VERIFIED, MUTATED])
    try {
      const effects = await env
        .execute(
          `(async () => {
            const job = await rlm.start('mutate')
            while ((await jobs.status(job.jobId)).status === 'running') {}
            ${ending === 'throw' ? "throw new Error('parent failed')" : ''}
          })()`,
        )
        .then(
          (result) => result.effects,
          (error: ProgramEnvironmentError) => error.effects!,
        )
      expect(effects.mutatesWorkspace).toBe(true)
      expect(effects.steps).toHaveLength(2)
      expect(gatePasses(effects)).toBe(false)
    } finally {
      await close()
    }
  })

  test('a child that finishes after its program ended is delivered once by drainEffects', async () => {
    const { env, finish, close } = setup([MUTATED], true)
    try {
      const failed = (await env
        .execute(`(async () => { await rlm.start('mutate'); throw new Error('parent failed') })()`)
        .catch((error) => error)) as ProgramEnvironmentError
      expect(failed.effects?.mutatesWorkspace).toBeUndefined()
      finish()
      await env.settle()
      expect(gatePasses(env.drainEffects())).toBe(false)
      expect(env.drainEffects().steps).toBeUndefined()
    } finally {
      await close()
    }
  })

  test('settle captures a query still running when its program hit the wall-time limit', async () => {
    const { env, finish, close } = setup([MUTATED], true, { maxWallTimeMs: 20 })
    try {
      await expect(env.execute(`(async () => { await rlm.query('mutate') })()`)).rejects.toThrow('wall-time')
      setTimeout(finish, 5)
      await env.settle()
      expect(gatePasses(env.drainEffects())).toBe(false)
    } finally {
      await close()
    }
  })

  test('child evidence that overlapped a parent edit is not verification of that edit', async () => {
    const { env, close } = setup([VERIFIED], true)
    try {
      const result = await env.execute(`(async () => {
        const job = await rlm.start('verify')
        await tools.call('edit')
        await tools.call('finish_child')
        await jobs.wait(job.jobId)
      })()`)
      expect(gatePasses(result.effects)).toBe(false)
    } finally {
      await close()
    }
  })
})
