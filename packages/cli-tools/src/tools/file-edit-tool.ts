import type { ToolDefinition, ToolResult, ToolContext } from '@orchentra/cli-core'
import { editFileBatchInWorkspace, editFileInWorkspace, type StructuredPatchHunk } from '../file-ops'

interface EditFileInput {
  path: string
  old_string?: string
  new_string?: string
  replace_all?: boolean
  edits?: unknown[]
}

const editProperties = {
  old_string: { type: 'string' },
  new_string: { type: 'string' },
  replace_all: { type: 'boolean' },
}

export const fileEditTool: ToolDefinition = {
  name: 'edit_file',
  description: 'Apply one replacement or ordered edits to a workspace file.',
  level: 'write',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      ...editProperties,
      edits: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          properties: editProperties,
          required: ['old_string', 'new_string'],
          additionalProperties: false,
        },
      },
    },
    required: ['path'],
    additionalProperties: false,
  },
  async execute(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const input = args as EditFileInput | null | undefined
    if (typeof input?.path !== 'string' || !input.path) {
      return { content: 'error: path is required', isError: true }
    }

    const { path, old_string: oldString, new_string: newString, replace_all: replaceAll, edits } = input
    const hashes = ctx.sharedState?.fileReadHashes
    try {
      if (edits !== undefined) {
        if (oldString !== undefined || newString !== undefined || replaceAll !== undefined) {
          return { content: 'error: cannot combine edits with old_string, new_string, or replace_all', isError: true }
        }
        if (!Array.isArray(edits) || edits.length === 0) {
          return { content: 'error: edits must be a non-empty array', isError: true }
        }
        const result = await editFileBatchInWorkspace(path, edits, ctx.cwd, hashes)
        return editResult(result, `${edits.length} edits`, { editsApplied: edits.length })
      }

      if (typeof oldString !== 'string' || !oldString || typeof newString !== 'string') {
        return { content: 'error: provide old_string and new_string or a non-empty edits array', isError: true }
      }
      const result = await editFileInWorkspace(path, oldString, newString, replaceAll ?? false, ctx.cwd, hashes)
      return editResult(result, `replaceAll: ${result.replaceAll}`, { replaceAll: result.replaceAll })
    } catch (e) {
      return { content: `edit error: ${(e as Error).message}`, isError: true }
    }
  },
}

function editResult(
  { filePath, structuredPatch }: { filePath: string; structuredPatch: StructuredPatchHunk[] },
  status: string,
  data: { replaceAll: boolean } | { editsApplied: number },
): ToolResult {
  return {
    content: `edited: ${filePath} (${status})`,
    isError: false,
    data: { filePath, ...data },
    artifacts: [{ uri: filePath, kind: 'file', action: 'modified' }],
    evidence: [
      {
        kind: 'diff',
        summary: `${structuredPatch.length} hunk(s) applied to ${filePath}`,
        detail: structuredPatch,
      },
    ],
  }
}
