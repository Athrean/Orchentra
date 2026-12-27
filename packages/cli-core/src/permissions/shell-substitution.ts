/** Reserved words that may precede or close a command: `then git push` runs `git push`. */
const RESERVED = /^(?:\s+|(?:[!{}]|if|then|elif|else|fi|do|done|while|until|time|esac)(?=\s|$))+/

const COMMAND_SUBSTITUTION = sticky(/\$(?:\\\n)*\(/)
const PROCESS_SUBSTITUTION = sticky(/[<>](?:\\\n)*\(/)
const HEREDOC = sticky(/<<(-?)[ \t]*((?:\\[\s\S]|'[^']*'|"[^"]*"|[^\s;&|<>()\\'"])+)/)
const CASE = sticky(/case(?=\s)/)
const ESAC = sticky(/esac(?![\w-])/)

/**
 * A `$(` costs two levels. Far beyond any real command, and far below where the
 * scanner would overflow the stack.
 */
const MAX_DEPTH = 100

class TooDeep extends Error {}

interface Heredoc {
  readonly delimiter: string
  readonly quoted: boolean
  readonly stripTabs: boolean
}

/**
 * Commands a shell runs from `$(...)`, `<(...)`, `>(...)` and backticks in
 * `command`, at any depth and one entry per simple command: `$(cd x && ls)`
 * yields `cd x` and `ls`. Text that is not expanded yields nothing: single
 * quotes, escapes, comments, quoted heredocs. Neither does the command itself.
 *
 * Quoting follows bash. Malformed input leans towards reporting a command, as
 * callers look for forbidden ones.
 *
 * Returns null when nesting is too deep to scan. Callers must then assume the
 * worst: the command may run anything.
 */
export function nestedShellCommands(command: string): string[] | null {
  const found: string[] = []
  try {
    new Scanner(command, found).code(false)
  } catch (e) {
    if (e instanceof TooDeep) return null
    throw e
  }
  return found
}

/** Matches only at `lastIndex`. The build target has no `/y` literals. */
function sticky(pattern: RegExp): RegExp {
  return new RegExp(pattern, 'y')
}

class Scanner {
  private i = 0

  constructor(
    private readonly text: string,
    private readonly found: string[],
    private depth = 0,
  ) {}

  /** Every recursion passes through `code` or `expansion`, which both count here. */
  private nest<T>(scan: () => T): T {
    if (++this.depth > MAX_DEPTH) throw new TooDeep()
    const result = scan()
    this.depth--
    return result
  }

  /**
   * Scans commands up to the closing `)`, or to the end when `nested` is false.
   * Returns the simple commands at this level and in its `( ... )` groups;
   * those in substitutions go to `found`.
   */
  code(nested: boolean, heredocs: Heredoc[] = [], plain = true): string[] {
    return this.nest(() => this.scanCode(nested, heredocs, plain))
  }

  private scanCode(nested: boolean, heredocs: Heredoc[], plain: boolean): string[] {
    const commands: string[] = []
    let current = ''
    let openCases = 0
    let wordStart = true
    const flush = (): void => {
      const simple = current.replace(RESERVED, '').trim()
      if (simple) commands.push(simple)
      current = ''
      wordStart = true
    }

    while (this.i < this.text.length) {
      const from = this.i
      const ch = this.text[from]!
      const atWordStart: boolean = wordStart
      wordStart = false

      if (this.text.startsWith('\\\n', from)) {
        this.i += 2
        wordStart = atWordStart
        continue
      }
      if (ch === '\n') {
        this.i++
        flush()
        this.heredocBodies(heredocs)
        continue
      }
      if (ch === ')') {
        this.i++
        flush()
        // `a)` in a `case` does not close anything.
        if (nested && openCases === 0) return commands
        continue
      }
      if (ch === '(') {
        flush()
        this.i++
        // Arithmetic has neither comments nor heredocs: `$((1 << 2))`.
        commands.push(...this.code(true, heredocs, plain && this.text[this.i] !== '('))
        flush()
        continue
      }
      if (ch === ';' || (ch === '|' && this.text[from - 1] !== '>') || (ch === '&' && !this.redirectsAt(from))) {
        this.i++
        flush()
        continue
      }
      if (ch === '#' && atWordStart && plain) {
        const end = this.text.indexOf('\n', from)
        this.i = end === -1 ? this.text.length : end
        continue
      }
      if (/\s/.test(ch)) {
        this.i++
        wordStart = true
      } else if (this.text.startsWith('<<<', from)) {
        this.i += 3
      } else if (ch === '<' && plain && this.heredocStart(heredocs)) {
        // Its body starts after the next newline.
      } else if (atWordStart && this.skip(CASE)) {
        if (!current.replace(RESERVED, '')) openCases++
      } else if (atWordStart && openCases > 0 && this.skip(ESAC)) {
        if (!current.replace(RESERVED, '')) openCases--
      } else if (!this.quoted() && !this.processSubstitution() && !this.expansion(false)) {
        this.i++
      }
      current += this.text.slice(from, this.i)
    }
    flush()
    return commands
  }

  /** Whether the `&` at `at` belongs to a redirection such as `2>&1` or `&>file`. */
  private redirectsAt(at: number): boolean {
    return /[<>]/.test(this.text[at - 1] ?? '') || this.text[at + 1] === '>'
  }

  private skip(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = this.i
    const match = pattern.exec(this.text)
    if (match) this.i = pattern.lastIndex
    return match
  }

  /** An escape or a quoted string outside double quotes. */
  private quoted(): boolean {
    const ch = this.text[this.i]
    if (ch === '\\') this.i += 2
    else if (ch === '"') this.doubleQuoted()
    else if (ch === "'") {
      const end = this.text.indexOf("'", this.i + 1)
      this.i = end === -1 ? this.text.length : end + 1
    } else if (ch === '$' && this.text[this.i + 1] === "'") {
      this.i += 2
      while (this.i < this.text.length && this.text[this.i] !== "'") this.i += this.text[this.i] === '\\' ? 2 : 1
      this.i++
    } else return false
    return true
  }

  private doubleQuoted(): void {
    this.i++
    while (this.i < this.text.length && this.text[this.i] !== '"') this.literal()
    this.i++
  }

  /** One step through text where only escapes and expansions are special. */
  private literal(): void {
    if (this.text[this.i] === '\\') this.i += 2
    else if (!this.expansion(true)) this.i++
  }

  private processSubstitution(): boolean {
    if (!this.skip(PROCESS_SUBSTITUTION)) return false
    this.found.push(...this.code(true))
    return true
  }

  /** `$(...)`, `$((...))`, `${...}` or backticks. */
  private expansion(inDoubleQuotes: boolean): boolean {
    return this.nest(() => this.scanExpansion(inDoubleQuotes))
  }

  private scanExpansion(inDoubleQuotes: boolean): boolean {
    if (this.text[this.i] === '`') {
      this.backticks(inDoubleQuotes)
      return true
    }
    if (this.text.startsWith('${', this.i)) {
      this.i += 2
      while (this.i < this.text.length && this.text[this.i] !== '}') {
        if (!inDoubleQuotes) {
          if (!this.quoted() && !this.processSubstitution() && !this.expansion(false)) this.i++
        } else if (this.text[this.i] === '"') this.doubleQuoted()
        else this.literal()
      }
      this.i++
      return true
    }
    if (!this.skip(COMMAND_SUBSTITUTION)) return false
    const start = this.i
    if (this.text[start] === '(') {
      // `$((...))` is arithmetic only if both parentheses close together;
      // `$((a); b)` is a substitution that starts with a subshell.
      this.i++
      const inner = this.code(true, [], false)
      if (this.text[this.i] === ')') {
        this.i++
        return true
      }
      this.found.push(...inner)
    }
    this.found.push(...this.code(true))
    return true
  }

  private backticks(inDoubleQuotes: boolean): void {
    this.i++
    let inner = ''
    while (this.i < this.text.length && this.text[this.i] !== '`') {
      const next = this.text[this.i + 1]
      if (this.text[this.i] === '\\' && next !== undefined) {
        const unescapes = next === '`' || next === '\\' || next === '$' || (inDoubleQuotes && next === '"')
        inner += unescapes ? next : `\\${next}`
        this.i += 2
      } else inner += this.text[this.i++]
    }
    this.i++
    this.found.push(...new Scanner(inner, this.found, this.depth).code(false))
  }

  private heredocStart(heredocs: Heredoc[]): boolean {
    const match = this.skip(HEREDOC)
    if (!match) return false
    const word = match[2]!
    heredocs.push({
      delimiter: word.replace(/\\([\s\S])|['"]/g, '$1'),
      quoted: /['"\\]/.test(word),
      stripTabs: match[1] === '-',
    })
    return true
  }

  private heredocBodies(heredocs: Heredoc[]): void {
    for (const { delimiter, quoted, stripTabs } of heredocs.splice(0)) {
      let end = this.i
      for (;;) {
        // Without its closing line this may not be a heredoc: scan it as code.
        if (end >= this.text.length) return
        const newline = this.text.indexOf('\n', end)
        const next = newline === -1 ? this.text.length : newline + 1
        const line = this.text.slice(end, newline === -1 ? undefined : newline)
        if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) {
          if (!quoted) {
            const body = new Scanner(this.text.slice(this.i, end), this.found, this.depth)
            while (body.i < body.text.length) body.literal()
          }
          this.i = next
          break
        }
        end = next
      }
    }
  }
}
