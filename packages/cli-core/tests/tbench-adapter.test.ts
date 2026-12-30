import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildTerminalBenchInvocation,
  loadTerminalBenchTask,
  runTerminalBenchSmoke,
  type TerminalBenchTrajectory,
} from '../src/evals'

let root: string
let workdir: string
let outputDir: string
let command: string[]

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'orchentra-tbench-test-'))
  workdir = join(root, 'workspace')
  outputDir = join(root, 'agent')
  await mkdir(workdir)
  const agent = join(root, 'agent.ts')
  await writeFile(
    agent,
    `
    import { randomUUID } from 'node:crypto'
    import { mkdir, writeFile } from 'node:fs/promises'
    const args = process.argv.slice(2)
    const prompt = args[args.indexOf('-p') + 1]
    const mode = process.env.SMOKE_MODE
    if (mode === 'startup-error') process.exit(1)
    if (process.env.ORCHENTRA_MODEL || process.env.DOTENV_ONLY || !process.env.HOME?.includes('orchentra-tbench-') ||
        args[args.indexOf('--permission-mode') + 1] !== 'full-access' ||
        args[args.indexOf('--model') + 1] !== 'fixture-model') process.exit(2)
    const usage = { inputTokens: 10, outputTokens: 3, cacheReadTokens: 4, cacheCreationTokens: 2 }
    const reason = mode ?? 'stop'
    const traceId = randomUUID()
    const dir = '.orchentra/traces/' + traceId
    await mkdir(dir, { recursive: true })
    const events = [
      { kind: 'run_identity', traceId, model: 'fixture-model' },
      { kind: 'user_message', content: prompt },
      { kind: 'tool_use', call: { id: 'call-1', name: 'write_file', input: { path: 'answer.txt' } } },
      { kind: 'tool_result', result: { id: 'call-1', content: 'Wrote the answer', isError: false } },
      { kind: 'text', delta: 'Done.' },
      { kind: 'usage', cumulative: usage },
    ]
    await writeFile(dir + '/events.jsonl', events.map(event => JSON.stringify(event)).join('\\n') + '\\n')
    if (mode === 'unfinished') process.exit(1)
    if (mode === 'timeout') {
      const child = Bun.spawn(['sh', '-c', 'sleep 1; touch late.txt'], { stdio: ['ignore', 'ignore', 'ignore'] })
      await writeFile('child-started.txt', String(child.pid))
      await Bun.sleep(10_000)
    }
    await writeFile(dir + '/manifest.json', JSON.stringify({
      traceId, sessionId: 'fixture-session', model: 'fixture-model', harnessVersion: '0.9.0',
      doneReason: reason, usage, eventCounts: { tool_use: 1 }, loopDetections: Number(reason === 'loop_detected'),
    }))
    await writeFile('answer.txt', '42\\n')
    process.exit(reason === 'stop' ? 0 : 1)
  `,
  )
  command = [process.execPath, '--no-env-file', agent]
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

test('loads Terminal-Bench YAML, Markdown with Harbor timeouts, and a JSON fixture', async () => {
  await writeFile(join(root, 'task.yaml'), 'instruction: |-\n  First line\n  Second line\nmax_agent_timeout_sec: 2.5\n')
  expect(await loadTerminalBenchTask(root)).toMatchObject({ instruction: 'First line\nSecond line', timeoutSec: 2.5 })

  await writeFile(join(root, 'instruction.md'), 'Markdown takes precedence\n')
  await writeFile(join(root, 'task.toml'), '[agent]\ntimeout_sec = 12.5\n[verifier]\ntimeout_sec = 8\n')
  expect(await loadTerminalBenchTask(root)).toMatchObject({
    instruction: 'Markdown takes precedence',
    timeoutSec: 12.5,
    verifierTimeoutSec: 8,
  })

  const fixture = join(root, 'local.json')
  await writeFile(fixture, JSON.stringify({ id: 'smoke', instruction: '-p is literal\n$(exit 1)', timeoutSec: 1 }))
  expect(await loadTerminalBenchTask(fixture)).toMatchObject({
    id: 'smoke',
    instruction: '-p is literal\n$(exit 1)',
    timeoutSec: 1,
  })
  await writeFile(fixture, JSON.stringify({ instruction: 'Valid', timeoutSec: 0 }))
  await expect(loadTerminalBenchTask(fixture)).rejects.toThrow('timeout')
})

const task = { id: 'smoke', instruction: '-p is literal\n$(exit 1)', timeoutSec: 3, verifierTimeoutSec: 1 }
const checkAnswer = ['sh', '-c', 'test "$(cat answer.txt)" = 42']

test.each([
  [undefined, 'full-access'],
  ['full-access', 'full-access'],
  ['danger-full-access', 'danger-full-access'],
  ['workspace-write', 'workspace-write'],
  ['read-only', 'read-only'],
] as const)('permission mode %s is passed to the CLI as %s', (permissionMode, expected) => {
  const { cmd } = buildTerminalBenchInvocation(task, { command, workdir, outputDir, permissionMode }, root)
  expect(cmd.slice(command.length)).toEqual(['--permission-mode', expected, '-p', task.instruction])
})

function runSmoke(mode?: string, verifier?: string[], timeoutSec = task.timeoutSec): Promise<TerminalBenchTrajectory> {
  return runTerminalBenchSmoke(
    { ...task, timeoutSec },
    {
      command,
      workdir,
      outputDir,
      model: 'fixture-model',
      env: mode ? { SMOKE_MODE: mode } : {},
      verifier,
    },
  )
}

test('runs the isolated child, checks the workspace, and writes inspectable ATIF', async () => {
  const previousValue = process.env.ORCHENTRA_MODEL
  process.env.ORCHENTRA_MODEL = 'must not reach the child'
  try {
    await writeFile(join(workdir, '.env'), 'DOTENV_ONLY=must-not-load\n')
    const result = await runSmoke(undefined, checkAnswer)
    expect(result.extra).toMatchObject({
      task_id: 'smoke',
      classification: 'passed',
      passed: true,
      exit_code: 0,
      tool_calls: 1,
    })
    expect(result.extra.wall_time_ms).toBeGreaterThan(0)
    expect(result.final_metrics).toMatchObject({
      total_prompt_tokens: 16,
      total_completion_tokens: 3,
      total_cached_tokens: 4,
      total_steps: 3,
    })
    expect(result.steps[0]).toMatchObject({ source: 'user', message: task.instruction })
    expect(result.steps[1]).toMatchObject({
      step_id: 2,
      source: 'agent',
      message: '',
      tool_calls: [{ tool_call_id: 'call-1', function_name: 'write_file', arguments: { path: 'answer.txt' } }],
      observation: { results: [{ source_call_id: 'call-1', content: 'Wrote the answer' }] },
    })
    expect(result.steps[2]).toMatchObject({ step_id: 3, source: 'agent', message: 'Done.' })
    const saved = JSON.parse(await readFile(join(outputDir, 'trajectory.json'), 'utf8'))
    expect(saved).toEqual(result)
    expect(saved.schema_version).toBe('ATIF-v1.5')
  } finally {
    if (previousValue === undefined) delete process.env.ORCHENTRA_MODEL
    else process.env.ORCHENTRA_MODEL = previousValue
  }
})

const cases: [string | undefined, string[] | undefined, string, number | null][] = [
  ['startup-error', ['true'], 'tool_error', null],
  ['unfinished', ['true'], 'tool_error', null],
  ['error', checkAnswer, 'tool_error', 0],
  ['loop_detected', undefined, 'loop', null],
  ['loop_detected', checkAnswer, 'passed', 0],
  ['gate_failed', undefined, 'verification_failed', null],
  ['gate_failed', checkAnswer, 'passed', 0],
  ['quarantined', checkAnswer, 'passed', 0],
  ['max_steps', checkAnswer, 'passed', 0],
  ['budget_exhausted', checkAnswer, 'passed', 0],
  ['quarantined', ['false'], 'verification_failed', 1],
  ['max_steps', undefined, 'unverified', null],
  [undefined, undefined, 'unverified', null],
  [undefined, ['false'], 'verification_failed', 1],
]

test.each(cases)('classifies agent mode %s with verifier %j as %s', async (mode, verifier, expected, verifierExit) => {
  const result = await runSmoke(mode, verifier)
  expect(result.extra).toMatchObject({
    classification: expected,
    passed: expected === 'passed',
    verifier_exit_code: verifierExit,
  })
})

test('kills the process group on timeout and keeps partial telemetry', async () => {
  const result = await runSmoke('timeout', undefined, 0.7)
  expect(result.extra).toMatchObject({ classification: 'timeout', passed: false, exit_code: 124, tool_calls: 1 })
  expect(result.final_metrics.total_completion_tokens).toBe(3)
  expect(await Bun.file(join(workdir, 'child-started.txt')).exists()).toBe(true)
  await Bun.sleep(500)
  expect(await Bun.file(join(workdir, 'late.txt')).exists()).toBe(false)
})

test('uses only the new attempt when re-running a task in the same workspace', async () => {
  const first = await runSmoke()
  const next = await runSmoke('loop_detected')
  expect(first.extra.trace_id).not.toBe(next.extra.trace_id)
  expect(next.extra.classification).toBe('loop')
})

test('the real CLI smoke entry point exits headlessly with an isolated credential environment', async () => {
  const fixture = join(root, 'smoke.json')
  await writeFile(fixture, JSON.stringify(task))
  const script = join(import.meta.dir, '../../../scripts/tbench-smoke.ts')
  const child = Bun.spawn(
    [process.execPath, '--no-env-file', script, fixture, workdir, outputDir, '--permission-mode', 'full-access'],
    { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, stdin: 'ignore' },
  )
  expect(await child.exited).toBe(1)
  const saved = JSON.parse(await readFile(join(outputDir, 'trajectory.json'), 'utf8'))
  expect(saved.extra).toMatchObject({ classification: 'tool_error', trace_id: null, exit_code: 1 })
})

test('links the local login into the isolated config so a refreshed token is kept', async () => {
  const credentialsFile = join(root, 'credentials.json')
  await writeFile(credentialsFile, 'old token')
  const agent = join(root, 'login-agent.ts')
  await writeFile(
    agent,
    `
    import { readdir, readFile, writeFile } from 'node:fs/promises'
    const dir = process.env.XDG_CONFIG_HOME + '/orchentra'
    await writeFile('seen.json', JSON.stringify([await readdir(dir), await readFile(dir + '/credentials.json', 'utf8')]))
    await writeFile(dir + '/credentials.json', 'new token')
  `,
  )
  await runTerminalBenchSmoke(task, { command: [process.execPath, agent], workdir, outputDir, credentialsFile })
  expect(JSON.parse(await readFile(join(workdir, 'seen.json'), 'utf8'))).toEqual([['credentials.json'], 'old token'])
  expect(await readFile(credentialsFile, 'utf8')).toBe('new token')
})

test('the smoke entry point forwards the execution profile and the local login', async () => {
  const fixture = join(root, 'smoke.json')
  await writeFile(fixture, JSON.stringify(task))
  const configDir = join(root, 'config', 'orchentra')
  await mkdir(configDir, { recursive: true })
  const script = join(import.meta.dir, '../../../scripts/tbench-smoke.ts')
  const smoke = async (...flags: string[]): Promise<{ code: number; stderr: string }> => {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', script, fixture, workdir, outputDir, 'ollama/no-such-model', ...flags],
      {
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          XDG_CONFIG_HOME: join(root, 'config'),
          OPENAI_API_KEY: 'must not reach the child',
        },
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'pipe',
      },
    )
    const stderr = await new Response(child.stderr).text()
    return { code: await child.exited, stderr }
  }

  expect(await smoke('--execution-profile', 'huge')).toMatchObject({
    code: 2,
    stderr: expect.stringContaining('Invalid execution profile huge'),
  })
  expect(await smoke('--use-local-login')).toMatchObject({ code: 1, stderr: expect.stringContaining('No saved login') })

  // The CLI runs in the workspace, so this preload answers its model request without a server.
  await writeFile(join(workdir, 'bunfig.toml'), 'preload = ["./provider.ts"]\n')
  await writeFile(
    join(workdir, 'provider.ts'),
    `
    const realFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      if (!String(url).endsWith('/chat/completions')) return realFetch(url, init)
      await Bun.write('request.json', JSON.stringify({ url: String(url), key: process.env.OPENAI_API_KEY ?? null }))
      const done = { choices: [{ delta: { content: 'Done.' }, finish_reason: 'stop' }] }
      return new Response('data: ' + JSON.stringify(done) + '\\n\\ndata: [DONE]\\n\\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    }
  `,
  )
  // The stub key only has to pass the CLI's sign-in check; the local model needs no login.
  await writeFile(
    join(configDir, 'credentials.json'),
    JSON.stringify({ version: 1, providers: { xai: { apiKey: 'stub' } } }),
  )
  await smoke('--execution-profile', 'minimal', '--use-local-login')
  const { extra } = JSON.parse(await readFile(join(outputDir, 'trajectory.json'), 'utf8'))
  expect(extra).toMatchObject({ done_reason: 'stop', exit_code: 0 })
  expect(await Bun.file(join(workdir, 'request.json')).json()).toMatchObject({ key: null })
  const manifest = await readFile(join(workdir, '.orchentra/traces', extra.trace_id, 'manifest.json'), 'utf8')
  expect(JSON.parse(manifest).executionProfile).toBe('minimal')
}, 30_000)

test.each([
  { mode: 'default permissions', permissionMode: undefined, shellWrites: true },
  { mode: 'full-access', permissionMode: 'full-access' as const, shellWrites: true },
  { mode: 'workspace-write', permissionMode: 'workspace-write' as const, shellWrites: false },
])(
  'runs the real headless CLI with $mode for a shell write',
  async ({ permissionMode, shellWrites }) => {
    const cli = join(import.meta.dir, '../../../apps/cli/src/main.ts')
    const preload = join(root, 'provider.ts')
    const providerUrl = 'http://127.0.0.1:1/v1'
    const shellCommand = 'echo 42 > answer.txt; echo "$HOME" > home.txt'
    // Stub the provider's HTTP response inside the child so the CLI and shell run without a network listener.
    await writeFile(
      preload,
      `
    globalThis.fetch = async (url, init) => {
      if (String(url) !== ${JSON.stringify(`${providerUrl}/chat/completions`)}) {
        throw new Error('Unexpected provider request: ' + url)
      }
      const { messages, model } = JSON.parse(init.body)
      const delta = messages.some(message => message.role === 'tool')
        ? { content: 'Done.' }
        : { tool_calls: [{ index: 0, id: 'shell-write', type: 'function', function: {
          name: 'bash', arguments: JSON.stringify({ command: ${JSON.stringify(shellCommand)} }),
        } }] }
      return new Response('data: ' + JSON.stringify({ model, choices: [{ delta }] }) + '\\n\\ndata: [DONE]\\n\\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    }
    `,
    )
    const result = await runTerminalBenchSmoke(
      { ...task, instruction: 'Write 42 to answer.txt using bash.', timeoutSec: 10 },
      {
        command: [process.execPath, '--no-env-file', '--preload', preload, cli],
        workdir,
        outputDir,
        model: 'gpt-4o-mini',
        permissionMode,
        env: { OPENAI_API_KEY: 'stub-key', OPENAI_BASE_URL: providerUrl },
        verifier: checkAnswer,
      },
    )
    expect(result.extra).toMatchObject({
      classification: shellWrites ? 'passed' : 'verification_failed',
      passed: shellWrites,
      verifier_exit_code: shellWrites ? 0 : 1,
    })
    expect(result.steps).toContainEqual(
      expect.objectContaining({
        tool_calls: [{ tool_call_id: 'shell-write', function_name: 'bash', arguments: { command: shellCommand } }],
        observation: {
          results: [expect.objectContaining({ source_call_id: 'shell-write', extra: { is_error: !shellWrites } })],
        },
      }),
    )
    const answer = Bun.file(join(workdir, 'answer.txt'))
    expect(await answer.exists()).toBe(shellWrites)
    if (shellWrites) {
      expect(await answer.text()).toBe('42\n')
      // A sandboxed command would report its sandbox status and be given a home inside the workspace.
      expect(JSON.stringify(result.steps)).not.toContain('[sandbox')
      expect(await Bun.file(join(workdir, 'home.txt')).text()).not.toContain('.sandbox-home')
    }
  },
  15_000,
)
