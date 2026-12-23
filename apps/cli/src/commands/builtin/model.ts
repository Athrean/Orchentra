import type { CommandHandler, CommandContext, SlashCommandSpec } from '../registry'
import { getModelCatalog, refreshModelCatalog } from '../../model-catalog-cache'

export class ModelCommand implements CommandHandler {
  spec: SlashCommandSpec = {
    name: 'model',
    aliases: ['m'],
    summary: 'Show, switch, or refresh available models',
    argumentHint: '[name | refresh | list]',
  }

  async execute(args: string[], ctx: CommandContext): Promise<boolean> {
    const requested = args.join(' ').trim()

    // No arg + TUI mode → open the arrow-key picker overlay. Plain
    // (non-TUI) sessions keep the old text-only summary so scripts and
    // pipes don't hang on an interactive prompt.
    if (!requested) {
      if (ctx.ui) {
        ctx.ui({ kind: 'model-picker', current: ctx.session.getModel() })
        return true
      }
      process.stdout.write(`Current model: ${ctx.session.getModel()}\n`)
      return true
    }

    if (requested === 'refresh' || requested === '--refresh') {
      const { results } = await refreshModelCatalog({ force: true })
      const ok = results.filter((r) => r.ok && r.models.length > 0)
      const text =
        ok.length > 0
          ? `Refreshed models: ${ok.map((r) => `${r.provider} (${r.models.length})`).join(', ')}`
          : 'No authenticated providers returned live models; keeping cached/default catalog.'
      if (ctx.ui) ctx.ui({ kind: 'note', text })
      else process.stdout.write(text + '\n')
      return true
    }

    if (requested === 'list') {
      const catalog = getModelCatalog()
      const lines: string[] = []
      let section = ''
      for (const m of catalog) {
        if (m.provider !== section) {
          section = m.provider
          lines.push(`${section}:`)
        }
        lines.push(`  ${m.id} (${m.label})`)
      }
      const text = lines.join('\n')
      if (ctx.ui) ctx.ui({ kind: 'note', text })
      else process.stdout.write(text + '\n')
      return true
    }

    const resolved = ctx.session.setModel(requested)
    const text =
      resolved === requested
        ? `Switched model to: ${resolved}`
        : `Switched model to: ${resolved} (from alias "${requested}")`
    if (ctx.ui) ctx.ui({ kind: 'note', text })
    else process.stdout.write(text + '\n')
    return true
  }
}
