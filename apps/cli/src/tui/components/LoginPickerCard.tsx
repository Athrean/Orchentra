import React, { useEffect, useState } from 'react'
import { Box, Text, useInput } from 'ink'
import {
  KEYCHAIN_SERVICE,
  getCredential,
  loadCredentials,
  saveCredentialAsync,
  tryLoadKeytar,
  type KeychainShim,
  type ProviderKey,
  type StoredCredential,
} from '@orchentra/cli-api'
import { THEME } from '../theme'
import { ApiKeyPickerCard } from './ApiKeyPickerCard'
import { ApiKeyInputCard } from './ApiKeyInputCard'
import { ThirdPartyPickerCard } from './ThirdPartyPickerCard'
import { AnthropicLoginCard } from './AnthropicLoginCard'
import { CodexLoginCard } from './CodexLoginCard'
import { AntigravityLoginCard } from './AntigravityLoginCard'
import { openInBrowser } from './login-shared'
import { resolveSignInDefaultModel } from '../../model-catalog-cache'
import {
  API_KEY_PROVIDERS,
  apiKeyProviderToCredentialKey,
  credentialSignsInApiKeyRow,
  credentialSignsInSubscriptionRow,
  initialLoginState,
  loginReducer,
  signedInProvider,
  SUBSCRIPTION_PROVIDERS,
  subscriptionProviderToCredentialKey,
  THIRD_PARTY_PROVIDERS,
  TOP_ROWS,
  type ApiKeyProvider,
  type LoginState,
  type SubscriptionProvider,
} from '../../login/state-machine'

export interface LoginPickerResult {
  readonly ok: boolean
  readonly message: string
  /**
   * Model the session should switch to now that this account is signed in.
   * Undefined on cancel, on a failure, and for the third-party tier (which
   * only opens docs). The host applies it — the card has no session handle.
   */
  readonly model?: string
  readonly provider?: string
}

export interface LoginPickerCardProps {
  readonly onComplete: (result: LoginPickerResult) => void
  /** Keychain loader override (tests). Defaults to `tryLoadKeytar`. */
  readonly loadKeychain?: () => Promise<KeychainShim | null>
  /**
   * Native credential reader override (tests). When the keytar addon is
   * absent the picker falls back to this synchronous reader — in production
   * to `getCredential`, which reads the macOS Keychain via
   * `/usr/bin/security` and is strictly read-only (it never migrates).
   * Inject it alongside `loadKeychain` to mock that fallback; a
   * `loadKeychain` override without `readCredential` never reaches the real
   * `getCredential` at all, so tests stay off the host Keychain.
   */
  readonly readCredential?: (key: ProviderKey) => StoredCredential | null
}

interface SignedInStatus {
  readonly apiKeys: ReadonlySet<ApiKeyProvider>
  readonly subscriptions: ReadonlySet<SubscriptionProvider>
}

/**
 * Read-only snapshot of which picker rows are signed in. The file store is
 * read directly, the keychain only through the given shim, and — when no
 * shim is available — through the synchronous native reader, so inspecting
 * status never migrates a file credential into the keychain — which
 * `getCredentialAsync` would do — and a test that injects a fake shim (or
 * reader) never reaches the developer's real Keychain. Each row is matched
 * on the credential's TYPE, not its presence: an OAuth-only
 * `anthropic`/`openai` credential signs in the subscription row, not the
 * API-key row.
 */
async function loadSignedInStatus(
  shim: KeychainShim | null,
  readNativeCredential: ((key: ProviderKey) => StoredCredential | null) | null,
): Promise<SignedInStatus> {
  const file = loadCredentials()
  const readCredential = async (key: ProviderKey): Promise<StoredCredential | null> => {
    const fromFile = file.providers[key]
    if (fromFile) return fromFile
    if (shim) {
      try {
        const raw = await shim.getPassword(KEYCHAIN_SERVICE, key)
        return raw ? (JSON.parse(raw) as StoredCredential) : null
      } catch {
        return null
      }
    }
    // No keytar shim: fall back to the synchronous native reader. In
    // production this is `getCredential`, whose macOS Keychain read via
    // /usr/bin/security is strictly read-only — it never migrates a file
    // credential into the Keychain. A test that injects `loadKeychain`
    // passes null (or its own reader) here, so it never touches the host
    // Keychain.
    return readNativeCredential?.(key) ?? null
  }
  const keys = new Set<ProviderKey>()
  for (const row of API_KEY_PROVIDERS) keys.add(apiKeyProviderToCredentialKey(row.provider) as ProviderKey)
  for (const row of SUBSCRIPTION_PROVIDERS) keys.add(subscriptionProviderToCredentialKey(row.provider) as ProviderKey)
  const credentials = new Map<ProviderKey, StoredCredential | null>()
  await Promise.all(Array.from(keys).map(async (key) => credentials.set(key, await readCredential(key))))
  return {
    apiKeys: new Set(
      API_KEY_PROVIDERS.filter((row) =>
        credentialSignsInApiKeyRow(credentials.get(apiKeyProviderToCredentialKey(row.provider) as ProviderKey)),
      ).map((row) => row.provider),
    ),
    subscriptions: new Set(
      SUBSCRIPTION_PROVIDERS.filter((row) =>
        credentialSignsInSubscriptionRow(
          row.provider,
          credentials.get(subscriptionProviderToCredentialKey(row.provider) as ProviderKey),
        ),
      ).map((row) => row.provider),
    ),
  }
}

export function LoginPickerCard(props: LoginPickerCardProps): React.ReactElement {
  const [state, setState] = useState<LoginState>(initialLoginState)
  const [saving, setSaving] = useState(false)
  const [signedInApiKeys, setSignedInApiKeys] = useState<ReadonlySet<ApiKeyProvider>>(() => new Set())
  const [signedInSubscriptions, setSignedInSubscriptions] = useState<ReadonlySet<SubscriptionProvider>>(
    () => new Set(),
  )

  // Loaded in an effect, never during render, so the card stays pure. The
  // inspection is strictly read-only (see loadSignedInStatus), so a
  // keychain-only sign-in is recognized without moving anything between stores.
  useEffect(() => {
    let cancelled = false
    const loadKeychain = props.loadKeychain ?? tryLoadKeytar
    // Native fallback for when the keytar addon is absent. Only the
    // production default — no `loadKeychain` override — may reach the real
    // `getCredential`; a test that injects `loadKeychain` (even one
    // returning null) stays off the host Keychain unless it injects
    // `readCredential` itself.
    const readNativeCredential = props.readCredential ?? (props.loadKeychain === undefined ? getCredential : null)
    void (async () => {
      try {
        const status = await loadSignedInStatus(await loadKeychain(), readNativeCredential)
        if (cancelled) return
        setSignedInApiKeys(status.apiKeys)
        setSignedInSubscriptions(status.subscriptions)
      } catch {
        // Status is best-effort; the picker still works with empty sets.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [props.loadKeychain, props.readCredential])

  function dispatch(event: Parameters<typeof loginReducer>[1]): LoginState {
    const provider = signedInProvider(state)
    const next = loginReducer(state, event)
    setState(next)
    if (next.kind === 'closed') props.onComplete({ ok: false, message: 'cancelled' })
    if (next.kind === 'done') {
      const model = next.ok && provider ? resolveSignInDefaultModel(provider) : undefined
      props.onComplete({ ok: next.ok, message: next.message, model, provider: next.ok ? provider : undefined })
    }
    return next
  }

  async function saveApiKey(provider: ApiKeyProvider, key: string): Promise<void> {
    setSaving(true)
    try {
      const shim = await tryLoadKeytar()
      const credKey = apiKeyProviderToCredentialKey(provider) as ProviderKey
      await saveCredentialAsync(credKey, { apiKey: key }, undefined, shim)
      setSaving(false)
      dispatch({ type: 'success', message: `saved ${credKey} API key` })
    } catch (err) {
      setSaving(false)
      dispatch({ type: 'fail', error: err instanceof Error ? err.message : String(err) })
    }
  }

  useInput(
    (input, key) => {
      if (state.kind === 'done' || state.kind === 'closed') {
        // Terminal states own their own input.
        return
      }
      if (state.kind === 'subscriptionLogin') {
        // The mounted login card handles its own keys, cancel included.
        return
      }
      if (saving) return
      if (key.escape || (key.ctrl && input === 'c')) {
        const event = state.kind === 'top' ? { type: 'cancel' as const } : { type: 'back' as const }
        dispatch(event)
        return
      }
      if (state.kind === 'subscriptionPicker') {
        if (key.upArrow) {
          dispatch({ type: 'cursor-up' })
          return
        }
        if (key.downArrow) {
          dispatch({ type: 'cursor-down' })
          return
        }
        if (key.return) {
          dispatch({ type: 'select' })
          return
        }
        return
      }
      if (state.kind === 'thirdPartyPicker') {
        if (key.upArrow) {
          dispatch({ type: 'cursor-up' })
          return
        }
        if (key.downArrow) {
          dispatch({ type: 'cursor-down' })
          return
        }
        if (key.return) {
          const row = THIRD_PARTY_PROVIDERS[state.cursor]
          if (row) openInBrowser(row.docsUrl)
          dispatch({ type: 'select' })
          return
        }
        return
      }
      if (state.kind === 'apiKeyInput') {
        if (key.return) {
          if (state.buffer.trim().length > 0) void saveApiKey(state.provider, state.buffer.trim())
          return
        }
        if (key.backspace || key.delete) {
          dispatch({ type: 'set-buffer', buffer: state.buffer.slice(0, -1) })
          return
        }
        if (input && !key.ctrl && !key.meta) {
          dispatch({ type: 'set-buffer', buffer: state.buffer + input })
          return
        }
        return
      }
      if (key.upArrow) {
        dispatch({ type: 'cursor-up' })
        return
      }
      if (key.downArrow) {
        dispatch({ type: 'cursor-down' })
        return
      }
      if (key.return) {
        dispatch({ type: 'select' })
        return
      }
    },
    { isActive: true },
  )

  if (state.kind === 'subscriptionPicker') {
    return <SubscriptionPickerCard cursor={state.cursor} signedIn={signedInSubscriptions} />
  }

  if (state.kind === 'subscriptionLogin') {
    const onComplete = (result: { ok: boolean; message: string }): void => {
      dispatch(result.ok ? { type: 'success', message: result.message } : { type: 'fail', error: result.message })
    }
    if (state.provider === 'anthropic') return <AnthropicLoginCard onComplete={onComplete} />
    if (state.provider === 'codex') return <CodexLoginCard onComplete={onComplete} />
    return <AntigravityLoginCard onComplete={onComplete} />
  }

  if (state.kind === 'apiKeyPicker') {
    return <ApiKeyPickerCard cursor={state.cursor} signedIn={signedInApiKeys} />
  }

  if (state.kind === 'apiKeyInput') {
    return <ApiKeyInputCard provider={state.provider} buffer={state.buffer} error={state.error} saving={saving} />
  }

  if (state.kind === 'thirdPartyPicker') {
    return <ThirdPartyPickerCard cursor={state.cursor} />
  }

  // Top tier is the only renderable picker state in Slice 1; api-key + 3rd-party
  // transition straight to `done` and the parent dismisses the overlay.
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={THEME.brand} paddingX={1}>
      <Text color={THEME.brand} bold>
        Login
      </Text>
      <Text dimColor>Sign in to Orchentra and the model provider that powers it.</Text>
      <Box height={1} />
      {renderTop(state)}
      <Box height={1} />
      <Text dimColor>↑/↓ to move · Enter to select · Esc to cancel</Text>
    </Box>
  )
}

function SubscriptionPickerCard(props: {
  readonly cursor: number
  readonly signedIn: ReadonlySet<SubscriptionProvider>
}): React.ReactElement {
  const labelW = SUBSCRIPTION_PROVIDERS.reduce((m, r) => Math.max(m, r.label.length), 0)
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={THEME.brand} paddingX={1}>
      <Text color={THEME.brand} bold>
        Sign in with a subscription
      </Text>
      <Text dimColor>Use a plan you already pay for — no API key, no per-token billing.</Text>
      <Box height={1} />
      {SUBSCRIPTION_PROVIDERS.map((row, i) => {
        const active = i === props.cursor
        const stored = props.signedIn.has(row.provider)
        return (
          <Box key={row.provider} flexDirection="row">
            <Text color={active ? THEME.brand : undefined}>{active ? '❯ ' : '  '}</Text>
            <Text color={active ? THEME.brand : undefined} bold={active}>
              {row.label.padEnd(labelW, ' ')}
            </Text>
            <Text dimColor>{`  ${row.hint}`}</Text>
            {stored ? <Text color={THEME.brand}>{'  (signed in)'}</Text> : null}
          </Box>
        )
      })}
      <Box height={1} />
      <Text dimColor>↑/↓ to move · Enter to select · Esc to go back</Text>
    </Box>
  )
}

function renderTop(state: LoginState): React.ReactElement | null {
  if (state.kind !== 'top') return null
  const labelW = TOP_ROWS.reduce((m, r) => Math.max(m, r.label.length), 0)
  return (
    <Box flexDirection="column">
      {TOP_ROWS.map((row, i) => {
        const active = i === state.cursor
        return (
          <Box key={row.tier} flexDirection="row">
            <Text color={active ? THEME.brand : undefined}>{active ? '❯ ' : '  '}</Text>
            <Text color={active ? THEME.brand : undefined} bold={active}>
              {row.label.padEnd(labelW, ' ')}
            </Text>
            <Text dimColor>{`  ${row.hint}`}</Text>
          </Box>
        )
      })}
    </Box>
  )
}
