import { createHash } from 'node:crypto'
import { extname } from 'node:path'

export type SymbolKind = 'function' | 'class' | 'interface' | 'type' | 'struct' | 'enum' | 'trait' | 'effect' | 'const'

export interface IndexedDefinition {
  readonly name: string
  readonly kind: SymbolKind
  readonly signature: string
  readonly startLine: number
  readonly endLine: number
  /** SHA-256 of the declaration and body, normalizing whitespace but retaining comments. */
  readonly bodyHash: string
  /** Names from Blood needs and fails clauses, in source order. */
  readonly effects?: readonly string[]
}

export interface FileSymbolSnapshot {
  readonly filePath: string
  readonly fileHash: string
  readonly definitions: readonly IndexedDefinition[]
}

export interface DefinitionDiff {
  added: IndexedDefinition[]
  modified: IndexedDefinition[]
  removed: IndexedDefinition[]
  unchanged: IndexedDefinition[]
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

function definition(
  name: string,
  kind: SymbolKind,
  signature: string,
  startLine: number,
  body: string,
  effects?: string[],
  indentationSensitive = false,
): IndexedDefinition {
  const lines = body.split('\n')
  const normalized = indentationSensitive
    ? lines.map((line) => line.trimEnd()).join('\n')
    : lines.map((line) => line.trim()).join('\n')
  return {
    name,
    kind,
    signature: signature.trim().replace(/\s+/g, ' '),
    startLine,
    endLine: startLine + lines.length - 1,
    bodyHash: sha256(normalized),
    ...(effects?.length ? { effects } : {}),
  }
}

function scriptDefinitions(filePath: string, source: string): IndexedDefinition[] {
  // Load the syntax parser only for scripts. It distinguishes JSX, template
  // expressions, regular expressions and object return types from body braces.
  const ts: typeof import('typescript') = import.meta.require('typescript')
  const file = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest)
  const result: IndexedDefinition[] = []
  function add(name: string, kind: SymbolKind, start: number, end: number, headerEnd = end) {
    const line = file.getLineAndCharacterOfPosition(start).line + 1
    result.push(definition(name, kind, source.slice(start, headerEnd), line, source.slice(start, end)))
  }
  for (const node of file.statements) {
    const start = node.getStart(file)
    if (ts.isFunctionDeclaration(node) && node.name) {
      add(node.name.text, 'function', start, node.end, node.body?.getStart(file))
    } else if (ts.isClassDeclaration(node) && node.name) {
      add(node.name.text, 'class', start, node.end, node.members.pos - 1)
    } else if (ts.isInterfaceDeclaration(node) || ts.isEnumDeclaration(node)) {
      add(node.name.text, ts.isEnumDeclaration(node) ? 'enum' : 'interface', start, node.end, node.members.pos - 1)
    } else if (ts.isTypeAliasDeclaration(node)) {
      add(
        node.name.text,
        'type',
        start,
        node.end,
        ts.isTypeLiteralNode(node.type) ? node.type.getStart(file) : node.end,
      )
    } else if (ts.isVariableStatement(node) && node.declarationList.flags & ts.NodeFlags.Const) {
      const declarations = node.declarationList.declarations
      for (const decl of declarations) {
        if (!ts.isIdentifier(decl.name)) continue
        const single = declarations.length === 1
        const init = decl.initializer
        const headerEnd =
          init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
            ? init.body.getStart(file)
            : (decl.type ?? decl.name).end
        add(decl.name.text, 'const', single ? start : decl.getStart(file), single ? node.end : decl.end, headerEnd)
      }
    }
  }
  return result
}

// Mask literals without changing offsets. Even newlines inside a literal are
// opaque: a dedented line inside a Python docstring is not a new declaration.
function mask(source: string, ext: string): string {
  const python = ext === '.py'
  const opener = python ? /#|'''|"""|['"]/g : /\/\/|\/\*|r#*"|['"`]/g
  const parts: string[] = []
  let offset = 0
  for (let match; (match = opener.exec(source));) {
    const token = match[0]
    const start = match.index
    let end = opener.lastIndex
    const comment = token === '#' || token.startsWith('/')
    if (token === '#' || token === '//') {
      end = source.indexOf('\n', end)
      if (end < 0) end = source.length
    } else if (token === '/*') {
      const delimiter = /\/\*|\*\//g
      delimiter.lastIndex = end
      let depth = 1
      while (depth) {
        const next = delimiter.exec(source)
        if (!next) break
        if (next[0] === '*/') depth--
        else if (ext !== '.go') depth++
      }
      end = depth ? source.length : delimiter.lastIndex
    } else {
      // A Rust lifetime ('a, 'static) is not a character literal.
      if (token === "'" && !python && ext !== '.go' && /[a-zA-Z_]/.test(source[end] ?? '') && source[end + 1] !== "'")
        continue
      const raw = token.startsWith('r') || token === '`'
      const close = token.startsWith('r') ? '"' + token.slice(1, -1) : token
      while (end < source.length) {
        if (source.startsWith(close, end)) {
          end += close.length
          break
        }
        end += !raw && source[end] === '\\' ? 2 : 1
      }
    }
    parts.push(source.slice(offset, start), (comment ? ' ' : '~').repeat(end - start))
    offset = opener.lastIndex = end
  }
  return parts.join('') + source.slice(offset)
}

const RUST_OR_BLOOD =
  /^(?:(?:pub(?:\([^)]*\))?|async|unsafe|extern(?:\s+~+)?|const(?=\s+(?:async|unsafe|extern|fn)\b))\s+)*(fn|struct|enum|trait|effect|type|const)\s+(\w+)/
const RUST_CONST_ITEM =
  /^(?:(?:pub(?:\([^)]*\))?|async|unsafe|extern(?:\s+~+)?)\s+)*const(?!\s+(?:async|unsafe|extern|fn)\b)\s+\w+/
const GO = /^(func|type|const)\s+(?:\([^)]*\)\s*)?(\w+)(?:\s*\[[^\]]+\])?(?:\s+(struct|interface)\b)?/
const PYTHON = /^(?:async\s+)?(def|class)\s+(\w+)/

function skipDeclarationPrefix(code: string, start: number, end: number, attributes: boolean): number {
  let i = start
  const skipSpace = () => {
    while (i < end && /\s/.test(code[i]!)) i++
  }
  skipSpace()
  if (!attributes) return i
  while (i < end && code[i] === '#') {
    let j = i + 1
    if (code[j] === '!') j++
    while (j < end && /\s/.test(code[j]!)) j++
    if (code[j] !== '[') break
    let depth = 0
    for (; j < end; j++) {
      if (code[j] === '[') depth++
      else if (code[j] === ']') {
        depth--
        if (depth === 0) {
          j++
          break
        }
      }
    }
    if (depth !== 0) break
    i = j
    skipSpace()
  }
  return i
}

function bloodEffects(header: string): string[] {
  const effects: string[] = []
  const clauses = /\b(?:needs|fails)\s*(?:\{([^}]*)\}|([\w.:]+(?:\s*,\s*[\w.:]+)*))/g
  for (let clause; (clause = clauses.exec(header));) {
    effects.push(...(clause[1] ?? clause[2]).split(/[,\s]+/).filter(Boolean))
  }
  return effects
}

function nativeDefinitions(ext: string, source: string): IndexedDefinition[] {
  const python = ext === '.py'
  const rustOrBlood = ext === '.rs' || ext === '.blood'
  const pattern = python ? PYTHON : ext === '.go' ? GO : RUST_OR_BLOOD
  const code = mask(source, ext)
  const result: IndexedDefinition[] = []
  let start = 0
  let line = 1
  let headerEnd = -1
  let depth = 0

  function finish(end: number) {
    const declarationStart = skipDeclarationPrefix(code, start, end, rustOrBlood)
    const statement = code.slice(declarationStart, end).trimStart()
    const match = pattern.exec(statement)
    if (match) {
      const offset = end - statement.length
      const bodyEnd = offset + statement.trimEnd().length
      const keyword = match[3] ?? match[1]
      const kind = /^(fn|func|def)$/.test(keyword) ? 'function' : (keyword as SymbolKind)
      const stop = headerEnd < 0 ? bodyEnd : headerEnd
      const effects = ext === '.blood' && kind === 'function' ? bloodEffects(code.slice(offset, stop)) : undefined
      const startLine = line + source.slice(start, offset).split('\n').length - 1
      result.push(
        definition(
          match[2],
          kind,
          source.slice(offset, stop),
          startLine,
          source.slice(offset, bodyEnd),
          effects,
          python,
        ),
      )
    }
    line += source.slice(start, end).split('\n').length - 1
    start = end
    headerEnd = -1
  }

  const boundaries = python ? /[{}()[\]:\n]/g : /[{}()[\];]|\n\s*/g
  for (let match; (match = boundaries.exec(code));) {
    const i = match.index
    const token = code[i]
    if ('([{'.includes(token)) {
      if (!python && !depth && token === '{') {
        const header = code.slice(start, i)
        // A capability list is part of the signature, not the function body.
        const bloodCapability = ext === '.blood' && /\b(?:needs|fails)\s*$/.test(header)
        // Anonymous struct/interface return types in Go are not the function body.
        const goTypeLiteral =
          ext === '.go' && /^\s*func\b/.test(header) && /\b(?:struct|interface)\s*$/.test(header)
        // Braces in a Rust/Blood const initializer are expressions; `;` ends the item.
        const constHeader = code.slice(skipDeclarationPrefix(code, start, i, rustOrBlood), i)
        const constExpression = rustOrBlood && RUST_CONST_ITEM.test(constHeader)
        if (!bloodCapability && !goTypeLiteral && !constExpression) headerEnd = i
      }
      depth++
    } else if (')]}'.includes(token)) {
      depth = Math.max(0, depth - 1)
      if (!python && !depth && token === '}' && headerEnd !== -1) finish(i + 1)
    } else if (!depth) {
      if (python) {
        if (token === ':' && headerEnd < 0) headerEnd = i + 1
        if (token === '\n' && /\S/.test(code[i + 1] ?? '')) finish(i + 1)
      } else if (token === ';') {
        finish(i + 1)
      } else if (token === '\n' && !rustOrBlood) {
        // Rust and Blood declarations span lines: generic lists, where clauses
        // and const expressions only end at `;` or their closing body brace.
        const next = boundaries.lastIndex
        if (/^(?:\{|where\b|->)/.test(code.slice(next))) continue
        if (/(?:[=,]|\bneeds|\bfails)$/.test(code.slice(start, i).trimEnd())) continue
        finish(next)
      }
    }
  }
  if (start < code.length) finish(code.length)
  return result
}

export class DefinitionSymbolIndex {
  private readonly cache = new Map<string, FileSymbolSnapshot>()

  indexContent(filePath: string, content: string): FileSymbolSnapshot {
    const previous = this.cache.get(filePath)
    const fileHash = sha256(content)
    if (previous?.fileHash === fileHash) return previous

    const ext = extname(filePath).toLowerCase()
    let definitions: IndexedDefinition[] = []
    const text = Buffer.byteLength(content) <= 1024 * 1024 && !content.includes('\0')
    if (text) {
      if (['.ts', '.tsx', '.js', '.jsx'].includes(ext)) definitions = scriptDefinitions(filePath, content)
      else if (['.rs', '.blood', '.go', '.py'].includes(ext)) definitions = nativeDefinitions(ext, content)
    }
    const snapshot = { filePath, fileHash, definitions }
    this.cache.set(filePath, snapshot)
    return snapshot
  }

  diffSnapshots = diffSnapshots
  formatDefinitionDiff = formatDefinitionDiff
}

export function diffSnapshots(before: FileSymbolSnapshot, after: FileSymbolSnapshot): DefinitionDiff {
  const key = (d: IndexedDefinition) => `${d.kind}:${d.name}`
  // Match exact bodies first: overloads and Go methods can share a key.
  const previous = new Map<string, IndexedDefinition[]>()
  for (const d of before.definitions) {
    const group = previous.get(key(d))
    if (group) group.push(d)
    else previous.set(key(d), [d])
  }
  const diff: DefinitionDiff = { added: [], modified: [], removed: [], unchanged: [] }
  const changed: Array<{ definition: IndexedDefinition; index: number }> = []
  const outcomes: Array<'added' | 'modified' | 'unchanged'> = []
  for (let index = 0; index < after.definitions.length; index++) {
    const d = after.definitions[index]!
    const group = previous.get(key(d))
    const match = group?.findIndex((old) => old.bodyHash === d.bodyHash) ?? -1
    if (group && match >= 0) {
      group.splice(match, 1)
      outcomes[index] = 'unchanged'
      diff.unchanged.push(d)
    } else {
      outcomes[index] = 'added'
      changed.push({ definition: d, index })
    }
  }
  const remaining: typeof changed = []
  for (const entry of changed) {
    const group = previous.get(key(entry.definition))
    const match = group?.findIndex((old) => old.signature === entry.definition.signature) ?? -1
    if (group && match >= 0) {
      group.splice(match, 1)
      outcomes[entry.index] = 'modified'
    } else {
      remaining.push(entry)
    }
  }
  for (const entry of remaining) {
    if (previous.get(key(entry.definition))?.pop()) outcomes[entry.index] = 'modified'
  }
  for (let index = 0; index < after.definitions.length; index++) {
    const d = after.definitions[index]!
    if (outcomes[index] === 'modified') diff.modified.push(d)
    else if (outcomes[index] === 'added') diff.added.push(d)
  }
  previous.forEach((group) => diff.removed.push(...group))
  return diff
}

export function formatDefinitionDiff(diff: DefinitionDiff): string {
  const render = (mark: string, d: IndexedDefinition) => `${mark} ${d.kind} ${d.name} L${d.startLine}-${d.endLine}`
  return [
    ...diff.added.map((d) => render('+', d)),
    ...diff.modified.map((d) => render('~', d)),
    ...diff.removed.map((d) => render('-', d)),
  ].join('\n')
}
