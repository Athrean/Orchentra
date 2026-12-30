import type { ExecutionProfile } from '@orchentra/cli-core'
import type { TurnRunResult } from './live-cli'

export interface OneShotCli {
  runTurn(input: string, options?: { verify?: boolean }): Promise<TurnRunResult>
}

/**
 * Run a single prompt and map the turn outcome to a process exit code.
 * A turn that ends for any reason other than a clean stop (provider error,
 * budget exhaustion, abort) exits non-zero so scripts can trust the result.
 */
export async function runOneShot(
  cli: OneShotCli,
  prompt: string,
  close: () => Promise<void>,
  executionProfile: ExecutionProfile = 'direct',
): Promise<number> {
  try {
    // One-shot is automation. Its zero exit means the completion gate passed,
    // never merely that the model returned `end_turn`. Minimal is the exception:
    // it is for benchmarks, which check the result themselves.
    const result = await cli.runTurn(prompt, { verify: executionProfile !== 'minimal' })
    return result.ok ? 0 : 1
  } finally {
    await close()
  }
}
