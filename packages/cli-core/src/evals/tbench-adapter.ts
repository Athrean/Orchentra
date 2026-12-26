import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { ResolvedPermissionMode } from '../runtime/config-types'
import type { ExecutionProfile } from '../runtime/execution-profile'
import type { DoneReason, UsageTotals } from '../runtime/events'
import { redactPersistedData, type TraceEvent, type TraceManifest } from '../runtime/trace'
import { readTraceEvents, readTraceManifest } from '../runtime/trajectory'

export interface TerminalBenchTask {
  id: string
  instruction: string
  timeoutSec: number
  verifierTimeoutSec?: number
}

export interface TerminalBenchSmokeOptions {
  /** Prepared task workspace. Use a separate workspace for each concurrent trial. */
  workdir: string
  /** Directory in which to write trajectory.json. */
  outputDir: string
  /** CLI executable and any launcher arguments, e.g. ['bun', '--no-env-file', '/repo/apps/cli/src/main.ts']. */
  command: string[]
  model?: string
  /**
   * Defaults to full-access, because nobody can approve a shell command in a headless run. Commands then
   * run without a sandbox, so run the trial in a container or choose a stricter mode.
   */
  permissionMode?: ResolvedPermissionMode | 'full-access'
  executionProfile?: ExecutionProfile
  /** Saved logins to expose to the agent. Linked, not copied, so a token refreshed during the run is kept. */
  credentialsFile?: string
  /** Only these additional variables are passed to the agent (e.g. a provider API key). */
  env?: Record<string, string>
  /** Local verifier argv. A pass requires exit zero. Runs in the same workspace with a fresh environment. */
  verifier?: string[]
}

type Classification = 'timeout' | 'loop' | 'tool_error' | 'verification_failed' | 'unverified' | 'passed'

interface AtifStep {
  step_id: number
  source: 'agent' | 'user'
  message: string
  tool_calls?: { tool_call_id: string; function_name: string; arguments: object }[]
  observation?: { results: { source_call_id: string; content: string; extra: { is_error: boolean } }[] }
}

interface ProcessOutcome {
  exitCode: number
  timedOut: boolean
  spawnError?: string
}

interface Trace {
  id: string
  events: TraceEvent[]
  manifest?: TraceManifest
}

interface TokenMetrics {
  total_prompt_tokens?: number
  total_completion_tokens?: number
  total_cached_tokens?: number
}

export interface TerminalBenchTrajectory {
  schema_version: 'ATIF-v1.5'
  session_id: string
  agent: { name: string; version: string; model_name: string }
  steps: AtifStep[]
  final_metrics: TokenMetrics & { total_steps: number }
  extra: {
    task_id: string
    classification: Classification
    passed: boolean
    exit_code: number
    wall_time_ms: number
    tool_calls: number
    trace_id: string | null
    done_reason: DoneReason | null
    verifier_exit_code: number | null
    error: string | null
  }
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

async function readOptional(path: string): Promise<string | undefined> {
  return readFile(path, 'utf8').catch((error: unknown) => {
    if (!missing(error)) throw error
    return undefined
  })
}

function timeoutMs(seconds: unknown): number {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > 2 ** 31 - 1) {
    throw new Error('expected a positive Terminal-Bench timeout within the timer range')
  }
  return Math.ceil(seconds * 1000)
}

/** Read a Terminal-Bench task directory or a local JSON fixture file. */
export async function loadTerminalBenchTask(path: string): Promise<TerminalBenchTask> {
  const directory = (await stat(path)).isDirectory()
  const json = directory ? await readOptional(join(path, 'task.json')) : await readFile(path, 'utf8')
  const toml = json === undefined ? await readOptional(join(path, 'task.toml')) : undefined
  const yaml = json === undefined && toml === undefined ? await readOptional(join(path, 'task.yaml')) : undefined
  const spec = (
    json !== undefined ? JSON.parse(json) : toml !== undefined ? Bun.TOML.parse(toml) : Bun.YAML.parse(yaml ?? '{}')
  ) as {
    id?: string
    instruction?: string
    timeoutSec?: number
    verifierTimeoutSec?: number
    max_agent_timeout_sec?: number
    max_test_timeout_sec?: number
    agent?: { timeout_sec?: number }
    verifier?: { timeout_sec?: number }
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('expected a Terminal-Bench task object')
  const instruction =
    (json === undefined ? await readOptional(join(path, 'instruction.md')) : undefined) ?? spec.instruction
  if (typeof instruction !== 'string' || !instruction.trim()) throw new Error('missing Terminal-Bench instruction')
  const id = spec.id ?? basename(resolve(path), directory ? '' : '.json')
  if (typeof id !== 'string' || !id.trim()) throw new Error('invalid Terminal-Bench task id')
  const timeoutSec = spec.timeoutSec ?? spec.agent?.timeout_sec ?? spec.max_agent_timeout_sec ?? 360
  const verifierTimeoutSec = spec.verifierTimeoutSec ?? spec.verifier?.timeout_sec ?? spec.max_test_timeout_sec ?? 60
  timeoutMs(timeoutSec)
  timeoutMs(verifierTimeoutSec)
  return { id, instruction: instruction.trimEnd(), timeoutSec, verifierTimeoutSec }
}

function isolatedEnv(home: string, extra?: Record<string, string>): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    ...extra,
    HOME: home,
    TMPDIR: home,
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'),
    XDG_DATA_HOME: join(home, 'data'),
    NO_COLOR: '1',
    TERM: 'dumb',
    ORCHENTRA_NO_CLAUDE_CODE_IMPORT: '1',
  }
}

export function buildTerminalBenchInvocation(
  task: TerminalBenchTask,
  options: TerminalBenchSmokeOptions,
  home: string,
): { cmd: string[]; cwd: string; timeoutMs: number; env: Record<string, string> } {
  if (!task.instruction.trim() || !options.command[0])
    throw new Error('Terminal-Bench requires an instruction and CLI command')
  const cmd = [...options.command, '--permission-mode', options.permissionMode ?? 'full-access']
  if (options.model) cmd.push('--model', options.model)
  if (options.executionProfile) cmd.push('--execution-profile', options.executionProfile)
  cmd.push('-p', task.instruction)
  return {
    cmd,
    cwd: resolve(options.workdir),
    timeoutMs: timeoutMs(task.timeoutSec),
    env: isolatedEnv(home, options.env),
  }
}

function runCommand(
  cmd: string[],
  cwd: string,
  env: Record<string, string>,
  deadlineMs: number,
): Promise<ProcessOutcome> {
  return new Promise((resolve) => {
    const group = process.platform !== 'win32'
    const child = spawn(cmd[0]!, cmd.slice(1), { cwd, env, detached: group, stdio: 'ignore' })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      if (!group || child.pid === undefined) return void child.kill('SIGKILL')
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL')
      }
    }, deadlineMs)
    child.once('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      resolve({ exitCode: 127, timedOut, spawnError: error.code ?? 'spawn_failed' })
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ exitCode: timedOut ? 124 : (code ?? 1), timedOut })
    })
  })
}

async function traceIds(cwd: string): Promise<string[]> {
  const entries = await readdir(join(cwd, '.orchentra', 'traces'), { withFileTypes: true }).catch((error: unknown) => {
    if (missing(error)) return []
    throw error
  })
  return entries.filter((entry) => entry.isDirectory() && /^[\w-]{1,160}$/.test(entry.name)).map((entry) => entry.name)
}

async function findTrace(cwd: string, previous: Set<string>, instruction: string): Promise<Trace | undefined> {
  const candidates = (await traceIds(cwd)).filter((id) => !previous.has(id))
  const prompt = redactPersistedData(instruction)
  let root: Trace | undefined
  for (const id of candidates) {
    const events = await readTraceEvents(cwd, id).catch((error: unknown) => {
      if (!missing(error)) throw error
      return []
    })
    const user = events.find((event) => event.kind === 'user_message')
    if (user?.kind !== 'user_message' || user.content !== prompt) continue
    if (root) throw new Error('multiple traces matched the Terminal-Bench instruction')
    root = { id, events }
  }
  if (!root) return undefined
  const manifest = await readTraceManifest(cwd, root.id).catch((error: unknown) => {
    if (!missing(error)) throw error
    return undefined
  })
  return { ...root, manifest }
}

function toSteps(events: TraceEvent[], instruction: string): AtifStep[] {
  const steps: AtifStep[] = []
  const calls = new Map<string, AtifStep>()
  let agent: AtifStep | undefined
  const agentStep = (): AtifStep => {
    if (agent) return agent
    agent = { step_id: steps.length + 1, source: 'agent', message: '' }
    steps.push(agent)
    return agent
  }
  for (const event of events) {
    if (event.kind === 'user_message') {
      agent = undefined
      steps.push({ step_id: steps.length + 1, source: 'user', message: event.content })
    } else if (event.kind === 'text') {
      agentStep().message += event.delta
    } else if (event.kind === 'tool_use') {
      const { id, name, input } = event.call
      const step = agentStep()
      calls.set(id, step)
      const args = input && typeof input === 'object' && !Array.isArray(input) ? input : { value: input }
      step.tool_calls ??= []
      step.tool_calls.push({ tool_call_id: id, function_name: name, arguments: args })
    } else if (event.kind === 'tool_result') {
      agent = undefined
      const { id, content, isError } = event.result
      const step = calls.get(id)
      if (step) {
        step.observation ??= { results: [] }
        step.observation.results.push({ source_call_id: id, content, extra: { is_error: isError } })
      }
    }
  }
  return steps.length ? steps : [{ step_id: 1, source: 'user', message: String(redactPersistedData(instruction)) }]
}

function tokenMetrics(usage?: UsageTotals): TokenMetrics {
  if (!usage) return {}
  return {
    total_prompt_tokens: usage.inputTokens + usage.cacheReadTokens + usage.cacheCreationTokens,
    total_completion_tokens: usage.outputTokens,
    total_cached_tokens: usage.cacheReadTokens,
  }
}

function classify(run: ProcessOutcome, reason?: DoneReason, verifier?: ProcessOutcome): Classification {
  if (run.timedOut) return 'timeout'
  if (run.spawnError || !reason || reason === 'error' || verifier?.spawnError) return 'tool_error'
  if (verifier?.timedOut) return 'timeout'
  if (verifier) return verifier.exitCode === 0 ? 'passed' : 'verification_failed'
  if (reason === 'loop_detected') return 'loop'
  if (reason === 'gate_failed') return 'verification_failed'
  return 'unverified'
}

/** Run one local trial, preserving its native trace in the workspace and exporting a Harbor ATIF trajectory. */
export async function runTerminalBenchSmoke(
  task: TerminalBenchTask,
  options: TerminalBenchSmokeOptions,
): Promise<TerminalBenchTrajectory> {
  const scratch = await mkdtemp(join(tmpdir(), 'orchentra-tbench-'))
  try {
    const invocation = buildTerminalBenchInvocation(task, options, join(scratch, 'agent'))
    const verifierTimeout = timeoutMs(task.verifierTimeoutSec ?? 60)
    await mkdir(invocation.env.HOME!, { recursive: true })
    if (options.credentialsFile) {
      const configDir = join(invocation.env.XDG_CONFIG_HOME!, 'orchentra')
      await mkdir(configDir, { recursive: true })
      await symlink(resolve(options.credentialsFile), join(configDir, 'credentials.json'))
    }
    const previous = new Set(await traceIds(invocation.cwd))
    const started = performance.now()
    const run = await runCommand(invocation.cmd, invocation.cwd, invocation.env, invocation.timeoutMs)
    const wallTime = Math.round(performance.now() - started)
    let traceError: string | undefined
    const trace = await findTrace(invocation.cwd, previous, task.instruction).catch(() => {
      traceError = 'unable to read a unique native trace'
      return undefined
    })
    const events = trace?.events ?? []
    const manifest = trace?.manifest
    let reason: DoneReason | undefined
    let usage: UsageTotals | undefined
    let model = options.model ?? 'unknown'
    let toolCalls = 0
    for (const event of events) {
      if (event.kind === 'run_identity') model = event.model
      else if (event.kind === 'tool_use') toolCalls++
      else if (event.kind === 'usage') usage = event.cumulative
      else if (event.kind === 'done') {
        reason = event.reason
        usage = event.usage
      }
    }
    reason = manifest?.doneReason ?? reason
    let verifier: ProcessOutcome | undefined
    if (options.verifier?.length && reason) {
      const verifierHome = join(scratch, 'verifier')
      await mkdir(verifierHome)
      verifier = await runCommand(options.verifier, invocation.cwd, isolatedEnv(verifierHome), verifierTimeout)
    }
    const classification = classify(run, reason, verifier)
    const steps = toSteps(events, task.instruction)
    const attemptId = randomUUID()
    const result: TerminalBenchTrajectory = {
      schema_version: 'ATIF-v1.5',
      session_id: manifest?.sessionId ?? trace?.id ?? attemptId,
      agent: {
        name: 'orchentra',
        version: manifest?.harnessVersion ?? 'unknown',
        model_name: manifest?.model ?? model,
      },
      steps,
      final_metrics: { ...tokenMetrics(manifest?.usage ?? usage), total_steps: steps.length },
      extra: {
        task_id: task.id,
        classification,
        passed: classification === 'passed',
        exit_code: run.exitCode,
        wall_time_ms: wallTime,
        tool_calls: manifest?.eventCounts?.tool_use ?? toolCalls,
        trace_id: trace?.id ?? null,
        done_reason: reason ?? null,
        verifier_exit_code: verifier?.exitCode ?? null,
        error: run.spawnError ?? verifier?.spawnError ?? traceError ?? null,
      },
    }
    await mkdir(options.outputDir, { recursive: true })
    const temporary = join(options.outputDir, `.trajectory-${attemptId}.tmp`)
    try {
      await writeFile(temporary, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
      await rename(temporary, join(options.outputDir, 'trajectory.json'))
    } finally {
      await rm(temporary, { force: true })
    }
    return result
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
