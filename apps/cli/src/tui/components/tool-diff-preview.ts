/**
 * Turn a file-editing tool's raw input into a git-style unified diff string so
 * the approval prompt can show *what changes* instead of a JSON blob — the
 * difference between approving a change and approving blind. Returns null for
 * tools that don't edit files, or when the input can't be parsed.
 */
export function buildToolDiffPreview(toolName: string, inputJson: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(inputJson)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const input = parsed as Record<string, unknown>
  const path = typeof input.path === 'string' ? input.path : null
  if (path === null) return null

  const sections = [`diff --git a/${path} b/${path}`]
  if (toolName === 'edit_file') {
    const edits = input.edits === undefined ? [input] : input.edits
    if (!Array.isArray(edits) || edits.length === 0) return null
    const replaceAllEdits: number[] = []
    for (let index = 0; index < edits.length; index++) {
      const edit: unknown = edits[index]
      if (typeof edit !== 'object' || edit === null) return null
      const { old_string: oldText, new_string: newText, replace_all } = edit as Record<string, unknown>
      if (typeof oldText !== 'string' || !oldText || typeof newText !== 'string') return null
      if (input.edits !== undefined) {
        const suffix = replace_all === true ? ' (replace_all)' : ''
        sections.push(`@@ edit ${index + 1}/${edits.length}${suffix} @@`)
        if (replace_all === true) replaceAllEdits.push(index + 1)
      } else if (replace_all === true) {
        sections.push('@@ replace_all @@')
      }
      sections.push([...diffLines(oldText, '-'), ...diffLines(newText, '+')].join('\n'))
    }
    // DiffView may truncate the preview before later edit headers.
    if (replaceAllEdits.some((number) => number > 1)) {
      const label = replaceAllEdits.length === 1 ? 'edit' : 'edits'
      sections.splice(1, 0, `@@ replace_all in ${label} ${replaceAllEdits.join(', ')} @@`)
    }
    return sections.join('\n')
  }
  if (toolName === 'write_file') {
    const content = typeof input.content === 'string' ? input.content : null
    if (content === null) return null
    return sections.concat(diffLines(content, '+')).join('\n')
  }
  return null
}

function diffLines(text: string, prefix: '-' | '+'): string[] {
  return text === '' ? [] : text.split('\n').map((line) => `${prefix}${line}`)
}
