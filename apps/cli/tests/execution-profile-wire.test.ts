import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ENTRY = resolve(import.meta.dir, '../src/main.ts')
const MINIMAL = ['bash', 'edit_file', 'glob_search', 'grep_search', 'pty', 'read_file', 'write_file']

interface WireRequest {
  model: string
  messages: { role: string; content: string }[]
  tools: { function: { name: string } }[]
}

async function toolsSent(dir: string, args: string[], env: Record<string, string> = {}): Promise<string[][]> {
  return (await requestsSent(dir, args, env)).map((body) => body.tools.map((t) => t.function.name))
}

/** Run the real entry point against a fake provider; returns every request body it received. */
async function requestsSent(
  dir: string,
  args: string[],
  env: Record<string, string> = {},
  entry = ENTRY,
): Promise<WireRequest[]> {
  const sent: WireRequest[] = []
  const chunk = (delta: object, finish: string | null): string =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const server = Bun.serve({
    // Without a hostname the port can be one that another program already holds on loopback.
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      sent.push((await req.json()) as WireRequest)
      return new Response(chunk({ content: 'ok' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  try {
    const baseUrl = `http://127.0.0.1:${server.port}/v1`
    const proc = Bun.spawn([process.execPath, entry, ...args], {
      cwd: dir,
      // The fake key only satisfies the first-run sign-in gate.
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        OLLAMA_BASE_URL: baseUrl,
        OPENROUTER_BASE_URL: baseUrl,
        ZEN_BASE_URL: baseUrl,
        OPENAI_API_KEY: 'fake',
        ORCHENTRA_MODEL: 'ollama/llama3',
        ...env,
      },
      stdout: 'ignore',
      stderr: 'ignore',
    })
    await proc.exited
    return sent
  } finally {
    server.stop(true)
  }
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'orchentra-profile-wire-'))
  try {
    await run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// Spawns the real entry point, so the flag is proven to reach the request body.
test('--execution-profile minimal reaches the provider request in one-shot mode', async () => {
  await withTempDir(async (dir) => {
    const sent = await toolsSent(dir, ['-p', 'say ok', '--execution-profile', 'minimal'])
    // One request: a completion gate would have sent the unverified answer back.
    expect(sent).toEqual([MINIMAL])
  })
}, 30_000)

test('one-shot mode works on a machine without git', async () => {
  await withTempDir(async (dir) => {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    symlinkSync(process.execPath, join(bin, 'bun'))
    expect(Bun.which('git', { PATH: bin })).toBeNull()
    for (const profile of ['minimal', 'direct']) {
      const sent = await requestsSent(dir, ['-p', 'say ok', '--execution-profile', profile], { PATH: bin })
      expect(sent.length).toBeGreaterThan(0)
    }
  })
}, 30_000)

for (const [key, model, wireModel] of [
  ['OPENROUTER_API_KEY', 'z-ai/glm-5.2', 'z-ai/glm-5.2'],
  ['ZEN_API_KEY', 'zen/glm-5.2', 'glm-5.2'],
] as const) {
  test(`one-shot mode accepts ${key} as the only credential`, async () => {
    await withTempDir(async (dir) => {
      const sent = await requestsSent(dir, ['-p', 'say ok', '--execution-profile', 'minimal'], {
        OPENAI_API_KEY: '',
        [key]: 'fake',
        ORCHENTRA_MODEL: model,
        // Keeps the run away from the developer's own keychain.
        XDG_CONFIG_HOME: join(dir, '.config'),
      })
      expect(sent.map((body) => body.model)).toEqual([wireModel])
    })
  }, 30_000)
}

test('minimal sends a compact prefix that is byte-identical across processes', async () => {
  await withTempDir(async (dir) => {
    const prefix = async (profile: string, env?: Record<string, string>): Promise<string> => {
      const [first] = await requestsSent(dir, ['-p', 'say ok', '--execution-profile', profile], env)
      const system = first!.messages.filter((m) => m.role === 'system').map((m) => m.content)
      return system.join('\n') + JSON.stringify(first!.tools)
    }
    const minimal = await prefix('minimal')
    expect(minimal.length).toBeLessThan(3_500)
    expect(minimal).not.toMatch(/ORCHENTRA SPINE|budget controls|sub-?agent|MCP|github_/i)
    expect(await prefix('minimal')).toBe(minimal)
    expect(await prefix('direct')).toContain('ORCHENTRA SPINE')
  })
}, 30_000)

test('the completion gate follows the resolved profile, not only the flag', async () => {
  await withTempDir(async (dir) => {
    const args = ['-p', 'say ok']
    expect(await toolsSent(dir, args, { ORCHENTRA_EXECUTION_PROFILE: 'minimal' })).toHaveLength(1)
    expect((await toolsSent(dir, args)).length).toBeGreaterThan(1)
  })
}, 30_000)

/** Create a one-entry corpus under `dir` and return the arguments that evaluate it. */
function writeCorpus(dir: string): string[] {
  const evalDir = join(dir, 'corpus', 'one')
  mkdirSync(join(evalDir, 'fixture'), { recursive: true })
  mkdirSync(join(dir, 'corpus', 'lib'))
  writeFileSync(join(evalDir, 'task.md'), 'say ok\n')
  writeFileSync(join(evalDir, 'grade.sh'), 'exit 0\n')
  const meta = { id: 'one', category: 'coding', type: 'fixture', grader: 'test', k: 1, timeoutSec: 10 }
  writeFileSync(join(evalDir, 'meta.json'), JSON.stringify(meta))
  return ['eval', '--corpus', join(dir, 'corpus')]
}

test('eval forwards the execution profile in every mode', async () => {
  await withTempDir(async (dir) => {
    const evalArgs = writeCorpus(dir)

    for (const mode of [[], ['--against', ENTRY], ['--ab-profiles']]) {
      const sent = await toolsSent(dir, [...evalArgs, ...mode, '--execution-profile', 'minimal'])
      expect(sent.length).toBeGreaterThan(0)
      for (const names of sent) expect(names).toEqual(MINIMAL)
    }

    const out = join(dir, 'ab.json')
    await toolsSent(dir, [...evalArgs, '--ab-execution-profiles', '--out', out])
    expect(JSON.parse(readFileSync(out, 'utf8'))).toHaveProperty('measurements.rlm')
  })
}, 60_000)

function writeSettings(dir: string, settings: object): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings))
}

test('model order: flag, then ORCHENTRA_MODEL, then project settings, then user settings', async () => {
  await withTempDir(async (dir) => {
    const modelSent = async (envModel: string, ...flags: string[]): Promise<string> => {
      const args = ['-p', 'say ok', '--execution-profile', 'minimal', ...flags]
      return (await requestsSent(dir, args, { ORCHENTRA_MODEL: envModel }))[0]!.model
    }
    writeSettings(join(dir, '.config', 'orchentra'), { model: 'ollama/user' })
    expect(await modelSent('')).toBe('user')
    writeSettings(join(dir, '.orchentra'), { model: 'ollama/project' })
    expect(await modelSent('')).toBe('project')
    expect(await modelSent('ollama/env')).toBe('env')
    for (const flags of [['--model', 'ollama/flag'], ['-m', 'ollama/flag'], ['--model=ollama/flag']]) {
      expect(await modelSent('ollama/env', ...flags)).toBe('flag')
    }
  })
}, 60_000)

test('eval runs and reports the same model: flag, then ORCHENTRA_MODEL, then settings', async () => {
  await withTempDir(async (dir) => {
    const out = join(dir, 'board.json')
    const evalArgs = [...writeCorpus(dir), '--execution-profile', 'minimal', '--out', out]
    writeSettings(join(dir, '.config', 'orchentra'), { model: 'ollama/user' })
    writeSettings(join(dir, '.orchentra'), { model: 'ollama/project' })

    for (const [flags, envModel, model] of [
      [['--model', 'ollama/flag'], 'ollama/env', 'flag'],
      [[], 'ollama/env', 'env'],
      [[], '', 'project'],
    ] as const) {
      const sent = await requestsSent(dir, [...evalArgs, ...flags], { ORCHENTRA_MODEL: envModel })
      expect(sent.map((body) => body.model)).toEqual([model])
      expect(JSON.parse(readFileSync(out, 'utf8')).model).toBe(`ollama/${model}`)
    }
  })
}, 60_000)

test('--execution-profile beats project settings', async () => {
  await withTempDir(async (dir) => {
    writeSettings(join(dir, '.orchentra'), { executionProfile: 'rlm' })
    expect(await toolsSent(dir, ['-p', 'say ok', '--execution-profile', 'minimal'])).toEqual([MINIMAL])
    expect((await toolsSent(dir, ['-p', 'say ok']))[0]).toContain('rlm_execute')
  })
}, 30_000)

test('headless runs never load React or Ink', async () => {
  await withTempDir(async (dir) => {
    const log = join(dir, 'loaded.jsonl')
    const probe = join(dir, 'probe.ts')
    // Every process, including the ones eval starts, appends its own record on exit.
    writeFileSync(
      probe,
      `import { appendFileSync } from 'node:fs'
       process.on('exit', () => {
         const ui = Object.keys(require.cache).filter((path) => /node_modules\\/(react|ink)\\//.test(path))
         appendFileSync(${JSON.stringify(log)}, JSON.stringify(ui.length > 0) + '\\n')
       })`,
    )
    const uiLoaded = async (entry: string, args: string[]): Promise<boolean[]> => {
      writeFileSync(log, '')
      await requestsSent(dir, args, { BUN_OPTIONS: `--preload=${probe}` }, entry)
      return readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as boolean)
    }
    const minimal = ['--execution-profile', 'minimal']
    expect(await uiLoaded(ENTRY, ['--version'])).toEqual([false])
    expect(await uiLoaded(ENTRY, ['-p', 'say ok', ...minimal])).toEqual([false])
    expect(await uiLoaded(ENTRY, [...writeCorpus(dir), ...minimal])).toEqual([false, false])
    // Control: the probe does notice the UI when it is loaded.
    expect(await uiLoaded(resolve(import.meta.dir, '../src/tui/index.ts'), [])).toEqual([true])
  })
}, 60_000)

// A real pseudo-terminal: stdin is a TTY, yet -p must not start the first-run flow.
test('unauthenticated -p with terminal stdin fails without loading React or Ink', async () => {
  await withTempDir(async (dir) => {
    const log = join(dir, 'loaded.json')
    const probe = join(dir, 'probe.ts')
    writeFileSync(
      probe,
      `import { writeFileSync } from 'node:fs'
       // A terminal run reads the OS keychain, so hide the developer's own sign-ins.
       Bun.plugin({
         name: 'empty-keychain',
         setup: (build) => {
           build.module('keytar', () => ({ loader: 'object', exports: { getPassword: async () => null } }))
         },
       })
       process.on('exit', () => {
         const ui = Object.keys(require.cache).filter((path) => /node_modules\\/(react|ink)\\//.test(path))
         writeFileSync(${JSON.stringify(log)}, JSON.stringify({ tty: process.stdin.isTTY === true, ui: ui.length > 0 }))
       })`,
    )
    let output = ''
    const proc = Bun.spawn([process.execPath, '--preload', probe, ENTRY, '-p', 'say ok'], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: join(dir, '.config') },
      terminal: {
        data(terminal, data) {
          output += new TextDecoder().decode(data)
          // Dismiss the first-run picker, so a regression fails below instead of hanging.
          if (output.includes('Set up providers')) terminal.write('q')
        },
      },
    })
    const code = await proc.exited
    proc.terminal?.close()
    expect(JSON.parse(readFileSync(log, 'utf8'))).toEqual({ tty: true, ui: false })
    expect(code).toBe(1)
    expect(output).toContain('needs at least one LLM provider')
  })
}, 30_000)
