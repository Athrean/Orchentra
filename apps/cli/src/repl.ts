import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import type { EffortTier, ExecutionProfile, PermissionMode } from '@orchentra/cli-core'
import { PluginsCommand } from './extensions/commands'
import type { SkillTurnOptions } from './commands/builtin/skills-adapter'
import { tryLoadKeytar } from '@orchentra/cli-api'
import { CLI_NAME, CLI_VERSION } from './version'
import { createCliContext } from './live-cli-factory'
import { registry } from './commands'
import {
  registerSkillCommands,
  recordLoadErrors,
  recordSkillsReloadCallback,
  getLoadedSkills,
} from './commands/builtin/skills-adapter'
import { isFirstRun, markWelcomed } from './render/first-run'
import { runOneShot } from './one-shot'
import { hasAnyLlmCredential, hasLocalEndpoint } from './auth/credential-check'
import { runFirstRunFlow, makeDefaultFirstRunDeps } from './auth/first-run-flow'
import { resolveModelAlias } from './provider-factory'
import { ConfigLoader, gitDiscoveryEnv } from '@orchentra/cli-core'

export interface ReplOptions {
  model: string
  permissionMode?: PermissionMode
  cwd: string
  prompt?: string
  executionProfile?: ExecutionProfile
  effort?: EffortTier
}

export async function runRepl(options: ReplOptions): Promise<number> {
  // A one-shot prompt never walks the user through setup, whatever stdin is.
  const oneShot = !!options.prompt
  // A terminal run still reads the keychain when XDG_CONFIG_HOME is set: the user's sign-ins live there.
  const aliases = ConfigLoader.defaultFor(options.cwd).load().featureConfig.aliases
  const model = resolveModelAlias(options.model, aliases as Record<string, string> | undefined)
  const local = hasLocalEndpoint(model)
  const skipKeychain = local || (oneShot && !process.stdin.isTTY && !!process.env.XDG_CONFIG_HOME)
  const shim = skipKeychain ? null : await tryLoadKeytar()
  if (!(await hasAnyLlmCredential(homedir(), shim, model))) {
    const result = oneShot ? undefined : await runFirstRunFlow(makeDefaultFirstRunDeps(undefined, shim))
    if (!result || result.kind === 'cancelled') {
      process.stderr.write(
        'orchentra needs at least one LLM provider configured.\n' +
          'Run `orchentra reauth` to walk the setup again, or sign in directly:\n' +
          '  orchentra login anthropic     Claude Pro/Max\n' +
          '  orchentra login openai        ChatGPT Plus/Pro\n' +
          '  orchentra login antigravity   Google AI Pro/Ultra\n' +
          '  orchentra login zen --api-key <key>   opencode Go / Zen\n',
      )
      return 1
    }
    // Clear the first-run overlay before the regular banner renders so the
    // user does not see two stacked welcome cards (the bordered first-run
    // card in scrollback + the post-mount banner). The TUI re-anchors the
    // banner inside its own static region from this point on.
    process.stdout.write('\x1b[2J\x1b[H')
  }

  const cliCtx = await createCliContext({
    model: options.model,
    permissionMode: options.permissionMode,
    cwd: options.cwd,
    executionProfile: options.executionProfile,
    effort: options.effort,
  })
  const { cli, resolvedModel, resolvedPermissionMode: resolvedMode, sessionId, sessionPath, providerName } = cliCtx

  const runTurnDep = {
    runTurn: async (text: string, opts?: SkillTurnOptions): Promise<void> => {
      await cli.runTurn(text, opts)
    },
  }

  const { skills, errors: skillErrors } = cliCtx.extensionSkills
  const collisions = registerSkillCommands(registry, skills, runTurnDep)
  skillErrors.push(...collisions.map((message) => ({ path: 'commands', message })))
  recordLoadErrors(skillErrors)
  for (const err of skillErrors) {
    process.stderr.write(`[orchentra] skill '${err.path}' invalid: ${err.message}\n`)
  }

  const reload = async (): Promise<{ added: number; removed: number; errors: number }> => {
    const before = new Set(getLoadedSkills().map((s) => s.name))
    const fresh = await cliCtx.reloadExtensions()
    const collisions = registerSkillCommands(registry, fresh.skills, runTurnDep)
    fresh.errors.push(...collisions.map((message) => ({ path: 'commands', message })))
    recordLoadErrors(fresh.errors)
    const after = new Set(fresh.skills.map((s) => s.name))
    let added = 0
    let removed = 0
    for (const name of Array.from(after)) if (!before.has(name)) added++
    for (const name of Array.from(before)) if (!after.has(name)) removed++
    return { added, removed, errors: fresh.errors.length }
  }
  recordSkillsReloadCallback(reload)
  registry.register(new PluginsCommand(cliCtx.extensionStore, reload))

  for (const notice of cli.consumeStartupNotices()) {
    process.stderr.write(`${notice}\n`)
  }

  if (options.prompt) {
    return runOneShot(cli, options.prompt, () => cliCtx.close(), cliCtx.executionProfile)
  }

  const { branch, workspaceStatus } = readGitSummary(options.cwd)

  if (isFirstRun()) {
    markWelcomed()
  }

  // Loaded here so that one-shot runs never pay for React and Ink.
  const { runTui } = await import('./tui')
  await runTui({
    cli,
    registry,
    cwd: options.cwd,
    model: resolvedModel,
    mode: resolvedMode,
    branch,
    banner: {
      cliName: CLI_NAME,
      cliVersion: CLI_VERSION,
      model: resolvedModel,
      permissionMode: resolvedMode,
      cwd: options.cwd,
      branch,
      workspaceStatus,
      sessionId,
      sessionPath,
      providerName,
      effort: cli.getEffort(),
    },
  })

  await cliCtx.close()
  return 0
}

interface GitSummary {
  readonly branch: string
  readonly workspaceStatus: string
}

function readGitSummary(cwd: string): GitSummary {
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd) ?? 'unknown'
  const porcelain = runGit(['status', '--porcelain'], cwd)
  if (porcelain === null) return { branch, workspaceStatus: 'unknown' }
  if (porcelain.length === 0) return { branch, workspaceStatus: 'clean' }
  const lines = porcelain.split('\n').length
  return { branch, workspaceStatus: `${lines} change${lines === 1 ? '' : 's'}` }
}

function runGit(args: string[], cwd: string): string | null {
  try {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 500, env: gitDiscoveryEnv() })
    if (result.status !== 0) return null
    return result.stdout.trim()
  } catch {
    return null
  }
}
