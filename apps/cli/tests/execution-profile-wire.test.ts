import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ENTRY = resolve(import.meta.dir, '../src/main.ts')
const MINIMAL = ['bash', 'edit_file', 'glob_search', 'grep_search', 'pty', 'read_file', 'write_file']

/** Run the real entry point against a fake provider; returns the tool names of every request it received. */
async function toolsSent(dir: string, args: string[], env: Record<string, string> = {}): Promise<string[][]> {
  const sent: string[][] = []
  const chunk = (delta: object, finish: string | null): string =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { tools: { function: { name: string } }[] }
      sent.push(body.tools.map((t) => t.function.name))
      return new Response(chunk({ content: 'ok' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  try {
    const baseUrl = `http://127.0.0.1:${server.port}/v1`
    const proc = Bun.spawn([process.execPath, ENTRY, ...args, '--model', 'ollama/llama3'], {
      cwd: dir,
      // The fake key only satisfies the first-run sign-in gate.
      env: { PATH: process.env.PATH, HOME: dir, OLLAMA_BASE_URL: baseUrl, OPENAI_API_KEY: 'fake', ...env },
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

test('the completion gate follows the resolved profile, not only the flag', async () => {
  await withTempDir(async (dir) => {
    const args = ['-p', 'say ok']
    expect(await toolsSent(dir, args, { ORCHENTRA_EXECUTION_PROFILE: 'minimal' })).toHaveLength(1)
    expect((await toolsSent(dir, args)).length).toBeGreaterThan(1)
  })
}, 30_000)

test('eval forwards the execution profile in every mode', async () => {
  await withTempDir(async (dir) => {
    const evalDir = join(dir, 'corpus', 'one')
    mkdirSync(join(evalDir, 'fixture'), { recursive: true })
    mkdirSync(join(dir, 'corpus', 'lib'))
    writeFileSync(join(evalDir, 'task.md'), 'say ok\n')
    writeFileSync(join(evalDir, 'grade.sh'), 'exit 0\n')
    const meta = { id: 'one', category: 'coding', type: 'fixture', grader: 'test', k: 1, timeoutSec: 10 }
    writeFileSync(join(evalDir, 'meta.json'), JSON.stringify(meta))
    const evalArgs = ['eval', '--corpus', join(dir, 'corpus')]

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
