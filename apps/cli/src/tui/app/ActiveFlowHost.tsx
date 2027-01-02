import { randomUUID } from 'node:crypto'
import React from 'react'
import type { Dispatch } from 'react'
import type { LiveCli } from '../../live-cli'
import type { CommandRegistry } from '../../commands/builtin'
import { setActiveRepo, setDefaultModel, setStatuslineConfig, trustWorkspace } from '../../session-config'
import { loginProviderToSection, refreshModelCatalog } from '../../model-catalog-cache'
import type { StatuslineConfig } from '../../statusline'
import { AskUserPrompt } from '../components/AskUserPrompt'
import { CommandPalette, viewCommands, type ViewCommand } from '../components/CommandPalette'
import { ConfirmationPrompt } from '../components/ConfirmationPrompt'
import { EffortSlider } from '../components/EffortSlider'
import { LoginPickerCard } from '../components/LoginPickerCard'
import { ModelPickerCard } from '../components/ModelPickerCard'
import { PlanLevelSlider } from '../components/PlanLevelSlider'
import { RepoPickerCard } from '../components/RepoPickerCard'
import { StatuslineConfigCard } from '../components/StatuslineConfigCard'
import { ThemePicker } from '../components/ThemePicker'
import { TrustDialog } from '../components/TrustDialog'
import { loadActiveTheme, saveActiveTheme } from '../theme-registry'
import { setActiveTheme } from '../theme'
import type { ActiveFlowState, TuiAction, TuiState } from '../types'

export interface ActiveFlowHostProps {
  readonly flow: ActiveFlowState | null
  readonly cli: LiveCli
  readonly registry: CommandRegistry
  readonly dispatch: Dispatch<TuiAction>
  readonly getState: () => TuiState
  readonly exit: () => void
  readonly statuslineConfig: StatuslineConfig
  readonly onView?: (view: ViewCommand) => void
  readonly setStatuslineConfig: (config: StatuslineConfig) => void
}

/**
 * Interactive overlays that temporarily own keyboard input. Keeping them in
 * one host mirrors the TUI's mental model: the app shell renders transcript,
 * prompt, footer; this host renders whichever modal-like flow is active.
 */
export function ActiveFlowHost(props: ActiveFlowHostProps): React.ReactElement | null {
  const { flow, cli, dispatch, exit } = props
  if (flow === null) return null

  switch (flow.kind) {
    case 'trust-gate':
      return (
        <TrustDialog
          cwd={flow.cwd}
          onChoose={(choice) => {
            if (choice === 'trust') {
              trustWorkspace(flow.cwd)
              dispatch({ type: 'flow/end' })
              return
            }
            exit()
          }}
        />
      )
    case 'login-picker':
      return (
        <LoginPickerCard
          onComplete={(result) => {
            dispatch({ type: 'flow/end' })
            if (result.message === 'cancelled') return
            dispatch({
              type: 'transcript/push',
              row: result.ok
                ? { kind: 'system', id: randomUUID(), text: `${okGlyph()} ${result.message}`, tone: 'info' }
                : { kind: 'system', id: randomUUID(), text: result.message, tone: 'info' },
            })
            // Refresh the newly signed-in provider's model list in the background
            // so `/model` immediately reflects the latest models on that account.
            if (result.ok && result.provider) {
              const section = loginProviderToSection(result.provider)
              if (section) {
                const providers = section === 'opencode Go' ? ['opencode Go', 'opencode Zen'] : [section]
                void refreshModelCatalog({ providers, force: true }).catch(() => {})
              }
            }
            // Point the session at a model the account we just signed into can
            // actually serve. Without this the sign-in succeeds and the very
            // next prompt still goes to the previous provider.
            if (!result.model || result.model === cli.getModel()) return
            const resolved = trySetModel(cli, result.model, dispatch)
            if (resolved === null) return
            dispatch({ type: 'model/set', model: resolved })
            dispatch({
              type: 'transcript/push',
              row: {
                kind: 'system',
                id: randomUUID(),
                text: `${okGlyph()} model -> ${resolved} (session)`,
                tone: 'info',
              },
            })
          }}
        />
      )
    case 'confirmation-prompt':
      return (
        <ConfirmationPrompt
          request={flow.request}
          onChoose={(choice) => {
            dispatch({ type: 'flow/end' })
            flow.resolve(choice)
          }}
          onExplain={() => {
            const explainPrompt = `Explain this command before I run it: ${flow.request.commandLine}`
            dispatch({ type: 'flow/end' })
            flow.resolve('cancel')
            dispatch({ type: 'buffer/set', buffer: explainPrompt, cursor: explainPrompt.length })
          }}
        />
      )
    case 'ask-user-prompt':
      return (
        <AskUserPrompt
          request={flow.request}
          rawText={flow.rawText}
          onSubmit={(response) => {
            dispatch({ type: 'flow/end' })
            flow.resolve(response)
          }}
        />
      )
    case 'model-picker':
      return (
        <ModelPickerCard
          current={flow.current}
          effort={cli.getEffort?.()}
          onEffort={(effort) => {
            cli.setEffort?.(effort)
          }}
          onPick={(modelId, scope) => {
            dispatch({ type: 'flow/end' })
            const resolved = trySetModel(cli, modelId, dispatch)
            if (resolved === null) return
            if (scope === 'default') setDefaultModel(resolved)
            dispatch({ type: 'model/set', model: resolved })
            dispatch({
              type: 'transcript/push',
              row: {
                kind: 'system',
                id: randomUUID(),
                text:
                  scope === 'default'
                    ? `${okGlyph()} default model -> ${resolved}`
                    : `${okGlyph()} model -> ${resolved} (session)`,
                tone: 'info',
              },
            })
          }}
          onCancel={() => dispatch({ type: 'flow/end' })}
        />
      )
    case 'effort-picker':
      return (
        <EffortSlider
          current={flow.current}
          onPick={(effort) => {
            const set = cli.setEffort?.(effort) ?? effort
            dispatch({ type: 'flow/end' })
            dispatch({
              type: 'transcript/push',
              row: { kind: 'system', id: randomUUID(), text: `${okGlyph()} effort -> ${set}`, tone: 'info' },
            })
          }}
          onCancel={() => dispatch({ type: 'flow/end' })}
        />
      )
    case 'plan-level-picker':
      return (
        <PlanLevelSlider
          current={flow.current}
          onPick={(level) => {
            const set = cli.setPlanLevel?.(level) ?? level
            dispatch({ type: 'flow/end' })
            dispatch({
              type: 'transcript/push',
              row: { kind: 'system', id: randomUUID(), text: `${okGlyph()} plan depth -> ${set}`, tone: 'info' },
            })
          }}
          onCancel={() => dispatch({ type: 'flow/end' })}
        />
      )
    case 'repo-picker':
      return (
        <RepoPickerCard
          repos={flow.repos}
          current={flow.current}
          onPick={(fullName) => {
            setActiveRepo(fullName)
            dispatch({ type: 'flow/end' })
            dispatch({
              type: 'transcript/push',
              row: { kind: 'system', id: randomUUID(), text: `${okGlyph()} active repo -> ${fullName}`, tone: 'info' },
            })
          }}
          onCancel={() => dispatch({ type: 'flow/end' })}
        />
      )
    case 'theme-picker':
      return (
        <ThemePicker
          current={loadActiveTheme()}
          onPick={(name) => {
            saveActiveTheme(name)
            setActiveTheme(name)
            dispatch({ type: 'flow/end' })
            dispatch({
              type: 'transcript/push',
              row: { kind: 'system', id: randomUUID(), text: `${okGlyph()} theme -> ${name}`, tone: 'info' },
            })
          }}
          onCancel={() => dispatch({ type: 'flow/end' })}
        />
      )
    case 'command-palette':
      return (
        <CommandPalette
          views={!!props.onView}
          registry={props.registry}
          onPick={(command) => {
            const state = props.getState()
            const view = command.slice(1)
            if (props.onView && Object.keys(viewCommands).includes(view)) {
              dispatch({ type: 'flow/end' })
              return props.onView(view as ViewCommand)
            }
            if (command === '/theme') return dispatch({ type: 'flow/start', flow: { kind: 'theme-picker' } })
            if (command === '/model' && state.turn.state === 'idle') {
              return dispatch({ type: 'flow/start', flow: { kind: 'model-picker', current: state.model } })
            }
            const insert = `${command} `
            const next = state.buffer.slice(0, state.cursor) + insert + state.buffer.slice(state.cursor)
            dispatch({ type: 'flow/end' })
            dispatch({ type: 'buffer/set', buffer: next, cursor: state.cursor + insert.length })
          }}
          onCancel={() => dispatch({ type: 'flow/end' })}
        />
      )
    case 'statusline-config':
      return (
        <StatuslineConfigCard
          current={props.statuslineConfig}
          onSave={(config) => {
            setStatuslineConfig(config)
            props.setStatuslineConfig(config)
            dispatch({ type: 'flow/end' })
            dispatch({
              type: 'transcript/push',
              row: {
                kind: 'system',
                id: randomUUID(),
                text: `${okGlyph()} statusline updated (applied now, saved for future sessions)`,
                tone: 'info',
              },
            })
          }}
          onCancel={() => dispatch({ type: 'flow/end' })}
        />
      )
  }
}

/** Input handlers run inside Ink, where a throw would take down the TUI. Null means the model did not change. */
function trySetModel(cli: LiveCli, model: string, dispatch: Dispatch<TuiAction>): string | null {
  try {
    return cli.setModel(model)
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    dispatch({ type: 'transcript/push', row: { kind: 'system', id: randomUUID(), text, tone: 'warn' } })
    return null
  }
}

function okGlyph(): string {
  return '✓'
}
