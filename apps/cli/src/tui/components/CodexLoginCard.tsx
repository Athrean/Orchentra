import React, { useEffect, useRef, useState } from 'react'
import { Box, Text, useInput } from 'ink'
import { importCodexCliAuth, loginCodex } from '@orchentra/cli-api'
import { THEME } from '../theme'
import { SPINNER } from '../figures'
import { pickShimmer, useShimmer } from '../hooks/use-shimmer'
import { openInBrowser, useFlashThenComplete, type LoginCardResult } from './login-shared'

export interface CodexLoginCardProps {
  readonly onComplete: (result: LoginCardResult) => void
}

type Phase = { kind: 'waiting' } | ({ kind: 'done' } & LoginCardResult)

export function CodexLoginCard(props: CodexLoginCardProps): React.ReactElement {
  const [phase, setPhase] = useState<Phase>({ kind: 'waiting' })
  const [authUrl, setAuthUrl] = useState<string | null>(null)
  const completedRef = useRef(false)
  const startedRef = useRef(false)

  // Kick off the flow once. Codex OAuth is loopback — the browser redirect
  // returns to a localhost server automatically, so there's no code to paste.
  useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true

    // Zero-friction: reuse an existing official `codex login` if present.
    const imported = importCodexCliAuth()
    if (imported) {
      finish({ ok: true, message: 'Imported existing Codex CLI login' })
      return
    }

    void loginCodex({
      onAuthUrl: (url) => {
        setAuthUrl(url)
        openInBrowser(url)
      },
    })
      .then((r) => {
        const who = r.email ? ` (${r.email}${r.planType ? `, ${r.planType}` : ''})` : ''
        const next = r.mode === 'chatgpt' ? ' — run /model gpt-5.5 to use it' : ''
        finish({ ok: true, message: `Connected to OpenAI via ChatGPT${who}${next}`, path: r.persistedPath })
      })
      .catch((err: unknown) => {
        finish({ ok: false, message: err instanceof Error ? err.message : String(err) })
      })
  }, [])

  const spinner = pickShimmer(SPINNER, useShimmer({ active: phase.kind !== 'done', intervalMs: 100 }))
  useFlashThenComplete(phase.kind === 'done' ? phase : null, props.onComplete)

  function finish(result: LoginCardResult): void {
    if (completedRef.current) return
    completedRef.current = true
    setPhase({ kind: 'done', ...result })
  }

  useInput(
    (input, key) => {
      if (phase.kind === 'done') {
        if (key.return || key.escape) props.onComplete({ ok: phase.ok, message: phase.message })
        return
      }
      if (input === 'q' || key.escape || (key.ctrl && input === 'c')) {
        // The loopback server closes on its own timeout; we just stop waiting.
        completedRef.current = true
        props.onComplete({ ok: false, message: 'cancelled' })
      }
    },
    { isActive: true },
  )

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={THEME.brand} paddingX={1}>
      <Text color={THEME.brand} bold>
        Sign in with ChatGPT Plus / Pro
      </Text>
      <Box height={1} />
      {renderPhase(phase, spinner, authUrl)}
      <Box height={1} />
      <Text dimColor>
        {phase.kind === 'done' ? (phase.ok ? 'Press Enter to continue' : 'Press Enter to dismiss') : '[q] cancel'}
      </Text>
    </Box>
  )
}

function renderPhase(phase: Phase, spinner: string, authUrl: string | null): React.ReactElement {
  if (phase.kind === 'done') {
    return (
      <Text>
        <Text color={phase.ok ? THEME.brand : THEME.danger}>{phase.ok ? '✓' : '✗'}</Text>{' '}
        <Text color={phase.ok ? THEME.brand : THEME.danger}>{phase.message}</Text>
      </Text>
    )
  }
  return (
    <Box flexDirection="column">
      <Text>
        <Text color={THEME.accent}>{spinner}</Text>{' '}
        {authUrl ? 'Approve access in the browser…' : 'Opening browser to ChatGPT…'}
      </Text>
      <Text dimColor>We&apos;ll detect the redirect automatically — no code to paste.</Text>
      {authUrl ? <Text dimColor>{`If the browser didn't open: ${authUrl}`}</Text> : null}
    </Box>
  )
}
