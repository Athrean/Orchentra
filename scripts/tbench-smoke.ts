import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { loadTerminalBenchTask, runTerminalBenchSmoke } from '../packages/cli-core/src/evals/tbench-adapter'
import { EXECUTION_PROFILES, isExecutionProfile } from '../packages/cli-core/src/runtime/execution-profile'
import { credentialsPath } from '../packages/cli-api/src/credential-store'
import { LLM_PROVIDER_ENV_VARS } from '../apps/cli/src/auth/credential-check'

async function main(args: string[]): Promise<number> {
  const separator = args.indexOf('--')
  const inputs = separator === -1 ? args : args.slice(0, separator)
  const verifier = separator === -1 ? undefined : args.slice(separator + 1)
  const { positionals, values } = parseArgs({
    args: inputs,
    options: {
      'permission-mode': { type: 'string' },
      'execution-profile': { type: 'string' },
      'use-local-login': { type: 'boolean' },
    },
    allowPositionals: true,
  })
  const [taskPath, workdir, outputDir, model] = positionals
  const permissionMode = values['permission-mode']
  const executionProfile = values['execution-profile']
  if (!taskPath || !workdir || !outputDir || positionals.length > 4 || verifier?.length === 0) {
    process.stderr.write(
      'Usage: bun --no-env-file scripts/tbench-smoke.ts TASK WORKSPACE OUTPUT [MODEL] [--permission-mode MODE] [--execution-profile PROFILE] [--use-local-login] [-- VERIFIER [ARG ...]]\n' +
        'Permission modes are read-only, workspace-write, and full-access (default). full-access runs any command without a sandbox, so use it in a container.\n' +
        `Execution profiles are ${EXECUTION_PROFILES.join(', ')}.\n` +
        '--use-local-login uses the logins saved by `orchentra login` instead of API keys from the environment. The agent can read them, so use it only with tasks you trust.\n',
    )
    return 2
  }
  if (
    permissionMode !== undefined &&
    permissionMode !== 'read-only' &&
    permissionMode !== 'workspace-write' &&
    permissionMode !== 'full-access' &&
    permissionMode !== 'danger-full-access'
  ) {
    process.stderr.write(`Invalid permission mode ${permissionMode}\n`)
    return 2
  }
  if (executionProfile !== undefined && !isExecutionProfile(executionProfile)) {
    process.stderr.write(`Invalid execution profile ${executionProfile}\n`)
    return 2
  }
  const credentialsFile = values['use-local-login'] ? credentialsPath() : undefined
  if (credentialsFile && !existsSync(credentialsFile)) {
    process.stderr.write(`No saved login at ${credentialsFile}. Run \`orchentra login\` first.\n`)
    return 1
  }
  const env: Record<string, string> = {}
  // An API key would win over a saved subscription login and be billed instead.
  for (const name of credentialsFile ? [] : Object.values(LLM_PROVIDER_ENV_VARS).flat()) {
    const value = process.env[name]
    if (value) env[name] = value
  }
  const task = await loadTerminalBenchTask(taskPath)
  const command = [process.execPath, '--no-env-file', resolve(import.meta.dir, '../apps/cli/src/main.ts')]
  const result = await runTerminalBenchSmoke(task, {
    command,
    workdir,
    outputDir,
    model,
    permissionMode,
    executionProfile,
    credentialsFile,
    env,
    verifier,
  })
  process.stdout.write(`${JSON.stringify(result.extra)}\n`)
  return result.extra.passed ? 0 : 1
}

try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
