import { describe, expect, mock, test } from 'bun:test'
import React from 'react'
import { render } from 'ink-testing-library'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KEYCHAIN_SERVICE,
  loadCredentials,
  saveCredential,
  type KeychainShim,
  type ProviderKey,
  type StoredCredential,
} from '@orchentra/cli-api'
import * as cliApi from '@orchentra/cli-api'
import { LoginPickerCard } from '../../src/tui/components/LoginPickerCard'
import { ApiKeyPickerCard } from '../../src/tui/components/ApiKeyPickerCard'
import { ThirdPartyPickerCard } from '../../src/tui/components/ThirdPartyPickerCard'
import { API_KEY_PROVIDERS, THIRD_PARTY_PROVIDERS } from '../../src/login/state-machine'

// Stands in for the OS keychain: the picker must never reach the developer's own from a test.
function fakeKeychain(): KeychainShim & { entries: Map<string, string> } {
  const entries = new Map<string, string>()
  return {
    entries,
    getPassword: async (service, account) => entries.get(`${service}/${account}`) ?? null,
    setPassword: async (service, account, password) => {
      entries.set(`${service}/${account}`, password)
    },
    deletePassword: async (service, account) => entries.delete(`${service}/${account}`),
    findCredentials: async (service) =>
      [...entries]
        .filter(([key]) => key.startsWith(`${service}/`))
        .map(([key, password]) => ({ account: key.slice(service.length + 1), password })),
  }
}

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '')

function frameText(lastFrame: () => string | undefined): string {
  return stripAnsi(lastFrame() ?? '')
}

function findRowLine(out: string, label: string): string | undefined {
  return out.split('\n').find((l) => l.includes(label))
}

/**
 * The row's line, or a test failure when the row is missing — a negative
 * assertion against a missing row would pass without proving anything.
 */
function rowLine(out: string, label: string): string {
  const line = findRowLine(out, label)
  if (line === undefined) throw new Error(`no row containing ${JSON.stringify(label)} in frame:\n${out}`)
  return line
}

/**
 * Polls the latest frame until `predicate` holds. The signed-in status loads
 * asynchronously and a lone Escape keypress only fires on ink's flush timer,
 * so a fixed sleep either flakes on a slow machine or races the status load.
 */
async function waitForFrame(
  lastFrame: () => string | undefined,
  predicate: (out: string) => boolean,
): Promise<string> {
  const deadline = Date.now() + 2_000
  for (;;) {
    const out = frameText(lastFrame)
    if (predicate(out)) return out
    if (Date.now() > deadline) throw new Error(`timed out waiting for frame; last frame:\n${out}`)
    await Bun.sleep(5)
  }
}

/** Redirects the file credential store to a temp dir for the duration of fn. */
async function withTempConfigHome(fn: () => Promise<void>): Promise<void> {
  const previous = process.env.XDG_CONFIG_HOME
  const dir = mkdtempSync(join(tmpdir(), 'orchentra-login-picker-'))
  process.env.XDG_CONFIG_HOME = dir
  try {
    await fn()
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  }
}

// Captured at module load, before any mock.module call, so the mock factory
// can hand back the real exports.
const actualCliApi = { ...cliApi }

/**
 * Runs fn with `@orchentra/cli-api` replaced by its real exports plus the
 * given overrides, then restores the original module. Bun applies module
 * mocks process-wide through live bindings — including to modules imported
 * before the mock — so the restore must run even when fn throws, or later
 * tests in the same process would see the mock. Test files run sequentially
 * in one process, so the mock window never overlaps another file's tests.
 */
async function withMockedCliApi(overrides: Record<string, unknown>, fn: () => Promise<void>): Promise<void> {
  mock.module('@orchentra/cli-api', () => ({ ...actualCliApi, ...overrides }))
  try {
    await fn()
  } finally {
    mock.module('@orchentra/cli-api', () => actualCliApi)
  }
}

describe('LoginPickerCard', () => {
  test('renders two top-tier rows', () => {
    const { lastFrame, unmount } = render(
      <LoginPickerCard onComplete={() => {}} loadKeychain={async () => fakeKeychain()} />,
    )
    try {
      const out = frameText(lastFrame)
      expect(out).toContain('API key')
      expect(out).toContain('3rd-party')
    } finally {
      unmount()
    }
  })

  test('renders Login header and hint footer', () => {
    const { lastFrame, unmount } = render(
      <LoginPickerCard onComplete={() => {}} loadKeychain={async () => fakeKeychain()} />,
    )
    try {
      const out = frameText(lastFrame)
      expect(out).toContain('Login')
      expect(out.toLowerCase()).toContain('esc')
    } finally {
      unmount()
    }
  })

  test('OAuth-only credentials sign in the subscription rows, not the API-key rows', async () => {
    await withTempConfigHome(async () => {
      const keychain = fakeKeychain()
      // accessToken without apiKey: a subscription sign-in, not an API key.
      await keychain.setPassword(KEYCHAIN_SERVICE, 'anthropic', JSON.stringify({ accessToken: 'oauth-token' }))
      // The openai OAuth credential lives only in the file store, so the
      // file-first read path is covered too.
      saveCredential('openai', { accessToken: 'oauth-token' })
      const before = { file: loadCredentials(), keychain: [...keychain.entries] }
      const { lastFrame, stdin, unmount } = render(
        <LoginPickerCard onComplete={() => {}} loadKeychain={async () => keychain} />,
      )
      try {
        stdin.write('\r') // top tier cursor 0 -> subscription picker
        // The Claude badge appearing proves the async status load settled, so
        // the negative assertions below cannot race it.
        const subOut = await waitForFrame(
          lastFrame,
          (out) => findRowLine(out, 'Claude')?.includes('(signed in)') ?? false,
        )
        expect(rowLine(subOut, 'Claude')).toContain('(signed in)')
        expect(rowLine(subOut, 'ChatGPT')).toContain('(signed in)')
        expect(rowLine(subOut, 'Antigravity')).not.toContain('(signed in)')
        expect(rowLine(subOut, 'opencode Go')).not.toContain('(signed in)')

        stdin.write('\x1b') // back to the top tier (fires on ink's escape timer)
        await waitForFrame(lastFrame, (out) => out.includes('3rd-party'))
        stdin.write('\x1b[B') // top tier -> API key row
        await waitForFrame(lastFrame, (out) => findRowLine(out, 'API key')?.includes('❯') ?? false)
        stdin.write('\r') // open the API key picker
        // 'pay-per-token billing' appears only in the API-key picker frame — the
        // top tier's hint text also mentions 'Anthropic Console', so waiting on
        // a row label could capture a stale frame and pass vacuously.
        const apiOut = await waitForFrame(lastFrame, (out) => out.includes('pay-per-token billing'))
        // OAuth-only anthropic/openai credentials must NOT mark the API-key rows.
        expect(rowLine(apiOut, 'Anthropic Console')).not.toContain('(signed in)')
        expect(rowLine(apiOut, 'OpenAI')).not.toContain('(signed in)')
      } finally {
        unmount()
      }
      // Read-only inspection: neither store moved — in particular the
      // file-only openai credential was not migrated into the keychain.
      expect({ file: loadCredentials(), keychain: [...keychain.entries] }).toEqual(before)
    })
  })

  test('API key picker marks a keychain-only provider as signed in', async () => {
    await withTempConfigHome(async () => {
      // Empty credentials.json: the credential lives ONLY in the (mocked) keychain.
      const keychain = fakeKeychain()
      await keychain.setPassword(KEYCHAIN_SERVICE, 'openrouter', JSON.stringify({ apiKey: 'fake' }))
      const before = [...keychain.entries]
      const { lastFrame, stdin, unmount } = render(
        <LoginPickerCard onComplete={() => {}} loadKeychain={async () => keychain} />,
      )
      try {
        stdin.write('\x1b[B') // top tier -> API key row
        await waitForFrame(lastFrame, (out) => findRowLine(out, 'API key')?.includes('❯') ?? false)
        stdin.write('\r') // open the API key picker
        // The OpenRouter badge appearing proves the async status load settled.
        const out = await waitForFrame(
          lastFrame,
          (frame) => findRowLine(frame, 'OpenRouter')?.includes('(signed in)') ?? false,
        )
        expect(rowLine(out, 'OpenRouter')).toContain('(signed in)')
        // The xAI row must exist for the negative assertion to mean anything.
        expect(rowLine(out, 'xAI')).not.toContain('(signed in)')
        // Read-only listing: the keychain still holds exactly what it held before.
        expect([...keychain.entries]).toEqual(before)
      } finally {
        unmount()
      }
    })
  })

  test('native reader fallback signs in the subscription row when keytar is unavailable', async () => {
    await withTempConfigHome(async () => {
      // Shim null (keytar absent) plus a Keychain-only anthropic OAuth
      // credential, mocked through readCredential so the host Keychain is
      // never touched.
      const readCredential = (key: ProviderKey): StoredCredential | null =>
        key === 'anthropic' ? { accessToken: 'tok' } : null
      const { lastFrame, stdin, unmount } = render(
        <LoginPickerCard onComplete={() => {}} loadKeychain={async () => null} readCredential={readCredential} />,
      )
      try {
        stdin.write('\r') // top tier cursor 0 -> subscription picker
        // The Claude badge appearing proves the async status load settled,
        // so the negative assertions below cannot race it.
        const subOut = await waitForFrame(
          lastFrame,
          (out) => findRowLine(out, 'Claude')?.includes('(signed in)') ?? false,
        )
        expect(rowLine(subOut, 'Claude')).toContain('(signed in)')
        expect(rowLine(subOut, 'ChatGPT')).not.toContain('(signed in)')
        expect(rowLine(subOut, 'Antigravity')).not.toContain('(signed in)')
        expect(rowLine(subOut, 'opencode Go')).not.toContain('(signed in)')

        stdin.write('\x1b') // back to the top tier (fires on ink's escape timer)
        await waitForFrame(lastFrame, (out) => out.includes('3rd-party'))
        stdin.write('\x1b[B') // top tier -> API key row
        await waitForFrame(lastFrame, (out) => findRowLine(out, 'API key')?.includes('❯') ?? false)
        stdin.write('\r') // open the API key picker
        const apiOut = await waitForFrame(lastFrame, (out) => out.includes('pay-per-token billing'))
        // The OAuth-only anthropic credential must NOT mark the API-key row.
        expect(rowLine(apiOut, 'Anthropic Console')).not.toContain('(signed in)')
        expect(rowLine(apiOut, 'OpenAI')).not.toContain('(signed in)')
      } finally {
        unmount()
      }
      // Read-only inspection: the file store is untouched.
      expect(loadCredentials().providers).toEqual({})
    })
  })

  test('production default falls back to getCredential when keytar is absent', async () => {
    await withTempConfigHome(async () => {
      const getCredentialSpy = mock((key: ProviderKey): StoredCredential | null =>
        key === 'anthropic' ? { accessToken: 'tok' } : null,
      )
      await withMockedCliApi(
        // Host-independent production mode: no keytar addon, and the native
        // reader is the spy — the real Keychain is never touched.
        { tryLoadKeytar: async () => null, getCredential: getCredentialSpy },
        async () => {
          // No loadKeychain / readCredential props: the production default.
          const { lastFrame, stdin, unmount } = render(<LoginPickerCard onComplete={() => {}} />)
          try {
            stdin.write('\r') // top tier cursor 0 -> subscription picker
            const subOut = await waitForFrame(
              lastFrame,
              (out) => findRowLine(out, 'Claude')?.includes('(signed in)') ?? false,
            )
            expect(rowLine(subOut, 'Claude')).toContain('(signed in)')
            expect(rowLine(subOut, 'ChatGPT')).not.toContain('(signed in)')
            expect(getCredentialSpy).toHaveBeenCalledWith('anthropic')

            stdin.write('\x1b') // back to the top tier
            await waitForFrame(lastFrame, (out) => out.includes('3rd-party'))
            stdin.write('\x1b[B') // top tier -> API key row
            await waitForFrame(lastFrame, (out) => findRowLine(out, 'API key')?.includes('❯') ?? false)
            stdin.write('\r') // open the API key picker
            const apiOut = await waitForFrame(lastFrame, (out) => out.includes('pay-per-token billing'))
            // The OAuth-only anthropic credential must NOT mark the API-key row.
            expect(rowLine(apiOut, 'Anthropic Console')).not.toContain('(signed in)')
          } finally {
            unmount()
          }
        },
      )
    })
  })

  test('an injected loadKeychain returning null never reaches the real getCredential', async () => {
    await withTempConfigHome(async () => {
      // The same spy the production-default test above proves IS consulted in
      // production mode: if the picker wrongly reached the native reader
      // here, Claude would badge and the spy would record the call.
      const getCredentialSpy = mock((key: ProviderKey): StoredCredential | null =>
        key === 'anthropic' ? { accessToken: 'tok' } : null,
      )
      await withMockedCliApi({ getCredential: getCredentialSpy }, async () => {
        // A file-store credential gives the async status load a visible
        // settlement signal: the ChatGPT badge appears only once it settled,
        // so the negative assertions below cannot race it.
        saveCredential('openai', { accessToken: 'file-token' })
        const { lastFrame, stdin, unmount } = render(
          <LoginPickerCard onComplete={() => {}} loadKeychain={async () => null} />,
        )
        try {
          stdin.write('\r') // top tier cursor 0 -> subscription picker
          const out = await waitForFrame(
            lastFrame,
            (frame) => findRowLine(frame, 'ChatGPT')?.includes('(signed in)') ?? false,
          )
          expect(rowLine(out, 'ChatGPT')).toContain('(signed in)')
          expect(rowLine(out, 'Claude')).not.toContain('(signed in)')
          expect(getCredentialSpy).not.toHaveBeenCalled()
        } finally {
          unmount()
        }
      })
    })
  })
})

describe('ApiKeyPickerCard', () => {
  test('renders every provider in the registry', () => {
    const { lastFrame } = render(<ApiKeyPickerCard cursor={0} signedIn={new Set()} />)
    const out = lastFrame() ?? ''
    for (const row of API_KEY_PROVIDERS) expect(out).toContain(row.label)
  })
})

describe('ThirdPartyPickerCard', () => {
  test('renders every vendor with its docs URL', () => {
    const { lastFrame } = render(<ThirdPartyPickerCard cursor={0} />)
    const out = lastFrame() ?? ''
    for (const row of THIRD_PARTY_PROVIDERS) {
      expect(out).toContain(row.label)
      expect(out).toContain(row.docsUrl)
    }
  })
})
