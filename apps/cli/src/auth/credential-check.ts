import {
  getCredentialAsync,
  isCodexBackendLogin,
  KEYCHAIN_SERVICE,
  type KeychainShim,
  type ProviderKey,
  resolveOpenAiApiKeyFromCodex,
} from '@orchentra/cli-api'

export const LLM_PROVIDER_ENV_VARS: Record<string, readonly string[]> = {
  anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
  openai: ['OPENAI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  xai: ['XAI_API_KEY'],
  dashscope: ['DASHSCOPE_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_OAUTH_TOKEN'],
  zen: ['ZEN_API_KEY'],
}

const LLM_PROVIDERS = Object.keys(LLM_PROVIDER_ENV_VARS) as ProviderKey[]

function envValueSet(name: string): boolean {
  const v = process.env[name]
  return !!v && v.trim().length > 0
}

async function hasCredential(provider: ProviderKey, home: string, shim: KeychainShim | null): Promise<boolean> {
  if (LLM_PROVIDER_ENV_VARS[provider]?.some(envValueSet)) return true
  if (provider === 'openai' && (isCodexBackendLogin() || resolveOpenAiApiKeyFromCodex())) return true
  const cred = await getCredentialAsync(provider, home, shim)
  return !!(cred?.apiKey || cred?.accessToken)
}

export async function hasAnyLlmCredential(home: string, shim: KeychainShim | null): Promise<boolean> {
  for (const provider of LLM_PROVIDERS) {
    if (await hasCredential(provider, home, shim)) return true
  }
  return false
}

export async function listLlmProvidersWithCreds(home: string, shim: KeychainShim | null): Promise<ProviderKey[]> {
  const providers: ProviderKey[] = []
  for (const provider of LLM_PROVIDERS) {
    if (await hasCredential(provider, home, shim)) providers.push(provider)
  }
  return providers
}

export { KEYCHAIN_SERVICE }
