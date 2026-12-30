import {
  requiredModeForLevel,
  validateToolArgs,
  type ToolRegistry,
  type ToolDefinition,
  type ToolContext,
  type ToolResult,
  type ProviderToolSchema,
  type PermissionMode,
  type ToolSchedulingMetadata,
  normalizeToolScheduling,
} from '@orchentra/cli-core'
import { bashTool } from './tools/bash-tool'
import { ptyTool } from './tools/pty-tool'
import { fileReadTool } from './tools/file-read-tool'
import { fileWriteTool } from './tools/file-write-tool'
import { fileEditTool } from './tools/file-edit-tool'
import { filePatchTool } from './tools/file-patch-tool'
import { globTool } from './tools/glob-tool'
import { grepTool } from './tools/grep-tool'
import { diagnosticsTool } from './tools/diagnostics-tool'
import { webFetchTool, webSearchTool, webCrawlTool } from './web/tools'
import { askUserTool } from './tools/ask-user-tool'
import { todoWriteTool } from './tools/todo-write-tool'
import { agentTool } from './tools/agent-tool'
import { agentControlTool } from './tools/subagent-lifecycle'
import { notebookEditTool } from './tools/notebook-edit-tool'
import { enterPlanModeTool, exitPlanModeTool } from './tools/plan-mode-tool'
import { githubListIssuesTool, githubGetIssueTool } from './github/issues'
import { githubListPullsTool, githubGetPullTool } from './github/pulls'
import { githubSearchIssuesTool } from './github/search'
import { gitStatusTool, gitDiffTool, gitLogTool } from './tools/git-tools'
import { browserTools } from './tools/browser-tools'

const BUILTIN_TOOLS: ToolDefinition[] = [
  bashTool,
  ptyTool,
  fileReadTool,
  fileWriteTool,
  fileEditTool,
  globTool,
  grepTool,
  diagnosticsTool,
  webFetchTool,
  webSearchTool,
  webCrawlTool,
  askUserTool,
  todoWriteTool,
  agentTool,
  agentControlTool,
  notebookEditTool,
  enterPlanModeTool,
  exitPlanModeTool,
  githubListIssuesTool,
  githubGetIssueTool,
  githubListPullsTool,
  githubGetPullTool,
  githubSearchIssuesTool,
  gitStatusTool,
  gitDiffTool,
  gitLogTool,
  // Browser verification ops (M2). Lazy over Playwright: registering them pulls
  // no browser dependency; the engine loads on the first navigate.
  ...browserTools,
]

export class DefaultToolRegistry implements ToolRegistry {
  private tools: Map<string, ToolDefinition> = new Map()
  private readonly fixed: ReadonlySet<string>

  constructor(initialTools?: ToolDefinition[]) {
    const tools = initialTools ?? BUILTIN_TOOLS
    for (const tool of tools) {
      this.tools.set(tool.name, tool)
    }
    // apply_patch is swapped in for edit_file by applyModelProfile, so it
    // belongs to the fixed set even though it arrives through register().
    this.fixed = new Set([...tools.map((tool) => tool.name), filePatchTool.name])
  }

  list(): ProviderToolSchema[] {
    const fixed: ProviderToolSchema[] = []
    const loaded: ProviderToolSchema[] = []
    for (const tool of Array.from(this.tools.values())) {
      ;(this.fixed.has(tool.name) ? fixed : loaded).push({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })
    }
    // Schemas are part of the provider's cached prefix. The fixed set is sorted
    // (code-unit compare: locale-independent) so its order ignores history;
    // tools registered later (MCP, skill) append, so a mid-session load never
    // shifts a schema the provider has already cached.
    return [...fixed.sort((a, b) => (a.name < b.name ? -1 : 1)), ...loaded]
  }

  requirements(): Readonly<Record<string, PermissionMode>> {
    const requirements: Record<string, PermissionMode> = {}
    for (const tool of Array.from(this.tools.values())) {
      requirements[tool.name] = requiredModeForLevel(tool.level)
    }
    return requirements
  }

  scheduling(name: string): ToolSchedulingMetadata {
    return normalizeToolScheduling(this.tools.get(name)?.scheduling)
  }

  has(name: string): boolean {
    return this.tools.has(name)
  }

  pendingInput(name: string, args: unknown, ctx: ToolContext): readonly string[] {
    return this.tools.get(name)?.pendingInput?.(args, ctx) ?? []
  }

  async execute(name: string, args: unknown, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.signal?.aborted) return { content: 'Tool call cancelled', isError: true, data: { code: 'cancelled' } }
    const tool = this.tools.get(name)
    if (!tool) {
      ctx.quirks?.record(ctx.model ?? 'unknown', 'unknown_tool')
      return { content: `unsupported tool: ${name}`, isError: true }
    }
    // One validation choke point: malformed args fail here with a typed
    // error instead of wherever each tool happens to read its input.
    const problems = validateToolArgs(tool.inputSchema, args)
    if (problems.length > 0) {
      ctx.quirks?.record(ctx.model ?? 'unknown', 'malformed_args')
      return {
        content: `invalid arguments for tool ${name}: ${problems.join('; ')}`,
        isError: true,
        evidence: [
          {
            kind: 'arg-validation',
            summary: `${problems.length} validation problem(s) rejected before dispatch`,
            detail: { tool: name, problems },
          },
        ],
      }
    }
    return tool.execute(args, ctx)
  }

  register(tool: ToolDefinition): void {
    this.tools.set(tool.name, tool)
  }

  unregister(name: string): void {
    this.tools.delete(name)
  }

  /**
   * Replace tool descriptions per the active model profile (M5 vocabulary
   * specialization). Reversible: each call first restores every previously
   * overridden description, so the registry always reflects exactly the
   * current profile — including after a mid-session model switch.
   */
  overrideDescriptions(overrides: Readonly<Record<string, string>>): void {
    for (const [name, def] of Array.from(this.pristine)) {
      if (this.tools.has(name)) this.tools.set(name, def)
    }
    this.pristine.clear()
    for (const [name, description] of Object.entries(overrides)) {
      const def = this.tools.get(name)
      if (!def) continue
      this.pristine.set(name, def)
      this.tools.set(name, { ...def, description })
    }
  }

  private readonly pristine = new Map<string, ToolDefinition>()
}

export { BUILTIN_TOOLS }
