import type {
  AskUser as ToolAskUser,
  AskUserHandler,
  AskUserRequest,
  ConversationDeps,
  PermissionMode,
  PolicyRule,
  RuntimeEvent,
} from '@orchentra/cli-core'
import { createHeadlessAskToolUser } from './headless-tool-prompt'
import { readLine } from './input'
import {
  Spinner,
  renderCompactNotice,
  renderCostWarning,
  renderErrorLine,
  renderLoopDetected,
  renderToolCall,
  renderToolOutputBudgeted,
  renderToolResult,
} from './renderer'

export type AskUserOverride = AskUserHandler
export type AskToolUserOverride = ToolAskUser
export type NotifyDenyOverride = (info: { toolName: string; inputJson: string; reason: string }) => Promise<void>
export type NotifyPolicyOverride = (info: { kind: 'allow' | 'deny' | 'ask'; rule: PolicyRule }) => Promise<void>

/** User-facing callbacks: a UI override when one is set, plain terminal I/O otherwise. */
export class TurnInteraction {
  readonly spinner = new Spinner()
  askUserOverride: AskUserOverride | null = null
  askToolUserOverride: AskToolUserOverride | null = null
  notifyDenyOverride: NotifyDenyOverride | null = null
  notifyPolicyOverride: NotifyPolicyOverride | null = null

  /** `owner` is the `this` that overrides are invoked with. */
  constructor(private readonly owner: { getPermissionMode(): PermissionMode }) {}

  /** Overrides are read per call, so a UI may attach or detach mid-turn. */
  turnCallbacks(
    sinkAttached: boolean,
  ): Pick<ConversationDeps, 'askUser' | 'enforcerAskUser' | 'enforcerNotifyDeny' | 'enforcerNotifyPolicy'> {
    const askUser: AskUserHandler = async (request) => {
      if (this.askUserOverride) return this.askUserOverride.call(this.owner, request)
      this.spinner.stop()
      try {
        return await askUserHeadless(request)
      } finally {
        if (!sinkAttached) this.spinner.start('Thinking...')
      }
    }

    const headlessAsk = createHeadlessAskToolUser({
      isTty: () => Boolean(process.stdin.isTTY),
      writePrompt: (text) => process.stdout.write(text),
      writeNotice: (text) => process.stderr.write(`\n${text}\n`),
      readLineRaw: async () => {
        const outcome = await readLine('')
        return outcome.type === 'submit' ? outcome.text : null
      },
    })

    const askToolUser: ToolAskUser = async (request) => {
      if (this.askToolUserOverride) return this.askToolUserOverride.call(this.owner, request)
      this.spinner.stop()
      const choice = await headlessAsk(request)
      if (!sinkAttached) this.spinner.start('Thinking...')
      return choice
    }

    return {
      askUser,
      enforcerAskUser: askToolUser,
      enforcerNotifyDeny: async (info) => {
        if (this.notifyDenyOverride) {
          // The enforcer returns the reason in the tool error without a UI acknowledgment.
          if (this.owner.getPermissionMode() === 'allow') return
          return this.notifyDenyOverride.call(this.owner, info)
        }
        process.stderr.write(`\nBlocked ${info.toolName}: ${info.reason}\n`)
      },
      enforcerNotifyPolicy: async (info) => {
        if (this.notifyPolicyOverride) return this.notifyPolicyOverride.call(this.owner, info)
        const verb = info.kind === 'allow' ? 'auto-allowed' : 'denied'
        process.stderr.write(`\n${verb} by policy: ${info.rule.tool} ${info.rule.pattern}\n`)
      },
    }
  }
}

/** Print a runtime event to stdout when no UI sink is attached. */
export function printEvent(event: RuntimeEvent): void {
  switch (event.kind) {
    case 'text':
      process.stdout.write(event.delta)
      break
    case 'tool_use':
      process.stdout.write('\n' + renderToolCall(event.call.name, event.call.input) + '\n')
      break
    case 'tool_result':
      process.stdout.write(renderToolResult(event.result.content, event.result.isError) + '\n')
      break
    case 'compacted':
      process.stdout.write(renderCompactNotice(event.droppedMessageCount, event.tokensSaved) + '\n')
      break
    case 'tool_output_budgeted':
      process.stdout.write(renderToolOutputBudgeted(event.droppedChars, event.keptChars) + '\n')
      break
    case 'cost_warning':
      process.stdout.write(renderCostWarning(event.costUsd, event.thresholdUsd, event.limitUsd) + '\n')
      break
    case 'loop_detected':
      process.stdout.write(renderLoopDetected(event.toolName, event.count) + '\n')
      break
    case 'error':
      if (!event.retryable) {
        process.stdout.write(renderErrorLine(event.message) + '\n')
      }
      break
  }
}

async function askUserHeadless(request: string | AskUserRequest): Promise<string> {
  if (typeof request === 'string') {
    process.stdout.write(`\n${request}\n`)
    const outcome = await readLine('> ')
    return outcome.type === 'submit' ? outcome.text : ''
  }

  process.stdout.write(`\n${request.question}\n`)
  const options = request.options ?? []
  if (options.length === 0) {
    const outcome = await readLine('> ')
    return outcome.type === 'submit' ? outcome.text : ''
  }

  const allowOther = request.allowOther !== false
  options.forEach((option, index) => {
    process.stdout.write(`${index + 1}. ${option.label}\n`)
    if (option.description) process.stdout.write(`   ${option.description}\n`)
  })
  if (allowOther) process.stdout.write(`${options.length + 1}. Other\n`)

  const outcome = await readLine('> ')
  if (outcome.type !== 'submit') return cancelledAskUserResponse(request)
  const text = outcome.text.trim()
  if (text.length === 0) return cancelledAskUserResponse(request)

  if (request.multiSelect === true) {
    const indexes: number[] = []
    let other: string | undefined
    const otherTokens: string[] = []
    for (const token of text.split(/[\s,]+/).filter(Boolean)) {
      const numeric = Number(token)
      if (Number.isInteger(numeric) && numeric >= 1 && numeric <= options.length) {
        indexes.push(numeric - 1)
      } else if (allowOther && numeric === options.length + 1) {
        other = await readOtherLine()
      } else if (allowOther) {
        otherTokens.push(token)
      }
    }
    if (!other && otherTokens.length > 0) other = otherTokens.join(' ')
    return askUserResponse(request, uniqueIndexes(indexes), other)
  }

  const numeric = Number(text)
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= options.length) {
    return askUserResponse(request, [numeric - 1])
  }
  if (allowOther && numeric === options.length + 1) {
    return askUserResponse(request, [], await readOtherLine())
  }
  if (allowOther) return askUserResponse(request, [], text)
  return cancelledAskUserResponse(request)
}

async function readOtherLine(): Promise<string> {
  const outcome = await readLine('Other> ')
  return outcome.type === 'submit' ? outcome.text.trim() : ''
}

function askUserResponse(request: AskUserRequest, indexes: readonly number[], other?: string): string {
  const options = request.options ?? []
  return JSON.stringify({
    question: request.question,
    multiSelect: request.multiSelect === true,
    selectedOptions: indexes.map((index) => {
      const option = options[index]!
      return option.id ? { index, id: option.id, label: option.label } : { index, label: option.label }
    }),
    ...(other && other.length > 0 ? { other } : {}),
  })
}

function cancelledAskUserResponse(request: AskUserRequest): string {
  return JSON.stringify({ question: request.question, cancelled: true })
}

function uniqueIndexes(indexes: readonly number[]): readonly number[] {
  return Array.from(new Set(indexes)).sort((a, b) => a - b)
}

// Defensive stringifier for unknown thrown values. Plain `String(err)` on an
// object literal produces "[object Object]" — useless to the user. Errors with
// a `.message` field surface that; otherwise we fall back to JSON.
export function formatThrown(err: unknown): string {
  if (err instanceof Error) return err.message
  if (err && typeof err === 'object' && 'message' in err) {
    const m = (err as { message?: unknown }).message
    if (typeof m === 'string' && m.length > 0) return m
  }
  if (typeof err === 'string') return err
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}
