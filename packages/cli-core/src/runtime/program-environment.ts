import {
  DefaultIntrinsics,
  newQuickJSWASMModule,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
} from 'quickjs-emscripten'
import { performance } from 'node:perf_hooks'
import type { ContextDescriptor, ContextReadResult, RunContextStore } from './context-store'
import { decodedByteLength } from './image'
import type { ProviderToolSchema } from './provider'
import type { ToolArtifact, ToolEffectStep, ToolEvidence, ToolResultPayload } from './events'
import type { ModelFunctionHost, ModelJobResult, ModelJobSnapshot } from './model-functions'
import { artifactsMutateWorkspace } from './run-state'
import {
  ProgramOperationScheduler,
  type ProgramSchedulePolicy,
  type ProgramSchedulerSnapshot,
} from './program-scheduler'
import { DEFAULT_TOOL_SCHEDULING, isParallelSafe, normalizeToolScheduling, type ToolSchedulingMetadata } from './tools'
import {
  PROGRAM_CAPABILITY_CONTRACTS,
  type ProgramCapabilityContract,
  type ProgramOperationKind,
} from './program-capabilities'

export interface ProgramEnvironmentLimits {
  readonly maxCodeChars: number
  readonly maxResultChars: number
  readonly maxMemoryBytes: number
  readonly maxStackBytes: number
  readonly maxWallTimeMs: number
  readonly maxOperationsPerExecution: number
  readonly maxOperationsPerRun: number
  readonly maxConcurrentOperations: number
}

// QuickJS's own stack guard must trip before the host WebAssembly engine's
// native stack limit. A larger limit (e.g. 512KB) lets Bun/JSC throw a host
// RangeError through the WASM frame instead of a catchable QuickJS exception,
// skipping QuickJS's unwind cleanup and leaving objects on rt->gc_obj_list, so
// runtime.dispose() aborts. Even 256KB crashes on deeply nested JSON.stringify
// recursion (25/25 runs on Bun, 10/10 on Node); 64KB is the highest cap
// verified clean on both Bun and Node. Compatibility bound: this supports
// roughly 300 plain recursive calls and a few thousand nested JSON levels;
// deeper recursion fails with a catchable stack overflow instead of aborting.
const MAX_SAFE_WASM_STACK_BYTES = 64 * 1024

export const DEFAULT_PROGRAM_ENVIRONMENT_LIMITS: ProgramEnvironmentLimits = {
  maxCodeChars: 32_000,
  maxResultChars: 64_000,
  maxMemoryBytes: 32 * 1024 * 1024,
  maxStackBytes: MAX_SAFE_WASM_STACK_BYTES,
  maxWallTimeMs: 120_000,
  maxOperationsPerExecution: 64,
  maxOperationsPerRun: 256,
  maxConcurrentOperations: 4,
}

export interface ProgramOperationRecord {
  readonly id: string
  readonly index: number
  readonly kind: ProgramOperationKind
  readonly arguments: readonly unknown[]
  readonly startedAt: string
  readonly endedAt: string
  readonly queueWaitMs: number
  readonly parallelized: boolean
  readonly resourceClass: import('./tools').ToolResourceClass
  readonly status: 'ok' | 'error'
  readonly result?: unknown
  readonly error?: string
}

export type ProgramEffectStep = ToolEffectStep

export interface ProgramEffects {
  readonly images: readonly import('./image').ImageContent[]
  readonly evidence: readonly ToolEvidence[]
  readonly artifacts: readonly ToolArtifact[]
  /** True when any program tool call changed workspace files. */
  readonly mutatesWorkspace?: boolean
  /** Ordered per-call effects so hosts can replay edits/verification in sequence. */
  readonly steps?: readonly ProgramEffectStep[]
}

export interface ProgramExecutionResult {
  readonly value: unknown
  readonly operations: readonly ProgramOperationRecord[]
  readonly effects: ProgramEffects
  readonly scheduler: ProgramSchedulerSnapshot
  readonly durationMs: number
}

export interface ProgramEnvironmentOptions {
  readonly contextStore: RunContextStore
  readonly listTools: () => readonly ProviderToolSchema[]
  readonly callTool: (name: string, input: unknown) => Promise<ToolResultPayload>
  /** Normalized registry metadata. Missing metadata is serial/non-speculative. */
  readonly toolScheduling?: (name: string) => ToolSchedulingMetadata
  /** Runtime-owned model functions. Absent capabilities fail closed. */
  readonly modelFunctions?: ModelFunctionHost
  readonly limits?: Partial<ProgramEnvironmentLimits>
  readonly signal?: AbortSignal
  readonly clock?: () => Date
  readonly onOperation?: (operation: ProgramOperationRecord) => void | Promise<void>
}

export class ProgramEnvironmentError extends Error {
  /** Partial effects captured before the program failed, when available. */
  readonly effects?: ProgramEffects

  constructor(message: string, effects?: ProgramEffects) {
    super(message)
    this.name = 'ProgramEnvironmentError'
    this.effects = effects
  }
}

/**
 * Persistent, per-run QuickJS/Wasm environment with no ambient host APIs.
 * All effects cross the single JSON bridge installed during initialization.
 */
export class RlmProgramEnvironment {
  private readonly limits: ProgramEnvironmentLimits
  private runtime: QuickJSRuntime | null = null
  private context: QuickJSContext | null = null
  private initializing: Promise<void> | null = null
  private running = false
  private closed = false
  private totalOperations = 0
  private executionOperations = 0
  private operationRecords: ProgramOperationRecord[] = []
  /** Effects not yet handed to the host, in the order they were observed. */
  private steps: ProgramEffectStep[] = []
  /** Counts observed workspace edits, so evidence gathered across one can be rejected. */
  private mutationEpoch = 0
  /** One watcher per child attempt; it records the child's effects when the child settles. */
  private readonly childWatchers = new Map<string, Promise<void>>()
  private readonly recordedChildren = new Set<string>()
  private activeDeadline = Number.POSITIVE_INFINITY
  private readonly scheduler: ProgramOperationScheduler
  private readonly pendingBridgeTasks = new Set<Promise<void>>()
  private pendingBridgeOperations = 0

  constructor(private readonly options: ProgramEnvironmentOptions) {
    const requested = { ...DEFAULT_PROGRAM_ENVIRONMENT_LIMITS, ...options.limits }
    validateLimits(requested)
    this.limits = {
      ...requested,
      // Clamp instead of allowing a stack limit that aborts the whole process.
      maxStackBytes: Math.min(requested.maxStackBytes, MAX_SAFE_WASM_STACK_BYTES),
    }
    this.scheduler = new ProgramOperationScheduler({ maxConcurrent: this.limits.maxConcurrentOperations })
  }

  schedulerSnapshot(): ProgramSchedulerSnapshot {
    return this.scheduler.snapshot()
  }

  async execute(code: string): Promise<ProgramExecutionResult> {
    if (this.closed) throw new ProgramEnvironmentError('RLM program environment is closed.')
    if (this.running)
      throw new ProgramEnvironmentError('Concurrent execution in one RLM program environment is not allowed.')
    if (typeof code !== 'string' || code.length === 0)
      throw new ProgramEnvironmentError('Program code must not be empty.')
    if (code.length > this.limits.maxCodeChars) {
      throw new ProgramEnvironmentError(
        `Program code exceeds the ${this.limits.maxCodeChars}-character cap (${code.length}).`,
      )
    }
    if (this.options.signal?.aborted) throw new ProgramEnvironmentError('RLM program execution aborted.')

    await this.initialize()
    const context = this.requireContext()
    this.running = true
    this.executionOperations = 0
    this.operationRecords = []
    const started = performance.now()
    this.activeDeadline = started + this.limits.maxWallTimeMs

    try {
      const result = context.evalCode(code, 'rlm-program.js', { type: 'global', strict: true })
      const handle = context.unwrapResult(result)
      try {
        const value = await this.readExecutionValue(context, handle)
        const serialized = JSON.stringify(value)
        if (serialized.length > this.limits.maxResultChars) {
          throw new ProgramEnvironmentError(
            `Program result exceeds the ${this.limits.maxResultChars}-character cap (${serialized.length}).`,
          )
        }
        return {
          value,
          operations: [...this.operationRecords],
          effects: this.drainEffects(),
          scheduler: this.scheduler.snapshot(),
          durationMs: Math.max(0, performance.now() - started),
        }
      } finally {
        handle.dispose()
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const effects = this.drainEffects()
      if (message.includes('interrupted')) {
        throw new ProgramEnvironmentError(
          this.options.signal?.aborted ? 'RLM program execution aborted.' : 'RLM program wall-time limit exceeded.',
          effects,
        )
      }
      if (error instanceof ProgramEnvironmentError) {
        throw new ProgramEnvironmentError(error.message, error.effects ?? effects)
      }
      throw new ProgramEnvironmentError(message, effects)
    } finally {
      this.activeDeadline = Number.POSITIVE_INFINITY
      this.running = false
    }
  }

  /**
   * Hand over every effect recorded since the last drain. `execute()` drains
   * into its own result; hosts call this for async children that settled after
   * the program that started them had already ended.
   */
  drainEffects(): ProgramEffects {
    const steps = this.steps
    this.steps = []
    return {
      images: steps.flatMap((step) => step.images ?? []),
      evidence: steps.flatMap((step) => step.evidence ?? []),
      artifacts: steps.flatMap((step) => step.artifacts ?? []),
      ...(steps.some(stepMutatesWorkspace) ? { mutatesWorkspace: true } : {}),
      ...(steps.length > 0 ? { steps } : {}),
    }
  }

  /**
   * Resolve once all work started so far has finished and been recorded:
   * operations outliving a program that timed out, then async children.
   */
  async settle(): Promise<void> {
    await Promise.allSettled(Array.from(this.pendingBridgeTasks))
    await Promise.all(Array.from(this.childWatchers.values()))
  }

  /** Report a workspace edit made outside this environment, e.g. by a direct tool call. */
  noteWorkspaceMutation(): void {
    this.mutationEpoch++
    this.steps = this.steps.map(withoutEvidence)
  }

  /**
   * Record one operation's ordered effects. `startedEpoch` is the mutation
   * epoch when the operation began: if the workspace changed since, its
   * evidence may describe the old workspace and is dropped.
   */
  private recordEffectSteps(steps: readonly ProgramEffectStep[], startedEpoch: number): void {
    const overlappedEdit = startedEpoch !== this.mutationEpoch
    for (const step of steps) {
      this.steps.push(overlappedEdit ? withoutEvidence(step) : step)
      if (stepMutatesWorkspace(step)) this.mutationEpoch++
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    try {
      await this.initializing?.catch(() => {})
      await this.scheduler.close()
      await Promise.allSettled(Array.from(this.pendingBridgeTasks))
      this.executePendingJobs()
    } finally {
      this.disposeRuntime()
    }
  }

  private disposeRuntime(): void {
    const context = this.context
    const runtime = this.runtime
    this.context = null
    this.runtime = null
    if (context?.alive) {
      // Native host refs must be released while their owning runtime is alive.
      context.setProp(context.global, '__orchentra_call', context.undefined)
      context.dispose()
    }
    if (runtime?.alive) runtime.dispose()
  }

  private async initialize(): Promise<void> {
    if (this.context) return
    if (!this.initializing) this.initializing = this.createRuntime()
    await this.initializing
  }

  private async createRuntime(): Promise<void> {
    try {
      const module = await newQuickJSWASMModule()
      if (this.options.signal?.aborted) throw new ProgramEnvironmentError('RLM program execution aborted.')
      const runtime = module.newRuntime()
      this.runtime = runtime
      runtime.setMemoryLimit(this.limits.maxMemoryBytes)
      runtime.setMaxStackSize(this.limits.maxStackBytes)
      runtime.setInterruptHandler(
        () => this.options.signal?.aborted === true || performance.now() > this.activeDeadline,
      )
      const context = runtime.newContext({
        intrinsics: { ...DefaultIntrinsics, Date: false },
      })
      this.context = context

      const bridge = context.newFunction(
        '__orchentra_call',
        (operationHandle: QuickJSHandle, payloadHandle: QuickJSHandle) => {
          // Reject new work before allocating a deferred promise once shutdown
          // has started; otherwise jobs drained during close() can create a
          // settlement lifetime that no longer awaits cleanup.
          if (this.closed) throw new ProgramEnvironmentError('RLM program environment is closed.')
          // QuickJS argument handles are borrowed for this callback only; copy
          // them to host strings before queueing asynchronous work.
          const operation = readString(context, operationHandle, 'operation')
          const payloadJson = readString(context, payloadHandle, 'payload')
          const args = parseArguments(payloadJson)
          const policy = this.schedulingFor(operation, args)
          const submittedAt = performance.now()
          const deferred = context.newPromise()
          const settle = (kind: 'resolve' | 'reject', value: unknown): void => {
            if (!context.alive) return
            let settlementHandle: QuickJSHandle | undefined
            try {
              settlementHandle =
                kind === 'resolve'
                  ? context.newString(JSON.stringify({ ok: true, value }))
                  : context.newError(value as Error)
              if (kind === 'resolve') deferred.resolve(settlementHandle)
              else deferred.reject(settlementHandle)
            } catch (error) {
              // Never strand the deferred promise's settlement or resolver
              // handles if serialization or QuickJS settlement throws.
              // handle.consume() skips dispose() when its callback throws, so
              // release every temporary handle in explicit finally blocks.
              let fallbackHandle: QuickJSHandle | undefined
              try {
                if (context.alive) {
                  fallbackHandle = context.newError(error as Error)
                  deferred.reject(fallbackHandle)
                }
              } catch {
                // deferred.dispose() below still releases resolve/reject handles.
              } finally {
                fallbackHandle?.dispose()
              }
            } finally {
              settlementHandle?.dispose()
              deferred.dispose()
            }
          }
          this.pendingBridgeOperations++
          let settled: Promise<void>
          try {
            const scheduled = this.scheduler.schedule(policy, () => this.dispatch(operation, args, policy, submittedAt))
            settled = scheduled
              .then(
                (value) => settle('resolve', value),
                (error: unknown) => settle('reject', error),
              )
              .finally(() => {
                this.pendingBridgeOperations--
                this.pendingBridgeTasks.delete(settled)
              })
          } catch (error) {
            this.pendingBridgeOperations--
            deferred.dispose()
            throw error
          }
          this.pendingBridgeTasks.add(settled)
          return deferred.handle
        },
      )
      try {
        context.setProp(context.global, '__orchentra_call', bridge)
      } finally {
        bridge.dispose()
      }

      const bootstrap = context.evalCode(BOOTSTRAP_SOURCE, 'rlm-bootstrap.js', {
        type: 'global',
        strict: true,
      })
      context.unwrapResult(bootstrap).dispose()
    } catch (error) {
      this.closed = true
      this.disposeRuntime()
      if (this.options.signal?.aborted) throw new ProgramEnvironmentError('RLM program execution aborted.')
      throw new ProgramEnvironmentError(
        `Unable to initialize the RLM Wasm environment: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  private async dispatch(
    rawOperation: string,
    args: readonly unknown[],
    policy: ProgramSchedulePolicy,
    submittedAt: number,
  ): Promise<unknown> {
    const operation = asOperationKind(rawOperation)
    const contract = PROGRAM_CAPABILITY_CONTRACTS.find((candidate) => candidate.operation === operation)!
    if (args.length < contract.minArgs || args.length > contract.maxArgs) {
      throw new ProgramEnvironmentError(
        `${contract.signature} expects ${formatArgumentRange(contract.minArgs, contract.maxArgs)}; received ${args.length}.`,
      )
    }
    this.executionOperations++
    this.totalOperations++
    if (this.executionOperations > this.limits.maxOperationsPerExecution) {
      throw new ProgramEnvironmentError(
        `Program operation cap exceeded (${this.limits.maxOperationsPerExecution} per execution).`,
      )
    }
    if (this.totalOperations > this.limits.maxOperationsPerRun) {
      throw new ProgramEnvironmentError(`Program operation cap exceeded (${this.limits.maxOperationsPerRun} per run).`)
    }
    if (this.options.signal?.aborted) throw new ProgramEnvironmentError('RLM program execution aborted.')
    if (performance.now() > this.activeDeadline) {
      throw new ProgramEnvironmentError('RLM program wall-time limit exceeded.')
    }

    const index = this.totalOperations
    const id = `program-op-${index}`
    const startedAt = this.now().toISOString()
    const queueWaitMs = Math.max(0, performance.now() - submittedAt)
    try {
      const value = await this.perform(operation, args)
      if (this.options.signal?.aborted) throw new ProgramEnvironmentError('RLM program execution aborted.')
      if (performance.now() > this.activeDeadline) {
        throw new ProgramEnvironmentError('RLM program wall-time limit exceeded.')
      }
      const record: ProgramOperationRecord = {
        id,
        index,
        kind: operation,
        arguments: jsonClone(args) as readonly unknown[],
        startedAt,
        endedAt: this.now().toISOString(),
        queueWaitMs,
        parallelized: policy.parallelSafe,
        resourceClass: policy.resourceClass,
        status: 'ok',
        result: jsonClone(value),
      }
      this.operationRecords.push(record)
      await this.options.onOperation?.(record)
      return value
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const record: ProgramOperationRecord = {
        id,
        index,
        kind: operation,
        arguments: jsonClone(args) as readonly unknown[],
        startedAt,
        endedAt: this.now().toISOString(),
        queueWaitMs,
        parallelized: policy.parallelSafe,
        resourceClass: policy.resourceClass,
        status: 'error',
        error: message,
      }
      this.operationRecords.push(record)
      await this.options.onOperation?.(record)
      throw error
    }
  }

  private schedulingFor(rawOperation: string, args: readonly unknown[]): ProgramSchedulePolicy {
    const operation = asOperationKind(rawOperation)
    if (operation === 'tools.call') {
      const name = typeof args[0] === 'string' ? args[0] : ''
      const metadata = normalizeToolScheduling(this.options.toolScheduling?.(name) ?? DEFAULT_TOOL_SCHEDULING)
      return { parallelSafe: isParallelSafe(metadata), resourceClass: metadata.resourceClass }
    }
    if (
      operation === 'ctx.list' ||
      operation === 'ctx.read' ||
      operation === 'ctx.search' ||
      operation === 'tools.list'
    ) {
      return { parallelSafe: true, resourceClass: 'context' }
    }
    if (operation === 'lm.query' || operation === 'jobs.wait' || operation === 'jobs.status') {
      return { parallelSafe: true, resourceClass: 'model' }
    }
    return { parallelSafe: false, resourceClass: operation === 'ctx.store' ? 'context' : 'model' }
  }

  private async perform(operation: ProgramOperationKind, args: readonly unknown[]): Promise<unknown> {
    switch (operation) {
      case 'ctx.list':
        return this.options.contextStore.list(optionalInteger(args[0]))
      case 'ctx.read': {
        const options = optionalObject(args[1], 'ctx.read options')
        return sanitizeRead(
          this.options.contextStore.read(
            requiredString(args[0], 'handle'),
            optionalInteger(options.offset),
            optionalInteger(options.limit),
          ),
        )
      }
      case 'ctx.search': {
        const options = optionalObject(args[2], 'ctx.search options')
        return this.options.contextStore.search(
          requiredString(args[0], 'handle'),
          requiredString(args[1], 'query'),
          optionalInteger(options.limit),
        )
      }
      case 'ctx.store': {
        const value = args[0]
        const summary = args[1]
        if (summary !== undefined && typeof summary !== 'string') {
          throw new ProgramEnvironmentError('ctx.store summary must be a string when provided.')
        }
        const hasText = typeof value === 'string'
        return this.options.contextStore.store({
          kind: hasText ? 'text' : 'json',
          trust: 'untrusted',
          provenance: { kind: 'model' },
          summary,
          value: hasText ? { text: value } : { data: value },
        })
      }
      case 'tools.list':
        return this.options.listTools().filter((tool) => tool.name !== 'rlm_execute')
      case 'tools.call': {
        const name = requiredString(args[0], 'name')
        if (name === 'rlm_execute') throw new ProgramEnvironmentError('Recursive rlm_execute calls are not allowed.')
        const startedEpoch = this.mutationEpoch
        const result = await this.options.callTool(name, args[1] ?? {})
        this.recordEffectSteps(
          [{ tool: name, ...(result.isError ? { isError: true } : {}), ...effectFields(result) }],
          startedEpoch,
        )
        let descriptor: ContextDescriptor | undefined
        const rich =
          result.data !== undefined ||
          (result.images?.length ?? 0) > 0 ||
          (result.evidence?.length ?? 0) > 0 ||
          (result.artifacts?.length ?? 0) > 0
        if (rich || result.content.length > 8_000) {
          try {
            descriptor = await this.options.contextStore.storeToolResult(result, name)
          } catch {
            // The JSON result cap still fails closed if the legacy content is
            // too large; context quota failure never hides the tool outcome.
          }
        }
        return sanitizeToolResult(result, descriptor)
      }
      case 'lm.query':
        return this.queryModel('leaf', args)
      case 'lm.start':
        return this.startChild((host) => host.start('leaf', args[0], args[1]))
      case 'rlm.query':
        return this.queryModel('recursive', args)
      case 'rlm.start':
        return this.startChild((host) => host.start('recursive', args[0], args[1]))
      case 'jobs.status': {
        const status = this.requireModelFunctions().status(args[0])
        // A finished child's effects must be on record before the program can
        // act on the news that it finished.
        const jobs = Array.isArray(status) ? (status as readonly ModelJobSnapshot[]) : [status as ModelJobSnapshot]
        for (const job of jobs) {
          if (job.status === 'running') continue
          this.watchChild(job)
          await this.childWatchers.get(childKey(job))
        }
        return status
      }
      case 'jobs.wait': {
        const startedEpoch = this.mutationEpoch
        const result = await this.requireModelFunctions().wait(args[0])
        this.recordChild(result, startedEpoch)
        return sanitizeModelResult(result)
      }
      case 'jobs.cancel':
        return this.requireModelFunctions().cancel(args[0])
      case 'jobs.send':
        return this.requireModelFunctions().send(args[0], args[1])
      case 'jobs.resume':
        return this.startChild((host) => host.resume(args[0], args[1]))
    }
  }

  private requireModelFunctions(): ModelFunctionHost {
    if (!this.options.modelFunctions) {
      throw new ProgramEnvironmentError('RLM model functions are unavailable in this runtime.')
    }
    return this.options.modelFunctions
  }

  private async queryModel(kind: 'leaf' | 'recursive', args: readonly unknown[]): Promise<unknown> {
    const startedEpoch = this.mutationEpoch
    const result = await this.requireModelFunctions().query(kind, args[0], args[1])
    this.recordChild(result, startedEpoch)
    return sanitizeModelResult(result)
  }

  private async startChild(start: (host: ModelFunctionHost) => Promise<ModelJobSnapshot>): Promise<ModelJobSnapshot> {
    const startedEpoch = this.mutationEpoch
    return this.watchChild(await start(this.requireModelFunctions()), startedEpoch)
  }

  /** Record a started child when it settles, whether or not the program ever waits on it. */
  private watchChild(job: ModelJobSnapshot, startedEpoch = this.mutationEpoch): ModelJobSnapshot {
    const key = childKey(job)
    if (!this.childWatchers.has(key)) {
      const watcher = this.requireModelFunctions()
        .wait(job.jobId)
        .then(
          (result) => this.recordChild(result, startedEpoch),
          // The host refused the wait, so there is no result to record. An
          // explicit jobs.wait still surfaces the same error to the program.
          () => {},
        )
      this.childWatchers.set(key, watcher)
    }
    return job
  }

  /** Host results are cached per attempt, so each attempt is recorded at most once. */
  private recordChild(result: ModelJobResult, startedEpoch: number): void {
    const key = childKey(result)
    if (this.recordedChildren.has(key)) return
    this.recordedChildren.add(key)
    const steps: ProgramEffectStep[] = result.effects?.length ? [...result.effects] : [effectFields(result)]
    if (result.mutatesWorkspace === true && !steps.some(stepMutatesWorkspace)) steps.push({ mutatesWorkspace: true })
    this.recordEffectSteps(
      steps.filter((step) => Object.keys(step).length > 0),
      startedEpoch,
    )
  }

  private requireContext(): QuickJSContext {
    if (!this.context) throw new ProgramEnvironmentError('RLM program environment failed to initialize.')
    return this.context
  }

  private async readExecutionValue(context: QuickJSContext, handle: QuickJSHandle): Promise<unknown> {
    for (;;) {
      this.executePendingJobs()
      if (this.options.signal?.aborted) throw new ProgramEnvironmentError('RLM program execution aborted.')
      if (performance.now() > this.activeDeadline) {
        throw new ProgramEnvironmentError('RLM program wall-time limit exceeded.')
      }

      const state = context.getPromiseState(handle)
      if (state.type === 'pending') {
        await this.waitForProgramProgress()
        continue
      }

      if (this.pendingBridgeOperations > 0) {
        if (state.type === 'fulfilled' && !state.notAPromise) state.value.dispose()
        if (state.type === 'rejected') state.error.dispose()
        await this.waitForProgramProgress()
        this.executePendingJobs()
        throw new ProgramEnvironmentError('Program returned before all governed operations were awaited.')
      }

      if (state.type === 'fulfilled' && state.notAPromise) return jsonClone(context.dump(handle))
      if (state.type === 'fulfilled') {
        try {
          return jsonClone(context.dump(state.value))
        } finally {
          state.value.dispose()
        }
      }
      context.unwrapResult(state)
    }
  }

  private async waitForProgramProgress(): Promise<void> {
    const remaining = this.activeDeadline - performance.now()
    if (remaining <= 0) throw new ProgramEnvironmentError('RLM program wall-time limit exceeded.')
    const signal = this.options.signal
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new ProgramEnvironmentError('RLM program wall-time limit exceeded.')), remaining)
    })
    const aborted = new Promise<never>((_resolve, reject) => {
      if (!signal) return
      onAbort = () => reject(new ProgramEnvironmentError('RLM program execution aborted.'))
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      if (this.pendingBridgeOperations > 0)
        await Promise.race([...Array.from(this.pendingBridgeTasks), deadline, aborted])
      else await Promise.race([deadline, aborted])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  private executePendingJobs(): void {
    const runtime = this.runtime
    const context = this.context
    if (!runtime || !context || !runtime.alive || !context.alive) return
    const jobs = runtime.executePendingJobs()
    // unwrapResult consumes the failure handle before throwing, so never
    // dispose it again on the error path.
    if (jobs.error) context.unwrapResult(jobs)
    else jobs.dispose()
  }

  private now(): Date {
    return this.options.clock?.() ?? new Date()
  }
}

const BOOTSTRAP_SOURCE = buildBootstrapSource(PROGRAM_CAPABILITY_CONTRACTS)

function buildBootstrapSource(contracts: readonly ProgramCapabilityContract[]): string {
  const definitions = JSON.stringify(
    contracts.map(({ operation, namespace, method }) => ({ operation, namespace, method })),
  )
  return `
  (() => {
    const invoke = async (operation, args) => {
      const envelope = JSON.parse(await __orchentra_call(operation, JSON.stringify(args)))
      if (!envelope.ok) throw new Error(envelope.error || 'host operation failed')
      return envelope.value
    }
    const namespaces = Object.create(null)
    for (const definition of ${definitions}) {
      const api = namespaces[definition.namespace] || (namespaces[definition.namespace] = Object.create(null))
      Object.defineProperty(api, definition.method, {
        value: (...args) => invoke(definition.operation, args),
        enumerable: true,
        writable: false,
        configurable: false,
      })
    }
    for (const [namespace, api] of Object.entries(namespaces)) {
      Object.defineProperty(globalThis, namespace, {
        value: Object.freeze(api),
        enumerable: true,
        writable: false,
        configurable: false,
      })
    }
    if (globalThis.Math) {
      Object.defineProperty(globalThis.Math, 'random', {
        value: () => { throw new Error('randomness is unavailable in the RLM environment') },
        writable: false,
        configurable: false,
      })
    }
  })()
  `
}

function childKey(job: ModelJobSnapshot): string {
  return `${job.jobId}:${job.attempt}`
}

function effectFields(source: ToolResultPayload | ModelJobResult): ProgramEffectStep {
  return {
    ...(source.images?.length ? { images: [...source.images] } : {}),
    ...(source.evidence?.length ? { evidence: [...source.evidence] } : {}),
    ...(source.artifacts?.length ? { artifacts: [...source.artifacts] } : {}),
    ...(source.mutatesWorkspace === true ? { mutatesWorkspace: true } : {}),
  }
}

function stepMutatesWorkspace(step: ProgramEffectStep): boolean {
  return step.mutatesWorkspace === true || artifactsMutateWorkspace(step.artifacts)
}

function withoutEvidence({ evidence: _evidence, ...step }: ProgramEffectStep): ProgramEffectStep {
  return step
}

function sanitizeRead(result: ContextReadResult): unknown {
  return {
    ...result,
    images: result.images?.map((image) => ({ mediaType: image.mediaType, bytes: decodedByteLength(image.data) })),
  }
}

function sanitizeToolResult(result: ToolResultPayload, descriptor?: ContextDescriptor): unknown {
  const offloaded = descriptor !== undefined && result.content.length > 8_000
  return {
    id: result.id,
    content: offloaded ? `[context_handle ${descriptor.handle}] ${descriptor.summary}` : result.content,
    isError: result.isError,
    contextHandle: descriptor?.handle,
    data: result.data,
    images: result.images?.map((image) => ({ mediaType: image.mediaType, bytes: decodedByteLength(image.data) })),
    artifacts: result.artifacts,
    evidence: result.evidence,
  }
}

function sanitizeModelResult(result: ModelJobResult): unknown {
  const maxInlineChars = 4_000
  const truncated = result.text.length > maxInlineChars
  return {
    jobId: result.jobId,
    callKind: result.callKind,
    status: result.status,
    model: result.model,
    depth: result.depth,
    attempt: result.attempt,
    startedAt: result.startedAt,
    endedAt: result.endedAt,
    doneReason: result.doneReason,
    contextHandle: result.contextHandle,
    traceId: result.traceId,
    usage: result.usage,
    text: truncated
      ? `${result.text.slice(0, maxInlineChars)}\n[truncated; read contextHandle for full result]`
      : result.text,
    truncated,
    isError: result.isError,
    ...(result.mutatesWorkspace === true ? { mutatesWorkspace: true } : {}),
    images: result.images?.map((image) => ({ mediaType: image.mediaType, bytes: decodedByteLength(image.data) })),
    artifacts: result.artifacts,
    evidence: result.evidence,
  }
}

function asOperationKind(value: string): ProgramOperationKind {
  const allowed = PROGRAM_CAPABILITY_CONTRACTS.map((contract) => contract.operation)
  if (!allowed.includes(value as ProgramOperationKind)) {
    throw new ProgramEnvironmentError(`Unsupported program operation: ${value}`)
  }
  return value as ProgramOperationKind
}

function readString(context: QuickJSContext, handle: QuickJSHandle, label: string): string {
  if (context.typeof(handle) !== 'string') throw new ProgramEnvironmentError(`${label} must be a string.`)
  return context.getString(handle)
}

function parseArguments(value: string): readonly unknown[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new ProgramEnvironmentError('Program operation payload must be valid JSON.')
  }
  if (!Array.isArray(parsed)) throw new ProgramEnvironmentError('Program operation arguments must be a JSON array.')
  return parsed
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim())
    throw new ProgramEnvironmentError(`${label} must be a non-empty string.`)
  return value
}

function optionalInteger(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isInteger(value)) throw new ProgramEnvironmentError('Expected an integer option.')
  return value as number
}

function optionalObject(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value))
    throw new ProgramEnvironmentError(`${label} must be an object.`)
  return value as Record<string, unknown>
}

function formatArgumentRange(min: number, max: number): string {
  if (min === max) return `${min} argument${min === 1 ? '' : 's'}`
  return `${min}-${max} arguments`
}

function jsonClone(value: unknown): unknown {
  try {
    const serialized = JSON.stringify(value === undefined ? null : value)
    return JSON.parse(serialized) as unknown
  } catch (error) {
    throw new ProgramEnvironmentError(
      `Program values must be JSON-serializable: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function validateLimits(limits: ProgramEnvironmentLimits): void {
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isInteger(value) || value < 1) {
      throw new ProgramEnvironmentError(`Program environment limit ${name} must be a positive integer.`)
    }
  }
}
