import { homedir } from 'node:os'
import { resolve, sep } from 'node:path'
import {
  getCredential,
  loadCredentials,
  LOCAL_CONFIG,
  KEYCHAIN_SERVICE,
  type KeychainShim,
  type ProviderKey,
  readCodexCliAuth,
  type StoredCredential,
} from '@orchentra/cli-api'

export const LLM_PROVIDER_ENV_VARS: Record<string, readonly string[]> = {
  anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
  openai: ['OPENAI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  xai: ['XAI_API_KEY'],
  dashscope: ['DASHSCOPE_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_OAUTH_TOKEN'],
  antigravity: [],
  zen: ['ZEN_API_KEY'],
}

const LLM_PROVIDERS = Object.keys(LLM_PROVIDER_ENV_VARS) as ProviderKey[]

function nonblank(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function loopback(value: string | undefined): boolean {
  if (!value) return false
  try {
    const { protocol, hostname } = new URL(value)
    return (
      (protocol === 'http:' || protocol === 'https:') &&
      (hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname))
    )
  } catch {
    return false
  }
}

export function hasLocalEndpoint(model?: string): boolean {
  if (model?.startsWith('ollama/')) {
    return loopback(process.env[LOCAL_CONFIG.baseUrlEnv]?.trim() || LOCAL_CONFIG.defaultBaseUrl)
  }
  return loopback(process.env.OPENAI_BASE_URL)
}

// Read only the external login. The Codex resolvers also probe the default
// credential file and sync Keychain, bypassing the caller's home and shim.
function hasCodexLogin(home: string): boolean {
  const root = resolve(process.env.HOME || homedir())
  const override = process.env.CODEX_HOME?.trim()
  if (!override || resolve(override) === resolve(root, '.codex')) {
    if (resolve(home) !== root) return false
    const config = resolve(process.env.XDG_CONFIG_HOME || root)
    if (config !== root && !config.startsWith(root + sep)) return false
  }
  const auth = readCodexCliAuth()
  return nonblank(auth?.OPENAI_API_KEY) || nonblank(auth?.tokens?.access_token)
}

export function hasUsableCredential(credential: StoredCredential | null | undefined): boolean {
  if (!credential || credential.revoked) return false
  const { apiKey, accessToken, refreshToken, expiresAt } = credential
  if ([apiKey, accessToken, refreshToken].some((value) => value !== undefined && typeof value !== 'string'))
    return false
  if (expiresAt !== undefined && !Number.isFinite(expiresAt)) return false
  // OAuth clients refresh lazily, not during offline preflight.
  if (nonblank(refreshToken)) return true
  return (expiresAt === undefined || expiresAt > Date.now()) && (nonblank(apiKey) || nonblank(accessToken))
}

export function hasProviderEnv(provider: ProviderKey): boolean {
  return LLM_PROVIDER_ENV_VARS[provider]?.some((name) => nonblank(process.env[name])) ?? false
}

async function configuredProviders(
  home: string,
  shim: KeychainShim | null,
  firstOnly: boolean,
): Promise<ProviderKey[]> {
  const found = new Set(LLM_PROVIDERS.filter(hasProviderEnv))
  if (firstOnly && found.size) return Array.from(found)
  if (!found.has('openai') && hasCodexLogin(home)) found.add('openai')
  if (firstOnly && found.size) return Array.from(found)

  // Keep one read-only snapshot per pass; never migrate keys during preflight.
  const file = loadCredentials(home)
  if (file.unreadable) return Array.from(found)
  for (const provider of LLM_PROVIDERS) {
    if (!found.has(provider) && hasUsableCredential(file.providers[provider])) found.add(provider)
  }
  if (firstOnly && found.size) return Array.from(found)
  for (const provider of LLM_PROVIDERS) {
    if (found.has(provider) || provider in file.providers) continue
    try {
      const credential = shim
        ? (JSON.parse((await shim.getPassword(KEYCHAIN_SERVICE, provider)) ?? 'null') as StoredCredential | null)
        : getCredential(provider, home, file)
      if (hasUsableCredential(credential)) {
        found.add(provider)
        if (firstOnly) break
      }
    } catch {
      // Locked Keychain or malformed entry: no credential for this provider.
    }
  }
  return LLM_PROVIDERS.filter((provider) => found.has(provider))
}

export async function hasAnyLlmCredential(home: string, shim: KeychainShim | null, model?: string): Promise<boolean> {
  return hasLocalEndpoint(model) || (await configuredProviders(home, shim, true)).length > 0
}

export async function listLlmProvidersWithCreds(home: string, shim: KeychainShim | null): Promise<ProviderKey[]> {
  return configuredProviders(home, shim, false)
}

export { KEYCHAIN_SERVICE }
