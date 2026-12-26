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

/**
 * The whole tool surface of the `minimal` execution profile. `apply_patch` is
 * absent on purpose: applyModelProfile swaps it in for `edit_file` when the
 * model's edit dialect asks for it.
 */
export const MINIMAL_TOOLS: ToolDefinition[] = [
  bashTool,
  ptyTool,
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
