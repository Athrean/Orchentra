import type { ModelProfile, ToolDefinition } from '@orchentra/cli-core'
import type { DefaultToolRegistry } from './tool-registry'
import { fileEditTool } from './tools/file-edit-tool'
import { filePatchTool } from './tools/file-patch-tool'
import { bashTool } from './tools/bash-tool'
import { fileReadTool } from './tools/file-read-tool'
import { fileWriteTool } from './tools/file-write-tool'
import { globTool } from './tools/glob-tool'
import { grepTool } from './tools/grep-tool'
import { ptyTool } from './tools/pty-tool'

/** `description` only labels background jobs, and an unlabelled timeout gets read as milliseconds. */
const minimalBashTool: ToolDefinition = {
  ...bashTool,
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      timeout: { type: 'integer', minimum: 1, description: 'Seconds. Default 120.' },
      run_in_background: { type: 'boolean' },
    },
    required: ['command'],
    additionalProperties: false,
  },
}

/** The same actions and fields as `pty`, described once instead of per field. */
const minimalPtyTool: ToolDefinition = {
  ...ptyTool,
  description:
    'Persistent interactive shell; cwd, env and running programs survive across calls. ' +
    'start opens a session (default "main"); write opens it if needed, types input, then Enter unless enter=false; read returns new output; ' +
    'signal sends Ctrl-C (SIGINT) and similar; close kills the session and its jobs, but not detached daemons. ' +
    'Calls return when the shell is idle, a program waits for input, or wait_ms (default 10000) passes. ' +
    'State "running" means working or awaiting input. Input is not echoed. For full-screen programs, export TERM=xterm.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['start', 'write', 'read', 'signal', 'close'] },
      session: { type: 'string' },
      input: { type: 'string' },
      enter: { type: 'boolean' },
      signal: { type: 'string', enum: ['SIGINT', 'SIGQUIT', 'SIGTERM', 'EOF'] },
      wait_ms: { type: 'integer', minimum: 0 },
    },
    required: ['action'],
    additionalProperties: false,
  },
}

/**
 * The whole tool surface of the `minimal` execution profile. `apply_patch` is
 * absent on purpose: applyModelProfile swaps it in for `edit_file` when the
 * model's edit dialect asks for it.
 */
export const MINIMAL_TOOLS: ToolDefinition[] = [
  minimalBashTool,
  minimalPtyTool,
  fileReadTool,
  fileWriteTool,
  fileEditTool,
  globTool,
  grepTool,
]

/**
 * Apply a ModelProfile's tool specializations to the registry (M5).
 * Idempotent and reversible: called again with a generic profile (or after a
 * mid-session model switch) it restores the default edit dialect and pristine
 * descriptions, so the registry always reflects exactly the active profile.
 */
export function applyModelProfile(registry: DefaultToolRegistry, profile: ModelProfile): void {
  if (profile.editDialect === 'unified-diff') {
    registry.unregister(fileEditTool.name)
    registry.register(filePatchTool)
  } else {
    registry.unregister(filePatchTool.name)
    if (!registry.has(fileEditTool.name)) registry.register(fileEditTool)
  }
  registry.overrideDescriptions(profile.toolDescriptions ?? {})
}
