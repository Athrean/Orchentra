import type { ToolDefinition, ToolResult, ToolContext } from '@orchentra/cli-core'
import { runProcess } from '@orchentra/cli-core'
import { detectDefaultDiagnosticsCommand, diagnosticsReport } from '../diagnostics'
import { validateCommand } from '../bash-validation'
import { resolveBashSpawn } from './bash-tool'

interface DiagnosticsInput {
  command?: string
}

export const diagnosticsTool: ToolDefinition = {
  name: 'diagnostics',
  description:
    'Run the workspace type/lint check and return only errors+warnings (file:line), deduped and capped. Use after editing to see what broke.',
  level: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'Override the workspace check (blood check, tsc --noEmit, cargo check, or go vet ./...).',
      },
    },
    additionalProperties: false,
  },
  async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const input = (args ?? {}) as DiagnosticsInput
    const command = input.command?.trim() || detectDefaultDiagnosticsCommand(ctx.cwd)
    // The override is an arbitrary shell string on a read-level tool, so it
    // gets the same gate and sandbox as the bash tool — otherwise diagnostics
    // is a permission bypass (audit-flagged hole).
    const validation = validateCommand(command, ctx.permissionMode ?? 'workspace-write', ctx.cwd)
    if (validation.kind === 'block') {
      return { content: `blocked: ${validation.reason}`, isError: true }
    }
    const spawn = resolveBashSpawn({ command }, { cwd: ctx.cwd, permissionMode: ctx.permissionMode })
    try {
      const env: Record<string, string> = { ...(process.env as Record<string, string>) }
      for (const [k, v] of spawn.env ?? []) env[k] = v
      const { stdout, stderr, exitCode } = await runProcess([spawn.program, ...spawn.args], {
        cwd: ctx.cwd,
        env,
      })
      const output = `${stdout}\n${stderr}`.trim()
      // Finding diagnostics is a successful run — isError is reserved for the
      // command failing to execute, not for the code under test having errors.
      const report = diagnosticsReport(output)
      if (exitCode !== 0 && report.diagnostics.length === 0) {
        // A failed command that emitted nothing parseable (missing binary,
        // linker failure, crash) must not be mistaken for a clean run.
        const tail = output.slice(-4000).trim()
        return {
          content: tail
            ? `command '${command}' exited with code ${exitCode}:\n${tail}`
            : `command '${command}' exited with code ${exitCode} with no output`,
          isError: true,
          data: { errors: report.errors, warnings: report.warnings },
          evidence: [
            {
              kind: 'diagnostics',
              summary: `${report.errors} error(s), ${report.warnings} warning(s) from '${command}'`,
              detail: report.diagnostics,
            },
          ],
        }
      }
      return {
        content: report.text,
        isError: false,
        data: { errors: report.errors, warnings: report.warnings },
        evidence: [
          {
            kind: 'diagnostics',
            summary: `${report.errors} error(s), ${report.warnings} warning(s) from '${command}'`,
            detail: report.diagnostics,
          },
        ],
      }
    } catch (err) {
      return { content: `diagnostics: failed to run '${command}': ${(err as Error).message}`, isError: true }
    }
  },
}
