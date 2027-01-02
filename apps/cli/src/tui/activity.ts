import type { TranscriptRow, TuiState } from './types'

/** What the agent is doing right now, as the running footer shows it. */
export interface Activity {
  readonly spinner: SpinnerName
  /** Null keeps the turn's rotating verb (plain thinking). */
  readonly label: string | null
}

// Frames from cli-kit, Copyright (c) 2026 Ben Gordon, MIT.
// See THIRD_PARTY_NOTICES.md. https://github.com/benjilx/cli-kit
const SPINNERS = {
  compacting: { interval: 200, frames: ['▏  ▕', ' ▏▕ ', ' ▐▌ ', ' ▏▕ '] },
  thinking: { interval: 200, frames: ['◌', '○', '◎', '◉', '◉', '◎', '○', '◌'] },
  answering: { interval: 100, frames: ['▁▃▅▇', '▃▅▇█', '▅▇█▇', '▇█▇▅', '█▇▅▃', '▇▅▃▁', '▅▃▁▃', '▃▁▃▅'] },
  searching: { interval: 100, frames: ['●···', '·●··', '··●·', '···●', '···●', '··●·', '·●··', '●···'] },
  reading: { interval: 200, frames: ['▬╍╍╍', '╍▬╍╍', '╍╍▬╍', '╍╍╍▬', '╍╍╍╍'] },
  writing: { interval: 200, frames: ['█   ', '▪█  ', '▪▪█ ', '▪▪▪█', '▪▪▪ ', '▪▪▪ ', '▪▪▪█', '▪▪▪█'] },
  installing: {
    interval: 100,
    frames: '▁▁▁▁ ▔▁▁▁ ▀▁▁▁ ▄▁▁▁ ▄▔▁▁ ▄▀▁▁ ▄▄▁▁ ▄▄▔▁ ▄▄▀▁ ▄▄▄▁ ▄▄▄▔ ▄▄▄▀ ▄▄▄▄ ▄▄▄▄ ▄▄▄▄ ▄▄▄▄'.split(' '),
  },
  compiling: { interval: 100, frames: ['▌  ▐', '▌  ▐', '▌  ▐', '▐  ▌', ' ▌▐ ', ' ▐▌ ', ' ▐▌ ', ' ▐▌ '] },
  testing: { interval: 200, frames: ['○○○○', '○○○○', '○●○○', '○●○●', '●●○●', '●●●●', '●●●●', '●●●●'] },
  planning: { interval: 100, frames: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] },
  connecting: { interval: 100, frames: ['●──○', '○•─○', '○─•○', '○──●', '○──●', '○─•○', '○•─○', '●──○'] },
  delegating: {
    interval: 100,
    frames: [' ●  ', ' ●  ', '•●• ', '●●● ', '○●● ', '●○● ', '●●○ ', '○●● ', '●○● ', '●●○ ', '●●● ', '•●• '],
  },
  callingTools: {
    interval: 100,
    frames: '▁▁▁▁ ▂▁▂▁ ▃▂▄▂ ▄▃▅▂ ▅▄▇▃ ▆▄█▄ ▇▅█▄ █▆█▅ █▇█▅ █▇█▆ ███▇ ███▇ ████ ████'.split(' '),
  },
  clicking: { interval: 200, frames: ['▶   ', ' ▶  ', '  ▶ ', '   ▶', '   ◉', '   ○', '   ◉', '    '] },
  remembering: { interval: 200, frames: ['●  □', ' ● □', '  ●□', '   ■', '   ■', '   □'] },
  askingToRun: { interval: 500, frames: ['y/n▌', 'y/n '] },
  waitingForYou: { interval: 500, frames: ['◉', '○'] },
} satisfies Record<string, { interval: number; frames: readonly string[] }>

export type SpinnerName = keyof typeof SPINNERS
export const SPINNER_NAMES = Object.keys(SPINNERS) as SpinnerName[]

/** Milliseconds per footer tick; every interval above is a multiple of it. */
export const SPINNER_TICK_MS = 100

/** The frame to draw at a tick, padded so the label beside it never shifts. */
export function spinnerFrameAt(name: SpinnerName, tick: number): string {
  const { interval, frames } = SPINNERS[name]
  return frames[Math.floor((tick * SPINNER_TICK_MS) / interval) % frames.length]!.padEnd(4)
}

const THINKING: Activity = { spinner: 'thinking', label: null }

const TOOLS: Readonly<Record<string, Activity>> = {
  read_file: { spinner: 'reading', label: 'Reading' },
  context_read: { spinner: 'reading', label: 'Reading' },
  context_list: { spinner: 'reading', label: 'Reading' },
  skill: { spinner: 'reading', label: 'Reading a skill' },
  git_diff: { spinner: 'reading', label: 'Reading git' },
  git_log: { spinner: 'reading', label: 'Reading git' },
  git_status: { spinner: 'reading', label: 'Reading git' },
  glob_search: { spinner: 'searching', label: 'Searching' },
  grep_search: { spinner: 'searching', label: 'Searching' },
  context_search: { spinner: 'searching', label: 'Searching' },
  web_search: { spinner: 'searching', label: 'Searching the web' },
  web_search_exa: { spinner: 'searching', label: 'Searching the web' },
  web_fetch: { spinner: 'connecting', label: 'Fetching' },
  web_crawl: { spinner: 'connecting', label: 'Fetching' },
  write_file: { spinner: 'writing', label: 'Writing' },
  edit_file: { spinner: 'writing', label: 'Editing' },
  apply_patch: { spinner: 'writing', label: 'Editing' },
  notebook_edit: { spinner: 'writing', label: 'Editing' },
  context_store: { spinner: 'remembering', label: 'Saving context' },
  diagnostics: { spinner: 'compiling', label: 'Checking the code' },
  todo_write: { spinner: 'planning', label: 'Planning' },
  enter_plan_mode: { spinner: 'planning', label: 'Planning' },
  exit_plan_mode: { spinner: 'planning', label: 'Planning' },
  agent: { spinner: 'delegating', label: 'Delegating' },
  browser_navigate: { spinner: 'connecting', label: 'Opening a page' },
  browser_act: { spinner: 'clicking', label: 'Using the page' },
  browser_snapshot: { spinner: 'reading', label: 'Reading the page' },
  browser_screenshot: { spinner: 'reading', label: 'Taking a screenshot' },
}

// Matched at the start of a command in a chain, so `cat test.ts` is not a test run.
const START = String.raw`(?:^|&&|\|\||;)\s*(?:(?:npx|bunx)\s+)?`
const PM = String.raw`(?:bun|npm|pnpm|yarn)`
const TEST = new RegExp(`${START}(?:${PM}(?: run)? test|(?:cargo|go|make) test|vitest|jest|pytest)\\b`)
const INSTALL = new RegExp(`${START}(?:${PM} (?:install|i|ci|add)|(?:pip3?|brew) install|cargo add)\\b`)
const BUILD = new RegExp(`${START}(?:${PM} run (?:build|typecheck)|(?:cargo|go) build|tsc|make)\\b`)

function bashActivity(input: string): Activity {
  let command = ''
  try {
    command = String((JSON.parse(input) as { command?: unknown }).command ?? '')
  } catch {
    // Arguments are still streaming in; the generic label is right until they parse.
  }
  if (TEST.test(command)) return { spinner: 'testing', label: 'Running tests' }
  if (INSTALL.test(command)) return { spinner: 'installing', label: 'Installing' }
  if (BUILD.test(command)) return { spinner: 'compiling', label: 'Building' }
  return { spinner: 'callingTools', label: 'Running a command' }
}

function toolActivity(name: string, input: string): Activity {
  if (name === 'bash') return bashActivity(input)
  if (Object.prototype.hasOwnProperty.call(TOOLS, name)) return TOOLS[name]!
  if (name.startsWith('github_')) return { spinner: 'connecting', label: 'Asking GitHub' }
  return { spinner: 'callingTools', label: 'Calling a tool' }
}

/** Derives the current activity from real UI state, never from a timer. */
export function activityFor(
  state: Pick<TuiState, 'transcript' | 'streamingRowId' | 'activeFlow'>,
  compacting = false,
): Activity {
  if (state.activeFlow?.kind === 'confirmation-prompt') return { spinner: 'askingToRun', label: 'Asking to run' }
  if (state.activeFlow?.kind === 'ask-user-prompt') return { spinner: 'waitingForYou', label: 'Waiting for you' }

  if (compacting) return { spinner: 'compacting', label: 'Compacting context' }

  const pending = pendingTools(state.transcript)
  if (pending.length > 0) {
    const all = pending.map((row) => toolActivity(row.name, row.input))
    if (all.every((a) => a.label === all[0]!.label)) return all[0]!
    return { spinner: 'callingTools', label: `Running ${pending.length} tools` }
  }

  const last = state.transcript[state.transcript.length - 1]
  if (last?.kind === 'assistant' && last.id === state.streamingRowId)
    return { spinner: 'answering', label: 'Answering' }
  return THINKING
}

type ToolCallRow = Extract<TranscriptRow, { kind: 'tool_call' }>

// Calls without a result yet. The model only speaks again once its tools have
// returned, so text or reasoning ends the search: a call abandoned by a retried
// stream cannot look busy for the rest of the turn.
function pendingTools(rows: readonly TranscriptRow[]): ToolCallRow[] {
  const finished = new Set<string>()
  const pending: ToolCallRow[] = []
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!
    if (row.kind === 'user' || row.kind === 'assistant' || row.kind === 'reasoning' || row.kind === 'done') break
    if (row.kind === 'tool_result' && row.toolUseId) finished.add(row.toolUseId)
    if (row.kind === 'tool_call' && !finished.has(row.toolUseId ?? row.id)) pending.unshift(row)
  }
  return pending
}
