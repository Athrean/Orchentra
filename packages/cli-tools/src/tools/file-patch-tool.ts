import type { ToolArtifact, ToolDefinition, ToolResult, ToolContext } from '@orchentra/cli-core'
import { applyWorkspacePatch, type PatchedFile } from '../file-ops'

interface ApplyPatchInput {
  path?: string
  patch: string
}

/**
 * Patch edit dialect (M5). Not a builtin — swapped in for edit_file by
 * applyModelProfile when a family's profile selects editDialect
 * 'unified-diff'. Same safety rails as edit_file: workspace boundary,
 * stale-read hash guard, atomic write, diff evidence.
 */
export const filePatchTool: ToolDefinition = {
  name: 'apply_patch',
  description:
    'Edit workspace files with a patch; if any part fails, nothing is changed. Either pass path and a unified diff ' +
    '(@@ hunks) for that file, or omit path and patch several files with "*** Begin Patch" ... "*** End Patch" holding ' +
    '"*** Update File: p" (optional "*** Move to: p", then @@ or "@@ enclosing line" hunks without line numbers), ' +
    '"*** Add File: p" (+ lines) and "*** Delete File: p". Prefix hunk lines with space, - or +. Hunks must anchor ' +
    'uniquely — add context lines if one could match more than one location.',
  level: 'write',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      patch: { type: 'string' },
    },
    required: ['patch'],
    additionalProperties: false,
  },
  async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const input = args as ApplyPatchInput
    if (!input?.patch) return { content: 'error: patch is required', isError: true }

    try {
      const files = await applyWorkspacePatch(input, ctx.cwd, ctx.sharedState?.fileReadHashes)
      return {
        content: files.map(describe).join('\n'),
        isError: false,
        data: {
          filePath: files[0]!.filePath,
          hunksApplied: files.reduce((sum, file) => sum + file.hunksApplied, 0),
          files: files.map(({ filePath, action, movedFrom }) => ({ filePath, action, movedFrom })),
        },
        artifacts: files.flatMap(({ filePath, action, movedFrom }): ToolArtifact[] => [
          { uri: filePath, kind: 'file', action },
          ...(movedFrom ? [{ uri: movedFrom, kind: 'file', action: 'deleted' } as const] : []),
        ]),
        evidence: files.map(({ filePath, structuredPatch }) => ({
          kind: 'diff',
          summary: `${structuredPatch.length} hunk(s) applied to ${filePath}`,
          detail: structuredPatch,
        })),
      }
    } catch (e) {
      return { content: `patch error: ${(e as Error).message}`, isError: true }
    }
  },
}

function describe({ filePath, action, movedFrom, hunksApplied }: PatchedFile): string {
  if (movedFrom) return `moved: ${movedFrom} -> ${filePath} (${hunksApplied} hunk(s))`
  if (action === 'modified') return `patched: ${filePath} (${hunksApplied} hunk(s))`
  return `${action}: ${filePath}`
}
