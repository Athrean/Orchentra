import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { authStateHint } from '../src/commands/auth-state'
import { AuthStatusCommand } from '../src/commands/builtin/auth-status'
import { LogoutCommand } from '../src/commands/builtin/logout'
import type { CommandContext } from '../src/commands/registry'
import { LOGIN_PROVIDERS, runAuthStatus, runLogin, runLogout, type LoginIo } from '../src/commands/run-auth'
import {
  getCredential,
  KEYCHAIN_SERVICE,
  loadCredentials,
  saveCredential,
  type KeychainShim,
  type ProviderKey,
} from '@orchentra/cli-api'

function fakeIo(overrides: Partial<LoginIo> = {}): {
  io: LoginIo
  output: string[]
  errors: string[]
  saves: Array<{ provider: ProviderKey; apiKey: string }>
  offered: ProviderKey[]
} {
  const output: string[] = []
  const errors: string[] = []
  const saves: Array<{ provider: ProviderKey; apiKey: string }> = []
  const offered: ProviderKey[] = []
  const pickProvider = overrides.pickProvider ?? (async () => null)
  return {
    output,
    errors,
    saves,
    offered,
    io: {
      canPrompt: true,
      promptApiKey: async () => null,
      promptCode: async () => null,
      openBrowser: async () => {},
      saveApiKey: async (provider, apiKey) => {
        saves.push({ provider, apiKey })
      },
      out: (message) => output.push(message),
      error: (message) => errors.push(message),
      ...overrides,
      // Recorded after the spread so an override's own assertions still run.
      pickProvider: async (options) => {
        offered.push(...options.map((option) => option.value))
        return pickProvider(options)
      },
    },
  }
}

// Stands in for the OS keychain: logout must never reach the developer's own from a test.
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

describe('runLogin', () => {
  test('saves an inline API key through shared service', async () => {
    const state = fakeIo({ apiKey: 'sk-test' })

    expect(await runLogin('openai', state.io)).toBe(true)
    expect(state.saves).toEqual([{ provider: 'openai', apiKey: 'sk-test' }])
    expect(state.output).toEqual(['✓ saved openai API key'])
  })

  test('uses provider picker when provider is omitted', async () => {
    const state = fakeIo({
      pickProvider: async (options) => {
        expect(options.map((option) => option.value)).toContain('github')
        return 'xai'
      },
      promptApiKey: async () => 'picked-key',
    })

    expect(await runLogin(undefined, state.io)).toBe(true)
    expect(state.saves).toEqual([{ provider: 'xai', apiKey: 'picked-key' }])
  })

  test('offers the subscription providers alongside the key-only ones', async () => {
    const state = fakeIo({ pickProvider: async () => null })

    expect(await runLogin(undefined, state.io)).toBe(true)
    expect(state.offered).toContain('anthropic')
    expect(state.offered).toContain('openai')
    expect(state.offered).toContain('antigravity')
    expect(state.offered).toContain('zen')
  })

  test('--api-key takes the key path for a provider that also has a browser flow', async () => {
    // `openai` and `anthropic` mean "sign in with the subscription" on their
    // own; an explicit key has to win, or a console user can never store one.
    const state = fakeIo({ apiKey: 'sk-console' })

    expect(await runLogin('openai', state.io)).toBe(true)
    expect(state.saves).toEqual([{ provider: 'openai', apiKey: 'sk-console' }])
  })

  test('signs in to OpenRouter with an inline or a pasted key', async () => {
    const inline = fakeIo({ apiKey: 'sk-or-inline' })
    expect(await runLogin('openrouter', inline.io)).toBe(true)
    expect(inline.saves).toEqual([{ provider: 'openrouter', apiKey: 'sk-or-inline' }])

    const pasted = fakeIo({ promptApiKey: async () => 'sk-or-pasted' })
    expect(await runLogin('openrouter', pasted.io)).toBe(true)
    expect(pasted.saves).toEqual([{ provider: 'openrouter', apiKey: 'sk-or-pasted' }])

    const tui = fakeIo({ canPrompt: false })
    expect(await runLogin('openrouter', tui.io)).toBe(true)
    expect(tui.output).toEqual(['Run in a fresh terminal: orchentra login openrouter --api-key <key>'])
  })

  test('gives TUI a shell command for terminal-bound OAuth', async () => {
    const state = fakeIo({ canPrompt: false })

    expect(await runLogin('github', state.io)).toBe(true)
    expect(state.output).toEqual(['Run in a fresh terminal: orchentra login github'])
  })

  test('rejects unsupported providers', async () => {
    const state = fakeIo()

    expect(await runLogin('orchentra', state.io)).toBe(false)
    expect(state.errors.join('\n')).toContain('unknown provider: orchentra')
  })
})

test('/logout removes the stored key of every provider that login accepts', async () => {
  const previous = process.env.XDG_CONFIG_HOME
  const dir = mkdtempSync(join(tmpdir(), 'orchentra-logout-'))
  process.env.XDG_CONFIG_HOME = dir
  const stdout = spyOn(process.stdout, 'write').mockImplementation(() => true)
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    for (const provider of LOGIN_PROVIDERS) {
      saveCredential(provider, { apiKey: 'fake' })
      await new LogoutCommand(async () => fakeKeychain()).execute([provider], {} as CommandContext)
    }
    expect(LOGIN_PROVIDERS.filter((provider) => getCredential(provider))).toEqual([])
  } finally {
    stdout.mockRestore()
    stderr.mockRestore()
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const [surface, logout] of [
  ['orchentra logout', (keychain: KeychainShim) => runLogout('openrouter', async () => keychain)],
  [
    '/logout',
    (keychain: KeychainShim) => new LogoutCommand(async () => keychain).execute(['openrouter'], {} as CommandContext),
  ],
] as const) {
  test(`${surface} clears OpenRouter from the keychain and the file`, async () => {
    const previous = process.env.XDG_CONFIG_HOME
    const dir = mkdtempSync(join(tmpdir(), 'orchentra-logout-keychain-'))
    process.env.XDG_CONFIG_HOME = dir
    let output = ''
    const stdout = spyOn(process.stdout, 'write').mockImplementation((text) => {
      output += String(text)
      return true
    })
    try {
      const keychain = fakeKeychain()
      const stored = JSON.stringify({ apiKey: 'fake' })

      saveCredential('openrouter', { apiKey: 'fake' })
      await keychain.setPassword(KEYCHAIN_SERVICE, 'openrouter', stored)
      await logout(keychain)
      expect(getCredential('openrouter')).toBeNull()
      expect([...keychain.entries]).toEqual([])

      // A keychain-only sign-in still counts as something to clear.
      await keychain.setPassword(KEYCHAIN_SERVICE, 'openrouter', stored)
      output = ''
      await logout(keychain)
      expect([...keychain.entries]).toEqual([])
      expect(output).toContain('cleared stored credentials for openrouter')
    } finally {
      stdout.mockRestore()
      if (previous === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

test('bare /logout offers and clears a keychain-only sign-in', async () => {
  const previous = process.env.XDG_CONFIG_HOME
  const dir = mkdtempSync(join(tmpdir(), 'orchentra-logout-picker-'))
  process.env.XDG_CONFIG_HOME = dir
  const tty = { isTTY: process.stdin.isTTY, setRawMode: process.stdin.setRawMode }
  process.stdin.isTTY = true
  process.stdin.setRawMode = () => process.stdin
  const stdin = (['resume', 'pause', 'setEncoding'] as const).map((method) =>
    spyOn(process.stdin, method).mockImplementation(() => process.stdin),
  )
  let output = ''
  const stdout = spyOn(process.stdout, 'write').mockImplementation((text) => {
    output += String(text)
    // Press Enter once the picker is drawn; its key listener attaches right after.
    if (String(text).includes('Choose a provider')) queueMicrotask(() => process.stdin.emit('data', '\r'))
    return true
  })
  try {
    const keychain = fakeKeychain()
    await keychain.setPassword(KEYCHAIN_SERVICE, 'openrouter', JSON.stringify({ apiKey: 'fake' }))
    await new LogoutCommand(async () => keychain).execute([], {} as CommandContext)
    expect(output).toContain('OpenRouter')
    expect(output).toContain('cleared stored credentials for openrouter')
    expect([...keychain.entries]).toEqual([])
  } finally {
    stdout.mockRestore()
    for (const spy of stdin) spy.mockRestore()
    process.stdin.isTTY = tty.isTTY
    process.stdin.setRawMode = tty.setRawMode
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bare /logout labels a keychain-only sign-in as stored, not "not signed in"', async () => {
  const variables = ['XDG_CONFIG_HOME', 'OPENROUTER_API_KEY'] as const
  const previous = variables.map((name) => [name, process.env[name]] as const)
  for (const name of variables) delete process.env[name]
  const dir = mkdtempSync(join(tmpdir(), 'orchentra-logout-hint-'))
  process.env.XDG_CONFIG_HOME = dir
  const tty = { isTTY: process.stdin.isTTY, setRawMode: process.stdin.setRawMode }
  process.stdin.isTTY = true
  process.stdin.setRawMode = () => process.stdin
  const stdin = (['resume', 'pause', 'setEncoding'] as const).map((method) =>
    spyOn(process.stdin, method).mockImplementation(() => process.stdin),
  )
  let output = ''
  const stdout = spyOn(process.stdout, 'write').mockImplementation((text) => {
    output += String(text)
    // Cancel once the picker is drawn so the listing is observed read-only.
    if (String(text).includes('Choose a provider')) queueMicrotask(() => process.stdin.emit('data', '\x1b'))
    return true
  })
  try {
    const keychain = fakeKeychain()
    await keychain.setPassword(KEYCHAIN_SERVICE, 'openrouter', JSON.stringify({ apiKey: 'fake' }))
    const before = { file: loadCredentials(), keychain: [...keychain.entries] }

    await new LogoutCommand(async () => keychain).execute([], {} as CommandContext)

    expect(output).toContain('OpenRouter')
    expect(output).toContain('stored (api-key)')
    expect(output).not.toContain('not signed in')
    // Read-only listing: neither store moved.
    expect({ file: loadCredentials(), keychain: [...keychain.entries] }).toEqual(before)
  } finally {
    stdout.mockRestore()
    for (const spy of stdin) spy.mockRestore()
    process.stdin.isTTY = tty.isTTY
    process.stdin.setRawMode = tty.setRawMode
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bare /logout listing does not migrate a file-only credential into the keychain', async () => {
  const variables = ['XDG_CONFIG_HOME', 'XAI_API_KEY'] as const
  const previous = variables.map((name) => [name, process.env[name]] as const)
  for (const name of variables) delete process.env[name]
  const dir = mkdtempSync(join(tmpdir(), 'orchentra-logout-no-migrate-'))
  process.env.XDG_CONFIG_HOME = dir
  const tty = { isTTY: process.stdin.isTTY, setRawMode: process.stdin.setRawMode }
  process.stdin.isTTY = true
  process.stdin.setRawMode = () => process.stdin
  const stdin = (['resume', 'pause', 'setEncoding'] as const).map((method) =>
    spyOn(process.stdin, method).mockImplementation(() => process.stdin),
  )
  let output = ''
  const stdout = spyOn(process.stdout, 'write').mockImplementation((text) => {
    output += String(text)
    if (String(text).includes('Choose a provider')) queueMicrotask(() => process.stdin.emit('data', '\x1b'))
    return true
  })
  try {
    const keychain = fakeKeychain()
    saveCredential('xai', { apiKey: 'fake' })
    const before = { file: loadCredentials(), keychain: [...keychain.entries] }

    await new LogoutCommand(async () => keychain).execute([], {} as CommandContext)

    expect(output).toContain('stored (api-key)')
    // Status listing must not move the file credential into the keychain.
    expect({ file: loadCredentials(), keychain: [...keychain.entries] }).toEqual(before)
    expect([...keychain.entries]).toEqual([])
  } finally {
    stdout.mockRestore()
    for (const spy of stdin) spy.mockRestore()
    process.stdin.isTTY = tty.isTTY
    process.stdin.setRawMode = tty.setRawMode
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const [surface, status] of [
  ['orchentra auth status', (keychain: KeychainShim) => runAuthStatus(async () => keychain)],
  ['/auth', (keychain: KeychainShim) => new AuthStatusCommand(async () => keychain).execute([], {} as CommandContext)],
] as const) {
  test(`${surface} lists keychain-only sign-ins and leaves both stores alone`, async () => {
    const variables = ['XDG_CONFIG_HOME', 'OPENROUTER_API_KEY', 'XAI_API_KEY', 'ZEN_API_KEY'] as const
    const previous = variables.map((name) => [name, process.env[name]] as const)
    for (const name of variables) delete process.env[name]
    const dir = mkdtempSync(join(tmpdir(), 'orchentra-status-keychain-'))
    process.env.XDG_CONFIG_HOME = dir
    let output = ''
    const stdout = spyOn(process.stdout, 'write').mockImplementation((text) => {
      output += String(text)
      return true
    })
    try {
      const keychain = fakeKeychain()
      await keychain.setPassword(KEYCHAIN_SERVICE, 'openrouter', JSON.stringify({ apiKey: 'fake-secret' }))
      saveCredential('xai', { apiKey: 'fake-secret' })
      const before = { file: loadCredentials(), keychain: [...keychain.entries] }

      await status(keychain)

      expect(output).toMatch(/openrouter +stored \(api-key\)\n/)
      expect(output).toMatch(/xai +stored \(api-key\)\n/)
      expect(output).toMatch(/zen +not signed in\n/)
      expect(output).not.toContain('fake-secret')
      expect({ file: loadCredentials(), keychain: [...keychain.entries] }).toEqual(before)

      // A sign-in that lands in the file while the keychain lookup is in flight stays there.
      keychain.entries.clear()
      output = ''
      const lookup = keychain.getPassword
      keychain.getPassword = async (service, account) => {
        const found = await lookup(service, account)
        if (account === 'openrouter') saveCredential('openrouter', { apiKey: 'fake-secret' })
        return found
      }
      await status(keychain)
      expect(output).toMatch(/openrouter +stored \(api-key\)\n/)
      expect([...keychain.entries]).toEqual([])
      expect(loadCredentials().providers.openrouter).toEqual({ apiKey: 'fake-secret' })
    } finally {
      stdout.mockRestore()
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

for (const [provider, variable] of [
  ['openrouter', 'OPENROUTER_API_KEY'],
  ['zen', 'ZEN_API_KEY'],
] as const) {
  test(`whoami and the login picker report ${variable}`, async () => {
    const previous = { key: process.env[variable], config: process.env.XDG_CONFIG_HOME }
    process.env[variable] = 'fake'
    // Skips the developer's own keychain; nothing is written here.
    process.env.XDG_CONFIG_HOME = join(tmpdir(), 'orchentra-whoami-unused')
    let output = ''
    const stdout = spyOn(process.stdout, 'write').mockImplementation((text) => {
      output += String(text)
      return true
    })
    try {
      await runAuthStatus(async () => null)
      expect(output).toMatch(new RegExp(`${provider} +env:${variable}\\n`))
      expect(authStateHint(provider)).toBe(`env:${variable}`)
    } finally {
      stdout.mockRestore()
      if (previous.key === undefined) delete process.env[variable]
      else process.env[variable] = previous.key
      if (previous.config === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previous.config
    }
  })
}
