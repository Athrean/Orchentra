import type { CommandHandler, CommandContext, SlashCommandSpec } from '../registry'

export class CompactCommand implements CommandHandler {
  spec: SlashCommandSpec = {
    name: 'compact',
    aliases: [],
    summary: 'Force context compaction',
  }

  async execute(_args: string[], ctx: CommandContext): Promise<boolean> {
    let text: string
    let tone: 'info' | 'warn' = 'info'
    try {
      if (!ctx.session.compactNow) {
        ctx.session.forceCompact()
        text = 'Compaction will be applied on next turn.'
      } else {
        const result = await ctx.session.compactNow()
        text = result
          ? `Compacted context: ${result.droppedMessageCount} messages dropped, ~${result.tokensSaved} tokens saved.`
          : 'Nothing to compact yet; recent messages are kept intact.'
      }
    } catch (error) {
      tone = 'warn'
      text = `Could not compact context: ${error instanceof Error ? error.message : String(error)}`
    }
    if (ctx.ui) ctx.ui({ kind: 'note', tone, text })
    else process.stdout.write(text + '\n')
    return true
  }
}
