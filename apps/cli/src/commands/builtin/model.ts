import type { SessionControl } from '@orchentra/cli-core'
import type { LiveCliSession, ModelSwitchResult } from '../../live-cli-session'
import type { CommandHandler, CommandContext, SlashCommandSpec } from '../registry'
import { getModelCatalog, refreshModelCatalog } from '../../model-catalog-cache'

const OMIT_IMAGES = '--omit-images'
const CONFIRM_CROSS_VENDOR = '--confirm-cross-vendor'

export class ModelCommand implements CommandHandler {
  spec: SlashCommandSpec = {
    name: 'model',
    aliases: ['m'],
    summary: 'Show, switch, or refresh available models',
    argumentHint: '[name [--omit-images | --confirm-cross-vendor] | refresh | list]',
  }

  async execute(args: string[], ctx: CommandContext): Promise<boolean> {
    const omitImages = args.includes(OMIT_IMAGES)
    const confirmCrossVendor = args.includes(CONFIRM_CROSS_VENDOR)
    const name = args
      .filter((arg) => arg !== OMIT_IMAGES && arg !== CONFIRM_CROSS_VENDOR)
      .join(' ')
      .trim()
    // A flag without a name applies to the active model.
    const requested = name || (omitImages || confirmCrossVendor ? ctx.session.getModel() : '')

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

    const session: SessionControl & Partial<Pick<LiveCliSession, 'switchModel'>> = ctx.session
    const result: ModelSwitchResult = session.switchModel?.(name || null, { omitImages, confirmCrossVendor }) ?? {
      ok: true,
      model: session.setModel(requested),
      imagesOmitted: 0,
    }
    let text: string
    if (!result.ok) {
      text = result.message
    } else {
      text = `Switched model to: ${result.model}`
      if (result.model !== requested) text += ` (from alias "${requested}")`
      if (result.imagesOmitted > 0) {
        text += `\n${result.imagesOmitted} image(s) replaced by a text note in requests. The originals stay in this session's history.`
      }
    }
    if (ctx.ui) ctx.ui({ kind: 'note', text })
    else process.stdout.write(text + '\n')
    return true
  }
}
