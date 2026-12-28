import {
  getCredential,
  getCredentialAsync,
  type KeychainShim,
  type ProviderKey,
  type StoredCredential,
} from '@orchentra/cli-api'

const ENV_VAR_MAP: Record<string, readonly string[]> = {
  anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_OAUTH_TOKEN'],
  openai: ['OPENAI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  xai: ['XAI_API_KEY'],
  dashscope: ['DASHSCOPE_API_KEY'],
  zen: ['ZEN_API_KEY'],
  github: ['ORCHENTRA_GITHUB_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN'],
}

export function authStateHint(provider: ProviderKey): string {
  const envVar = envOverride(provider)
  if (envVar) return `env:${envVar}`
  return describeStored(getCredential(provider))
}

/**
 * Like {@link authStateHint}, but also asks the OS keychain, which the
 * synchronous read reaches only on macOS with the default config folder.
 */
export async function authState(provider: ProviderKey, keychain: KeychainShim | null): Promise<string> {
  const envVar = envOverride(provider)
  if (envVar) return `env:${envVar}`
  // The synchronous read goes first: `getCredentialAsync` moves a credential it
  // finds in the file into the keychain, and showing status must not do that.
  return describeStored(getCredential(provider) ?? (await getCredentialAsync(provider, undefined, keychain)))
}

function envOverride(provider: string): string | null {
  for (const v of ENV_VAR_MAP[provider] ?? []) {
    const val = process.env[v]
    if (val && val.trim().length > 0) return v
  }
  return null
}

function describeStored(c: StoredCredential | null): string {
  if (!c) return 'not signed in'
  const bits: string[] = []
  if (c.accessToken) bits.push('oauth')
  if (c.apiKey) bits.push('api-key')
  if (c.accountEmail) bits.push(c.accountEmail)
  if (c.expiresAt) {
    const secs = Math.round((c.expiresAt - Date.now()) / 1000)
    bits.push(secs > 0 ? `expires ${formatSecs(secs)}` : 'expired (refresh on use)')
  }
  return `stored (${bits.join(', ')})`
}

function formatSecs(s: number): string {
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.round(s / 60)}m`
  if (s < 86400) return `${Math.round(s / 3600)}h`
  return `${Math.round(s / 86400)}d`
}
