import type { SubscriptionUsage } from '@orchentra/cli-api'
import type { SessionControl } from '@orchentra/cli-core'
import type { UiSink } from './ui-output'

export interface SlashCommandSpec {
  name: string
  aliases: string[]
  summary: string
  argumentHint?: string
}

export interface CommandContext {
  cwd: string
  session: SessionControl & {
    getProviderName?: () => string
    getSubscriptionUsage?: () => SubscriptionUsage | undefined
  }
  /** Optional runtime turn hook for commands that need the repo-aware agent path. */
  runTurn?: (input: string) => Promise<void>
  /** Optional TUI hook that shows agent work as a live turn, so it can be interrupted and input queues. */
  withTurnLifecycle?: <T>(fn: () => Promise<T>) => Promise<T>
  /** Optional TUI hook used by /cd to refresh footer and suggestion context. */
  setCwd?: (cwd: string) => void
  /** Optional compact transcript context for commands that can infer omitted args. */
  getRecentTranscriptContext?: () => string | null
  /** Optional plaintext transcript snapshot for clipboard and diagnostics. */
  getTranscriptText?: () => string | null
  /**
   * Structured UI sink. Handlers should emit cards/notes/text here when
   * available; the TUI renders them as styled transcript rows. When absent
   * (e.g. one-shot CLI mode), handlers can fall back to stdout.
   */
  ui?: UiSink
}

export interface CommandHandler {
  spec: SlashCommandSpec
  execute(args: string[], ctx: CommandContext): Promise<boolean>
}

export class CommandRegistry {
  private handlers: Map<string, CommandHandler> = new Map()

  register(handler: CommandHandler): void {
    this.handlers.set(handler.spec.name, handler)
    for (const alias of handler.spec.aliases) {
      this.handlers.set(alias, handler)
    }
  }

  private groups = new Map<string, CommandHandler[]>()

  /** Replace one extension contribution group without overwriting built-ins or other owners. */
  replaceGroup(group: string, handlers: CommandHandler[]): string[] {
    for (const handler of this.groups.get(group) ?? []) {
      for (const name of [handler.spec.name, ...handler.spec.aliases]) {
        if (this.handlers.get(name) === handler) this.handlers.delete(name)
      }
    }
    const registered: CommandHandler[] = []
    const errors: string[] = []
    for (const handler of handlers) {
      const collision = [handler.spec.name, ...handler.spec.aliases].find((name) => this.handlers.has(name))
      if (collision) {
        errors.push(`/${handler.spec.name} conflicts with existing command /${collision}`)
        continue
      }
      this.register(handler)
      registered.push(handler)
    }
    this.groups.set(group, registered)
    return errors
  }

  resolve(input: string): { handler: CommandHandler; args: string[] } | null | Error {
    if (!input.startsWith('/')) return null
    const parts = input.trim().split(/\s+/)
    const commandPart = parts[0].slice(1)
    if (commandPart.length === 0) return null
    const handler = this.handlers.get(commandPart)
    if (!handler) return new Error(`unknown command: /${commandPart}`)
    return { handler, args: parts.slice(1) }
  }

  allSpecs(): SlashCommandSpec[] {
    const seen = new Set<string>()
    const specs: SlashCommandSpec[] = []
    for (const handler of Array.from(new Set(this.handlers.values()))) {
      if (!seen.has(handler.spec.name)) {
        specs.push(handler.spec)
        seen.add(handler.spec.name)
      }
    }
    return specs.sort((a, b) => a.name.localeCompare(b.name))
  }
}
