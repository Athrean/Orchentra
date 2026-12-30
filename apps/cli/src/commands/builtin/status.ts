import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { formatUsd, pricingForModel, profileFor } from '@orchentra/cli-core'
import type { CommandHandler, CommandContext, SlashCommandSpec } from '../registry'
import type { UiCardSection } from '../ui-output'
import { CLI_NAME, CLI_VERSION } from '../../version'

const TABS = ['Status', 'Config', 'Usage', 'Stats'] as const
type TabName = (typeof TABS)[number]

export class StatusCommand implements CommandHandler {
  spec: SlashCommandSpec = {
    name: 'status',
    aliases: ['st'],
    summary: 'Inspect session — status, config, usage, stats',
    argumentHint: '[status|config|usage|stats]',
  }

  async execute(args: string[], ctx: CommandContext): Promise<boolean> {
    const initial = pickTab(args[0])
    const initialIdx = TABS.indexOf(initial)
    const quota = ctx.session.getSubscriptionUsage?.()
    const sectionsByTab = TABS.map((tab) => sectionsFor(tab, ctx, quota))

    if (ctx.ui) {
      ctx.ui({
        kind: 'card',
        title: `${capitalize(CLI_NAME)} ${CLI_VERSION}`,
        subtitle: ctx.session.getModel(),
        tabs: { items: TABS as readonly string[], active: initialIdx },
        sections: sectionsByTab[initialIdx],
        sectionsByTab,
      })
      return true
    }

    // Plaintext fallback for one-shot CLI surfaces.
    const lines: string[] = [`${capitalize(CLI_NAME)} ${CLI_VERSION} — ${initial}`]
    for (const s of sectionsByTab[initialIdx]) {
      if (s.title) lines.push('', s.title)
      const w = Math.max(...s.rows.map((r) => r.key.length))
      for (const r of s.rows) lines.push(`  ${r.key.padEnd(w)}  ${r.value}`)
    }
    process.stdout.write(lines.join('\n') + '\n')
    return true
  }
}

function pickTab(arg?: string): TabName {
  const normalized = arg?.toLowerCase()
  for (const t of TABS) if (t.toLowerCase() === normalized) return t
  return 'Status'
}

function sectionsFor(
  tab: TabName,
  ctx: CommandContext,
  quota?: import('@orchentra/cli-api').SubscriptionUsage,
): UiCardSection[] {
  const session = ctx.session
  switch (tab) {
    case 'Status':
      return [
        {
          rows: [
            { key: 'Version', value: CLI_VERSION },
            { key: 'Session ID', value: session.getSessionId() },
            { key: 'cwd', value: prettyCwd(ctx.cwd) },
            { key: 'Model', value: session.getModel() },
            { key: 'Provider', value: session.getProviderName?.() ?? profileFor(session.getModel()).provider },
            { key: 'Permission mode', value: session.getPermissionMode() },
            { key: 'Terse mode', value: session.getTerseMode?.() ?? 'off' },
            { key: 'Setting sources', value: detectSettingSources(ctx.cwd) },
          ],
        },
      ]
    case 'Config':
      return [
        {
          rows: [
            { key: 'Default model', value: session.getModel() },
            { key: 'Permission mode', value: session.getPermissionMode() },
            { key: 'Terse mode', value: session.getTerseMode?.() ?? 'off' },
            { key: 'Theme', value: 'Dark mode' },
          ],
        },
      ]
    case 'Usage': {
      const u = session.getUsage()
      const total = u.inputTokens + u.outputTokens
      const sections: UiCardSection[] = [
        {
          title: 'Tokens',
          rows: [
            { key: 'Input', value: formatNumber(u.inputTokens) },
            { key: 'Output', value: formatNumber(u.outputTokens) },
            { key: 'Cache create', value: formatNumber(u.cacheCreationTokens) },
            { key: 'Cache read', value: formatNumber(u.cacheReadTokens) },
            { key: 'Total', value: formatNumber(total), bold: true },
          ],
        },
      ]
      if (quota) {
        const value = (w?: import('@orchentra/cli-api').QuotaWindow): string => {
          if (!w || w.expiresAtMs <= Date.now()) return 'unknown'
          const reset = w.resetsAtMs ? ' · resets ' + new Date(w.resetsAtMs).toLocaleString() : ''
          return Math.round(w.remainingPercent) + '% left' + reset
        }
        sections.unshift({
          title: 'Subscription',
          rows: [
            { key: '5h', value: value(quota.fiveHour) },
            { key: 'Weekly', value: value(quota.weekly) },
          ],
        })
      }
      const terse = terseSection(session)
      if (terse) sections.push(terse)
      const savings = savingsSection(session)
      if (savings) sections.push(savings)
      return sections
    }
    case 'Stats': {
      const u = session.getUsage()
      const pricing = pricingForModel(session.getModel())
      const cost = pricing
        ? formatUsd(
            (u.inputTokens / 1_000_000) * pricing.inputCostPerMillion +
              (u.outputTokens / 1_000_000) * pricing.outputCostPerMillion,
          )
        : 'unavailable'
      return [
        {
          title: 'Session',
          rows: [
            { key: 'Turns', value: String(session.getTurns()) },
            ...(quota ? [] : [{ key: 'Estimated cost', value: cost }]),
          ],
        },
      ]
    }
  }
}

// Output tokens spent per terse mode, with avg output/turn — the inspectable
// efficiency evidence. Hidden until terse mode is actually used (an all-`off`
// breakdown says nothing about terse savings).
function terseSection(session: CommandContext['session']): UiCardSection | undefined {
  const breakdown = session.getTerseBreakdown?.() ?? []
  if (!breakdown.some((b) => b.mode !== 'off')) return undefined
  return {
    title: 'Output by terse mode',
    rows: breakdown.map((b) => ({
      key: b.mode,
      value: `${formatNumber(b.outputTokens)} out · ${b.turns} turn${b.turns === 1 ? '' : 's'} · ${formatNumber(Math.round(b.outputTokens / b.turns))}/turn`,
    })),
  }
}

function savingsSection(session: CommandContext['session']): UiCardSection | undefined {
  const savings = session.getSavings?.()
  if (!savings) return undefined
  if (savings.compactions === 0 && savings.toolOutputTrims === 0) return undefined
  return {
    title: 'Measured spine savings',
    rows: [
      {
        key: 'Compaction',
        value: `${savings.compactions} run(s), ${formatNumber(savings.compactionTokensSaved)} tokens saved`,
      },
      {
        key: 'Tool trims',
        value: `${savings.toolOutputTrims} trim(s), ${formatNumber(savings.toolOutputCharsTrimmed)} chars trimmed`,
      },
    ],
  }
}

function detectSettingSources(cwd: string): string {
  const sources: string[] = []
  try {
    if (existsSync(join(homedir(), '.orchentra'))) sources.push('User settings')
    if (existsSync(join(cwd, '.orchentra'))) sources.push('Project local settings')
  } catch {
    /* ignore */
  }
  return sources.length === 0 ? 'none' : sources.join(', ')
}

function formatNumber(n: number): string {
  return n.toLocaleString('en-US')
}

function capitalize(s: string): string {
  if (s.length === 0) return s
  return s[0].toUpperCase() + s.slice(1)
}

function prettyCwd(cwd: string): string {
  const home = homedir()
  if (home && cwd === home) return '~'
  if (home && cwd.startsWith(`${home}/`)) return `~${cwd.slice(home.length)}`
  return cwd
}
