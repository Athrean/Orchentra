import { EventEmitter } from 'node:events'
import { homedir } from 'node:os'
import React from 'react'
import { Box, render, Text, useApp, useStdout } from 'ink'
import type { PermissionMode } from '@orchentra/cli-core'
import { THEME } from '../tui/theme'
import { humanizeModelId } from '../model-catalog'
import { ORCA_POSES, ORCA_ROWS, ORCA_WIDTH, orcaCells } from './logo'

export interface BannerOptions {
  readonly cliName: string
  readonly cliVersion: string
  readonly model: string
  readonly permissionMode: PermissionMode
  readonly cwd: string
  readonly branch?: string
  readonly workspaceStatus?: string
  readonly sessionId?: string
  readonly sessionPath?: string
  readonly providerName?: string
  readonly effort?: string
}

/** VSCode and Cursor terminals need their own scrollback and glyph handling. */
export function isIdeTerminal(): boolean {
  const term = (process.env.TERM_PROGRAM ?? '').toLowerCase()
  return term === 'vscode' || term === 'cursor'
}

const GAP = 2
const TEXT_MIN_WIDTH = 24
export const MIN_ORCA_WIDTH = ORCA_WIDTH + GAP + 2 + TEXT_MIN_WIDTH
const INTRO_FRAMES = 16
const INTRO_FRAME_MS = 60

/**
 * The orca beside three lines of facts. `frame` plays the entrance; leaving it
 * out draws the orca at rest, which is what lands in scrollback.
 */
export function WelcomeBanner(props: BannerOptions & { readonly frame?: number }): React.ReactElement {
  const { stdout } = useStdout()
  const cols = Math.max(1, stdout?.columns ?? 80)
  const padding = cols > 2 ? 1 : 0
  const showOrca = cols >= MIN_ORCA_WIDTH
  const textWidth = cols - 2 * padding - (showOrca ? ORCA_WIDTH + GAP : 0)

  return (
    <Box paddingX={padding} paddingTop={1} width={cols}>
      {showOrca ? <Orca frame={props.frame ?? INTRO_FRAMES} /> : null}
      <Box flexDirection="column" width={textWidth} marginTop={showOrca ? 1 : 0}>
        <Text wrap="truncate-end">
          <Text bold>{capitalize(props.cliName)}</Text>
          <Text dimColor>{` v${props.cliVersion}`}</Text>
        </Text>
        <Text dimColor wrap="truncate-end">
          {modelLine(props, textWidth)}
        </Text>
        <Text dimColor wrap="truncate-middle">
          {prettyCwd(props.cwd)}
        </Text>
      </Box>
    </Box>
  )
}

function Orca({ frame }: { readonly frame: number }): React.ReactElement {
  const left = 1 - Math.min(1, frame / INTRO_FRAMES)
  // Ease out, so it glides to a stop instead of hitting a wall.
  const hidden = Math.round(ORCA_WIDTH * left ** 3)
  const pose = ORCA_POSES[left === 0 ? 0 : Math.floor(frame / 2) % 2]!
  return (
    <Box flexDirection="column" width={ORCA_WIDTH + GAP} height={ORCA_ROWS} flexShrink={0}>
      {orcaCells(pose).map((row, y) => (
        <Text key={y}>
          {row.slice(hidden).map((cell, x) => (
            <Text key={x} color={THEME.brand} backgroundColor={cell.patch ? 'white' : undefined}>
              {cell.glyph}
            </Text>
          ))}
        </Text>
      ))}
    </Box>
  )
}

/** Plays the entrance once, then reports that the banner can go to scrollback. */
export function BannerIntro({
  onDone,
  ...banner
}: BannerOptions & { readonly onDone: () => void }): React.ReactElement {
  const [frame, setFrame] = React.useState(0)
  React.useEffect(() => {
    const timer = setTimeout(() => (frame < INTRO_FRAMES ? setFrame(frame + 1) : onDone()), INTRO_FRAME_MS)
    return () => clearTimeout(timer)
  }, [frame, onDone])
  return <WelcomeBanner {...banner} frame={frame} />
}

function OneShotBanner(props: BannerOptions): React.ReactElement {
  const { exit } = useApp()
  React.useEffect(() => {
    const t = setTimeout(exit, 0)
    return () => clearTimeout(t)
  }, [exit])
  return <WelcomeBanner {...props} />
}

interface CapturedStdout {
  readonly stream: NodeJS.WriteStream
  readonly read: () => string
}

function createCapturedStdout(columns: number, rows: number): CapturedStdout {
  let buf = ''
  const stream = new EventEmitter() as unknown as NodeJS.WriteStream
  stream.write = ((chunk: string | Uint8Array) => {
    buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  }) as NodeJS.WriteStream['write']
  Object.defineProperties(stream, {
    isTTY: { value: true, configurable: true },
    columns: { value: columns, configurable: true },
    rows: { value: rows, configurable: true },
  })
  return { stream, read: () => buf }
}

/**
 * Render the welcome banner to a string without writing to stdout. Exposed
 * separately from {@link printWelcomeBanner} so the TUI can stash the frame
 * inside Ink's `fullStaticOutput`, ensuring resize-driven `clearTerminal`
 * writes re-emit the banner instead of leaving it scrolled away.
 */
export async function renderBannerFrame(opts: BannerOptions): Promise<string> {
  const cols = process.stdout.columns ?? 80
  const rows = process.stdout.rows ?? 40
  const captured = createCapturedStdout(cols, rows)

  const instance = render(<OneShotBanner {...opts} />, {
    stdout: captured.stream,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  await instance.waitUntilExit()

  // eslint-disable-next-line no-control-regex
  const frame = captured.read().replace(/\[\?(25|2026)[hl]/g, '')
  return frame.endsWith('\n') ? frame : `${frame}\n`
}

export async function printWelcomeBanner(opts: BannerOptions): Promise<void> {
  const frame = await renderBannerFrame(opts)
  process.stdout.write(frame)
}

export { useStdout }

function modelLine(props: BannerOptions, width: number): string {
  const provider = props.providerName ?? 'anthropic'
  const effort = props.effort ? ` · ${props.effort}` : ''
  const model = humanizeModelId(props.model).replace(/^(?:openai\/)?gpt-([\d.]+)-astra$/i, 'GPT-$1 Astra')
  const full = `${model} · ${provider === 'openai' ? 'OpenAI' : provider}${effort}`
  return Bun.stringWidth(full) <= width ? full : model + effort
}

function capitalize(value: string): string {
  if (value.length === 0) return value
  return value[0].toUpperCase() + value.slice(1)
}

function prettyCwd(cwd: string): string {
  const home = homedir()
  if (home && cwd === home) return '~'
  if (home && cwd.startsWith(`${home}/`)) return `~${cwd.slice(home.length)}`
  return cwd
}
