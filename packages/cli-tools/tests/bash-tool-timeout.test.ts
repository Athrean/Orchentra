import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolContext, ToolResult } from '@orchentra/cli-core'
import { bashTool } from '../src/tools/bash-tool'

const cwd = mkdtempSync(join(tmpdir(), 'bash-timeout-'))
const ctx: ToolContext = { sessionId: 's', cwd, permissionMode: 'danger-full-access' }

async function run(command: string, timeout = 1): Promise<{ result: ToolResult; elapsedMs: number }> {
  const start = performance.now()
  const result = await bashTool.execute({ command, timeout }, ctx)
  return { result, elapsedMs: performance.now() - start }
}

describe('bash timeout', () => {
  test.concurrent(
    'kills grandchildren and returns promptly with the output so far',
    async () => {
      const { result, elapsedMs } = await run('echo started; (sleep 3; touch survived) ; echo unreachable')
      expect(elapsedMs).toBeLessThan(2500)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('started')
      expect(result.content).toContain('timed out after 1s')
      expect(result.content).not.toContain('unreachable')

      await Bun.sleep(3000)
      expect(existsSync(join(cwd, 'survived'))).toBe(false)
    },
    10_000,
  )

  test.concurrent(
    'still applies when the shell exited but a background child holds the pipes',
    async () => {
      const { result, elapsedMs } = await run('sleep 6 & echo launched')
      expect(elapsedMs).toBeLessThan(2500)
      expect(result.content).toContain('launched')
      // The shell itself exited 0; a killed run must not be recorded as a pass.
      expect(result.isError).toBe(true)
      expect(result.data).toMatchObject({ exitCode: 124 })
    },
    10_000,
  )

  test.concurrent(
    'escalates to SIGKILL when the group ignores SIGTERM',
    async () => {
      const { result, elapsedMs } = await run("trap '' TERM; sleep 8; sleep 8")
      expect(elapsedMs).toBeLessThan(5000)
      expect(result.isError).toBe(true)
    },
    20_000,
  )

  test.concurrent(
    'returns even when a child left the process group and kept the pipes open',
    async () => {
      const script = "require('child_process').spawn('sleep', ['8'], { detached: true, stdio: 'inherit' }).unref()"
      const { result, elapsedMs } = await run(`echo before; '${process.execPath}' -e "${script}"`)
      expect(elapsedMs).toBeLessThan(6500)
      expect(result.content).toContain('before')
    },
    20_000,
  )

  test.concurrent('leaves commands that finish in time alone', async () => {
    const { result } = await run('printf out; printf err >&2; exit 3', 10)
    expect(result.content).toBe('exit code 3\nout\nerr')
  })
})

test.concurrent(
  'a signal that ends the CLI also ends the running command',
  async () => {
    const marker = join(cwd, 'outlived-parent')
    const tool = join(import.meta.dir, '../src/tools/bash-tool.ts')
    const script = `
    const { bashTool } = await import(${JSON.stringify(tool)})
    void bashTool.execute({ command: 'echo $$ > pid; sleep 3; touch ${marker}' }, ${JSON.stringify(ctx)})
  `
    const parent = Bun.spawn([process.execPath, '-e', script], { stdout: 'ignore', stderr: 'ignore' })
    while (!existsSync(join(cwd, 'pid'))) await Bun.sleep(20)
    parent.kill('SIGINT')
    await parent.exited
    expect(parent.signalCode).toBe('SIGINT')

    await Bun.sleep(3500)
    expect(existsSync(marker)).toBe(false)
  },
  15_000,
)
