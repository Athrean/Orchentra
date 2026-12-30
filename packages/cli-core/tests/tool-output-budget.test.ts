import { describe, expect, test } from 'bun:test'
import { budgetToolOutput } from '../src/runtime/tool-output-budget'

describe('budgetToolOutput', () => {
  test('returns content untouched when within budget', () => {
    const r = budgetToolOutput('short', 100)
    expect(r.trimmed).toBe(false)
    expect(r.content).toBe('short')
    expect(r.originalChars).toBe(5)
    expect(r.keptChars).toBe(5)
  })

  test('is a no-op when budget is 0 or negative (disabled)', () => {
    const big = 'x'.repeat(10_000)
    expect(budgetToolOutput(big, 0).trimmed).toBe(false)
    expect(budgetToolOutput(big, -1).trimmed).toBe(false)
  })

  test('keeps head and tail and drops the middle when over budget', () => {
    const content = 'H'.repeat(50) + 'M'.repeat(900) + 'T'.repeat(50)
    const r = budgetToolOutput(content, 100)
    expect(r.trimmed).toBe(true)
    expect(r.originalChars).toBe(1000)
    expect(r.keptChars).toBe(100)
    expect(r.content.startsWith('H')).toBe(true)
    expect(r.content.endsWith('T')).toBe(true)
    expect(r.content).not.toContain('M'.repeat(900))
    expect(r.content).toContain('trimmed') // visible marker for the model
  })

  test('reports dropped chars as original minus kept', () => {
    const r = budgetToolOutput('a'.repeat(1000), 200)
    expect(r.originalChars - r.keptChars).toBe(800)
  })

  test('points at the recovery path in the marker when one is supplied', () => {
    const content = 'H'.repeat(50) + 'M'.repeat(900) + 'T'.repeat(50)
    const r = budgetToolOutput(content, 100, '/tmp/.orchentra/sessions/s1/tool-results/call-1.txt')
    expect(r.trimmed).toBe(true)
    expect(r.content).toContain('/tmp/.orchentra/sessions/s1/tool-results/call-1.txt')
    expect(r.content).toContain('read')
  })

  test('falls back to the generic marker when no recovery path is supplied', () => {
    const content = 'H'.repeat(50) + 'M'.repeat(900) + 'T'.repeat(50)
    const r = budgetToolOutput(content, 100)
    expect(r.trimmed).toBe(true)
    expect(r.content).toContain('session log')
  })

  test('snaps head and tail cuts to newline boundaries and hints at paged reading', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `line-${String(i).padStart(3, '0')}-${'a'.repeat(40)}`)
    const content = lines.join('\n')
    const r = budgetToolOutput(content, 220, '/tmp/orchentra-tool-output/s1/tool-results/call-1.txt')
    expect(r.trimmed).toBe(true)
    const marker = r.content.match(/\n… \[[\s\S]*?\] …\n/)
    expect(marker).not.toBeNull()
    const before = r.content.slice(0, marker!.index)
    const after = r.content.slice(marker!.index! + marker![0].length)
    expect(before.length).toBeGreaterThan(0)
    expect(after.length).toBeGreaterThan(0)
    // Both halves are made of complete original lines — no mid-line fragments.
    for (const line of [...before.split('\n'), ...after.split('\n')]) {
      expect(lines).toContain(line)
    }
    expect(before.startsWith('line-000-')).toBe(true)
    expect(after.endsWith(lines[lines.length - 1]!)).toBe(true)
    expect(r.content).toContain('/tmp/orchentra-tool-output/s1/tool-results/call-1.txt')
    expect(r.content).toContain('offset')
    expect(r.content).toContain('limit')
  })

  describe('failed results', () => {
    const stdout = Array.from({ length: 2000 }, (_, i) => `ok ${i}`).join('\n')
    const stderr = Array.from({ length: 80 }, (_, i) => `    at frame${i} (src/app.ts:${i})`).join('\n')
    const content = `exit code 1\n${stdout}\nTypeError: boom\n${stderr}`

    test('keeps both ends of a long diagnostic after the exit status', () => {
      const output = `exit code 17\nSyntaxError: ${'x'.repeat(5000)} at main.ts:1\n`
      const r = budgetToolOutput(output, 400, undefined, true)
      expect(r.content.startsWith('exit code 17\nSyntaxError: ')).toBe(true)
      expect(r.content.endsWith(' at main.ts:1\n')).toBe(true)
      expect(r.content).toContain('across 3 lines trimmed')
    })

    test('keep a stack trace that an even split would cut into', () => {
      const failed = budgetToolOutput(content, 4000, undefined, true)
      expect(failed.content.startsWith('exit code 1\nok 0\n')).toBe(true)
      expect(failed.content).toContain(`TypeError: boom\n${stderr}`)
      expect(failed.content.length).toBeLessThan(4200)

      const passed = budgetToolOutput(content, 4000)
      expect(passed.content).not.toContain('TypeError: boom')
      expect(passed.content.length).toBeLessThan(4200)
    })

    test('keep the end of one very long line that a short last line follows', () => {
      const r = budgetToolOutput(`exit code 1\n${'x'.repeat(5000)}ROOT CAUSE\n[sandbox]`, 1000, undefined, true)
      expect(r.content).toContain('ROOT CAUSE\n[sandbox]')
    })

    test('keep the end of a very long error line that many stack frames follow', () => {
      const errorLine = `${'x'.repeat(30_000 - 'ROOT CAUSE'.length)}ROOT CAUSE`
      const frames = Array.from({ length: 400 }, (_, i) => `    at frame${i} (app.ts)`.padEnd(27))
      const content = `${errorLine}\n${frames.join('\n')}`
      const r = budgetToolOutput(content, 24_000, undefined, true)
      expect(r.content).toContain(`ROOT CAUSE\n${frames[0]}`)
      expect(r.content.endsWith(content.slice(-18_000))).toBe(true)
    })
  })

  test('does not split a UTF-16 surrogate pair when there are no newlines', () => {
    const content = '😀'.repeat(500)
    const r = budgetToolOutput(content, 101)
    expect(r.trimmed).toBe(true)
    const marker = r.content.match(/\n… \[[\s\S]*?\] …\n/)
    expect(marker).not.toBeNull()
    const before = r.content.slice(0, marker!.index)
    const after = r.content.slice(marker!.index! + marker![0].length)
    const headLast = before.charCodeAt(before.length - 1)
    const tailFirst = after.charCodeAt(0)
    expect(headLast >= 0xd800 && headLast <= 0xdbff).toBe(false)
    expect(tailFirst >= 0xdc00 && tailFirst <= 0xdfff).toBe(false)
    expect(content.startsWith(before)).toBe(true)
    expect(content.endsWith(after)).toBe(true)
  })
})
