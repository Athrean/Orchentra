import {
  clearCredentialAsync,
  listCredentialProvidersAsync,
  tryLoadKeytar,
  type KeychainShim,
  type ProviderKey,
} from '@orchentra/cli-api'
import type { CommandHandler, CommandContext, SlashCommandSpec } from '../registry'
import { authState } from '../auth-state'
import { LOGIN_PROVIDERS } from '../run-auth'
import { promptSelect } from '../../ui/select'

const PROVIDER_LABELS: Partial<Record<ProviderKey, string>> = {
  anthropic: 'Anthropic (Claude)',
  gemini: 'Gemini (Google)',
  github: 'GitHub',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  xai: 'xAI (Grok)',
  dashscope: 'DashScope (Qwen)',
  zen: 'opencode Zen / Go',
}

export class LogoutCommand implements CommandHandler {
  spec: SlashCommandSpec = {
    name: 'logout',
    aliases: ['lo'],
    summary: 'Remove stored credentials — picker when no args, or /logout <provider>',
    argumentHint: '[<provider>]',
  }

  constructor(private readonly loadKeychain = tryLoadKeytar) {}

  async execute(args: string[], _ctx: CommandContext): Promise<boolean> {
    if (args.length === 0) {
      const picked = await pickSignedInProvider(await this.loadKeychain())
      if (!picked) return true
      return this.doLogout(picked)
    }
    const provider = (args[0] ?? '').toLowerCase() as ProviderKey | ''
    if (!provider || !LOGIN_PROVIDERS.includes(provider as ProviderKey)) {
      process.stderr.write(`unknown provider: ${provider}\n`)
      return false
    }
    return this.doLogout(provider as ProviderKey)
  }

  private async doLogout(provider: ProviderKey): Promise<boolean> {
    const removed = await clearCredentialAsync(provider, undefined, await this.loadKeychain())
    if (removed) {
      process.stdout.write(`\x1b[32m✓\x1b[0m cleared stored credentials for ${provider}\n`)
    } else {
      process.stdout.write(`no stored credentials for ${provider}\n`)
    }
    return true
  }
}

async function pickSignedInProvider(keychain: KeychainShim | null): Promise<ProviderKey | null> {
  const signedIn = (await listCredentialProvidersAsync(undefined, keychain)).filter((p): p is ProviderKey =>
    LOGIN_PROVIDERS.includes(p as ProviderKey),
  )
  if (signedIn.length === 0) {
    process.stdout.write('No stored credentials to remove.\n')
    return null
  }
  const result = await promptSelect<ProviderKey>({
    title: 'Choose a provider to sign out of:',
    options: await Promise.all(
      signedIn.map(async (p) => ({
        value: p,
        label: PROVIDER_LABELS[p] ?? p,
        // Keychain-aware status: the synchronous hint cannot see a credential
        // that lives only in the OS keychain outside the default file setup.
        // authState reads the file first and only then the keychain, so
        // listing never migrates a file credential into the keychain.
        hint: await authState(p, keychain),
      })),
    ),
  })
  if (result.type === 'cancelled') {
    process.stdout.write('cancelled\n')
    return null
  }
  return result.value
}
