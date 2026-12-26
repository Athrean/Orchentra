import { useEffect } from 'react'
import { spawn } from 'node:child_process'

export interface LoginCardResult {
  readonly ok: boolean
  readonly message: string
  readonly path?: string
}

/** Best effort: every caller also shows the URL, so a failed spawn is silent. */
export function openInBrowser(url: string): void {
  const platform = process.platform
  const cmd = platform === 'darwin' ? 'open' : platform === 'win32' ? 'start' : 'xdg-open'
  try {
    const child = spawn(cmd, platform === 'win32' ? ['', url] : [url], {
      stdio: 'ignore',
      detached: true,
      shell: platform === 'win32',
    })
    child.on('error', () => {
      /* ignore */
    })
    child.unref()
  } catch {
    /* ignore */
  }
}

/**
 * Flash a login card's terminal state briefly, then hand the result up.
 * Unmounting (including an early Enter/Esc dismiss) cancels the timer, so
 * `onComplete` cannot fire twice. `result` must be referentially stable.
 */
export function useFlashThenComplete(
  result: LoginCardResult | null,
  onComplete: (result: LoginCardResult) => void,
): void {
  useEffect(() => {
    if (!result) return
    const id = setTimeout(() => onComplete(result), result.ok ? 600 : 1200)
    return () => clearTimeout(id)
  }, [result])
}
