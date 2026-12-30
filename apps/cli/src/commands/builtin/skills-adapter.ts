import { manageExtensions } from '../../extensions/commands'
import type { ParsedSkill, PermissionRuleConfig, SkillLoadError } from '@orchentra/cli-core'
import { renderSkill, userInvocable, translateAllowedTools } from '@orchentra/cli-core'
import type { CommandHandler, CommandContext, CommandRegistry, SlashCommandSpec } from '../registry'
import type { UiKVRow } from '../ui-output'
import { THEME } from '../../tui/theme'

export interface SkillTurnOptions {
  permissionOverlay?: PermissionRuleConfig
}

export interface SkillAdapterDeps {
  runTurn: (text: string, opts?: SkillTurnOptions) => Promise<void>
}

let loadedSkills: ParsedSkill[] = []
let loadErrors: SkillLoadError[] = []
let reloadCallback: SkillsCommandDeps['reload'] | undefined

const INTEROP_SKILL_PATH = /(?:^|[/\\])\.(?:claude|codex|agents)[/\\]skills[/\\]/

export function registerSkillCommands(
  registry: CommandRegistry,
  skills: ParsedSkill[],
  deps: SkillAdapterDeps,
): string[] {
  loadedSkills = skills.slice()
  // Remove the previous generation first so reloaded skills don't shadow themselves.
  registry.replaceGroup('skills', [])
  const reserved = new Set(registry.allSpecs().flatMap(({ name, aliases }) => [name, ...aliases]))
  const handlers = skills
    .filter(userInvocable)
    .filter((skill) => !reserved.has(skill.name) || !INTEROP_SKILL_PATH.test(skill.source))
    .map((skill) => buildSkillHandler(skill, deps))
  return registry.replaceGroup('skills', handlers)
}

export function recordLoadErrors(errors: SkillLoadError[]): void {
  loadErrors = errors.slice()
}

export function getLoadedSkills(): readonly ParsedSkill[] {
  return loadedSkills
}

export function getLoadErrors(): readonly SkillLoadError[] {
  return loadErrors
}

export function recordSkillsReloadCallback(fn: SkillsCommandDeps['reload']): void {
  reloadCallback = fn
}

function buildSkillHandler(skill: ParsedSkill, deps: SkillAdapterDeps): CommandHandler {
  const spec: SlashCommandSpec = {
    name: skill.name,
    aliases: [],
    summary: skill.description,
  }

  return {
    spec,
    async execute(args: string[], _ctx: CommandContext): Promise<boolean> {
      const resolvedBody = renderSkill(skill, args)
      const { config: permissionOverlay, warnings } = translateAllowedTools(skill.allowedTools)
      for (const warning of warnings) {
        process.stderr.write(`[orchentra] skill '${skill.name}': ${warning}\n`)
      }
      await deps.runTurn(resolvedBody, permissionOverlay.allow.length > 0 ? { permissionOverlay } : undefined)
      return true
    },
  }
}

export interface SkillsCommandDeps {
  reload?: () => Promise<{ added: number; removed: number; errors: number }>
}

export class SkillsCommand implements CommandHandler {
  spec: SlashCommandSpec = {
    name: 'skills',
    aliases: [],
    summary: 'Discover, install, update and reload skills',
    argumentHint: '[reload|install|update|remove|enable|disable|rollback]',
  }

  private readonly deps: SkillsCommandDeps

  constructor(deps: SkillsCommandDeps = {}) {
    this.deps = deps
  }

  private effectiveReload(): SkillsCommandDeps['reload'] | undefined {
    return this.deps.reload ?? reloadCallback
  }

  async execute(args: string[], ctx: CommandContext): Promise<boolean> {
    if (args[0] === 'reload') return this.handleReload(ctx)
    if (args.length && args[0] !== 'list') {
      let text: string
      try {
        text = await manageExtensions('skill', args)
        await this.effectiveReload()?.()
      } catch (error) {
        text = `Skill error: ${error instanceof Error ? error.message : String(error)}`
      }
      if (ctx.ui) ctx.ui({ kind: 'note', text })
      else process.stdout.write(text + '\n')
      return true
    }
    return this.handleList(ctx)
  }

  private async handleReload(ctx: CommandContext): Promise<boolean> {
    const reload = this.effectiveReload()
    if (!reload) {
      const msg = 'reload not wired (no loader callback configured)'
      if (ctx.ui) {
        ctx.ui({
          kind: 'note',
          text: msg,
          tone: 'warn',
        })
      } else {
        process.stdout.write(`${msg}\n`)
      }
      return true
    }
    const result = await reload()
    const summary = `reloaded · +${result.added} added · -${result.removed} removed · ${result.errors} errors`
    if (ctx.ui) {
      ctx.ui({
        kind: 'card',
        title: 'Skills',
        subtitle: summary,
        sections: [{ rows: [{ key: 'Status', value: 'Re-scan complete' }] }],
      })
    } else {
      process.stdout.write(`${summary}\n`)
    }
    return true
  }

  private async handleList(ctx: CommandContext): Promise<boolean> {
    const skills = getLoadedSkills()
    const errors = getLoadErrors()

    const skillRows: UiKVRow[] = skills.map((s) => ({
      key: s.name,
      value: `${s.description}  ${s.source}`,
      valueColor: THEME.muted,
    }))
    const errorRows: UiKVRow[] = errors.map((e) => ({
      key: e.path,
      value: e.field ? `[${e.field}] ${e.message}` : e.message,
      valueColor: THEME.warn,
    }))

    if (ctx.ui) {
      const sections = []
      if (skillRows.length > 0) sections.push({ rows: skillRows })
      if (errorRows.length > 0) sections.push({ title: 'Errors', rows: errorRows })
      if (sections.length === 0) {
        sections.push({
          rows: [
            {
              key: 'Hint',
              value: 'Drop a SKILL.md in <repo>/.orchentra/skills/<name>/ to add a skill',
              valueColor: THEME.muted,
            },
          ],
        })
      }
      ctx.ui({
        kind: 'card',
        title: 'Skills',
        subtitle: `${skills.length} loaded${errors.length > 0 ? ` • ${errors.length} errors` : ''}`,
        sections,
      })
      return true
    }

    if (skills.length === 0 && errors.length === 0) {
      process.stdout.write('No skills loaded.\nDrop a SKILL.md in <repo>/.orchentra/skills/<name>/ to add one.\n')
      return true
    }
    const lines: string[] = [`Skills (${skills.length} loaded${errors.length > 0 ? `, ${errors.length} errors` : ''}):`]
    for (const s of skills) lines.push(`  ${s.name.padEnd(20)}  ${s.description}  (${s.source})`)
    for (const e of errors) lines.push(`  ! ${e.path}: ${e.message}`)
    process.stdout.write(lines.join('\n') + '\n')
    return true
  }
}
