import { useStdout } from 'ink'

export function useColumns(width?: number): number {
  const { stdout } = useStdout()
  return Math.max(1, width ?? stdout?.columns ?? 80)
}

// Ink preserves a separator at a soft break when the previous line exactly
// fills its box. Break before that space so continuation gutters stay fixed.
export function wrapWords(text: string, width: number): string {
  if (text.length < width / 2 || Bun.stringWidth(text) <= width) return text
  return text
    .split('\n')
    .map((line) => {
      let used = 0
      return line.replace(/( *)([^ ]+)/g, (part, spaces: string, word: string) => {
        const size = Bun.stringWidth(word)
        if (used && used + spaces.length + size > width) {
          used = size
          return '\n' + word
        }
        used += spaces.length + size
        return part
      })
    })
    .join('\n')
}
