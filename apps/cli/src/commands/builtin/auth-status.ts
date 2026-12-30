import { credentialsPath, tryLoadKeytar, type KeychainShim, type ProviderKey } from '@orchentra/cli-api'
import { THEME } from '../../tui/theme'
import type { CommandHandler, CommandContext, SlashCommandSpec } from '../registry'
import type { UiKVRow } from '../ui-output'
import { authState } from '../auth-state'
import { LOGIN_PROVIDERS } from '../run-auth'

export class AuthStatusCommand implements CommandHandler {
  spec: SlashCommandSpec = {
    name: 'auth',
    aliases: ['whoami'],
    summary: 'Show signed-in providers and how each credential resolves',
  }

  constructor(private readonly loadKeychain = tryLoadKeytar) {}

  async execute(_args: string[], ctx: CommandContext): Promise<boolean> {
    const keychain = await this.loadKeychain()
    const rows = await Promise.all(LOGIN_PROVIDERS.map((provider) => describeProvider(provider, keychain)))

    if (ctx.ui) {
      ctx.ui({
        kind: 'card',
        title: 'Authentication',
        subtitle: credentialsPath(),
        sections: [
          { rows },
          {
            title: 'Notes',
            rows: [
              { key: 'Env vars', value: 'override stored credentials' },
              { key: 'Sign in', value: '/login <provider>' },
            ],
          },
        ],
      })
      return true
    }

    const lines = [`Credential store: ${credentialsPath()}`, '']
    const w = Math.max(...rows.map((r) => r.key.length))
    for (const r of rows) lines.push(`  ${r.key.padEnd(w)}  ${r.value}`)
    lines.push('', 'Env vars override stored credentials. Sign in with /login <provider>.')
    process.stdout.write(lines.join('\n') + '\n')
    return true
  }
}

async function describeProvider(provider: ProviderKey, keychain: KeychainShim | null): Promise<UiKVRow> {
  const value = await authState(provider, keychain)
  if (value.startsWith('env:')) return { key: provider, value, valueColor: THEME.brand, bold: true }
  return { key: provider, value, valueColor: value.startsWith('stored') ? THEME.accent : THEME.muted }
}
