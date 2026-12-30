import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { DefinitionSymbolIndex, diffSnapshots, formatDefinitionDiff } from '../src/symbol-index'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')

function extract(path: string, ...lines: string[]) {
  return new DefinitionSymbolIndex().indexContent(path, lines.join('\n')).definitions
}

describe('DefinitionSymbolIndex', () => {
  test('hashes exact file contents, reuses the last snapshot per path and normalizes definition lines', () => {
    const index = new DefinitionSymbolIndex()
    const text = 'import "./x"\r\nfunction f() {  \r\n  return 1\r\n}\r\n'
    const snapshot = index.indexContent('x.ts', text)
    expect(snapshot.fileHash).toBe(hash(text))
    expect(snapshot.definitions[0].bodyHash).toBe(hash('function f() {\nreturn 1\n}'))
    expect(index.indexContent('y.ts', text)).not.toBe(snapshot)
    expect(index.indexContent('x.ts', text)).toBe(snapshot)
    const edited = index.indexContent('x.ts', text.replace('1', '2'))
    expect(edited.definitions[0].bodyHash).not.toBe(snapshot.definitions[0].bodyHash)
    expect(index.indexContent('x.ts', text)).not.toBe(snapshot)
  })

  test('ignores unknown formats, binary data and files over the UTF-8 byte limit', () => {
    const text = 'fn f() {}'
    expect(extract('file.txt', text)).toEqual([])
    expect(extract('file.rs', text, '\0')).toEqual([])
    const limit = text.padEnd(1024 * 1024, ' ')
    expect(extract('file.rs', limit)).toHaveLength(1)
    expect(extract('file.rs', limit.slice(0, -1) + 'é')).toEqual([])
  })

  test('indexes TypeScript declarations, not nested declarations or literal/comment braces', () => {
    const defs = extract(
      'module.ts',
      'export interface Item { value: number }',
      'type Result = { item: Item }',
      'enum State { New, Old }',
      'export class Box { method() { return "}" } }',
      'export async function read(',
      '  opt: { id: number },',
      '): Promise<Result> {',
      '  const text = `} ${opt.id}` // }',
      '  /* }',
      '  function fake() {} */',
      '  function inner() { return /}/ }',
      '  return { item: { value: 1 } }',
      '}',
      'export const answer = 42;',
    )
    expect(defs.map((d) => `${d.kind}:${d.name}`)).toEqual([
      'interface:Item',
      'type:Result',
      'enum:State',
      'class:Box',
      'function:read',
      'const:answer',
    ])
    expect(defs[4]).toMatchObject({
      startLine: 5,
      endLine: 13,
      signature: 'export async function read( opt: { id: number }, ): Promise<Result>',
    })
  })

  for (const ext of ['js', 'jsx', 'tsx']) {
    test(`indexes top-level .${ext} declarations`, () => {
      const defs = extract(
        `view.${ext}`,
        'export const view = () => {',
        '  return <p title="}">{"{"}</p>',
        '}',
        'function done() {} class Last {}',
      )
      expect(defs.map((d) => [d.name, d.startLine, d.endLine])).toEqual([
        ['view', 1, 3],
        ['done', 4, 4],
        ['Last', 4, 4],
      ])
    })
  }

  test('Rust lifetimes, raw strings, nested comments and impl methods do not leak into the index', () => {
    const defs = extract(
      'lib.rs',
      'pub struct Item(u8);',
      'enum Tag { A, B }',
      'pub trait Read { fn get(&self); }',
      'impl Item { fn private() {} }',
      "pub(crate) async fn read<'a>(s: &'a str)",
      '{',
      '  let x = r##" } " } "##;',
      "  let ch = '}'; /* outer /* } */ } */",
      '  if true { return; } // }',
      '}',
      'pub const COUNT: usize = 1;',
    )
    expect(defs.map((d) => [d.kind, d.name])).toEqual([
      ['struct', 'Item'],
      ['enum', 'Tag'],
      ['trait', 'Read'],
      ['function', 'read'],
      ['const', 'COUNT'],
    ])
    expect(defs[3]).toMatchObject({ startLine: 5, endLine: 10 })
  })

  test('Rust const-qualified unsafe functions are functions, not const items', () => {
    const defs = extract(
      'lib.rs',
      'pub const unsafe fn a(p: *const u8) -> u8 { *p }',
      'pub fn b() {}',
      'pub struct C;',
    )
    expect(defs.map((d) => [d.kind, d.name])).toEqual([
      ['function', 'a'],
      ['function', 'b'],
      ['struct', 'C'],
    ])
  })

  test('Python dedents outside multiline strings and continuations, ignoring locals and methods', () => {
    const defs = extract(
      'service.py',
      '# def fake(): pass',
      'async def load(',
      '    name: str,',
      '):',
      '    """doc',
      'def not_a_function():',
      '"""',
      '    def inner(): pass',
      '    return (',
      '        name  # )',
      ')',
      '',
      'class Service:',
      '    def run(self): pass',
      'done = True',
      'def last(): pass',
    )
    expect(defs.map((d) => [d.kind, d.name, d.startLine, d.endLine])).toEqual([
      ['function', 'load', 2, 11],
      ['class', 'Service', 13, 14],
      ['function', 'last', 16, 16],
    ])
  })

  test('Rust multi-line headers, generic lists and const expressions stay intact', () => {
    const defs = extract(
      'lib.rs',
      'pub fn map<T>(value: T) -> Result<T, String>',
      'where',
      '    T: Clone,',
      '{',
      '    Ok(value.clone())',
      '}',
      'pub fn wrap<',
      '    T,',
      '>(value: T) -> T {',
      '    value',
      '}',
      'pub const TOTAL: usize = 1',
      '    + 2;',
      'pub const TABLE: [u8; 2] = [',
      '    3,',
      '    4,',
      '];',
      'pub const LIMIT: Config = Config {',
      '    retries: 2,',
      '};',
      '#[derive(Debug)]',
      'pub struct Item { id: usize }',
    )
    expect(defs.map((d) => [d.kind, d.name, d.startLine, d.endLine])).toEqual([
      ['function', 'map', 1, 6],
      ['function', 'wrap', 7, 11],
      ['const', 'TOTAL', 12, 13],
      ['const', 'TABLE', 14, 17],
      ['const', 'LIMIT', 18, 20],
      ['struct', 'Item', 22, 22],
    ])
    expect(defs[0]!.signature).toContain('Result<T, String> where T: Clone,')
    expect(defs[1]!.signature).toBe('pub fn wrap< T, >(value: T) -> T')
    expect(defs[2]!.bodyHash).not.toBe(extract('lib.rs', 'pub const TOTAL: usize = 1', '    + 3;')[0]!.bodyHash)
    expect(defs[4]!.bodyHash).not.toBe(
      extract('lib.rs', 'pub const LIMIT: Config = Config {', '    retries: 3,', '};')[0]!.bodyHash,
    )
  })

  test('Blood multi-line headers and where clauses stay intact', () => {
    const defs = extract(
      'main.blood',
      'pub fn convert<T>(value: T) -> T',
      'where',
      '    T: Clone,',
      '{',
      '    value',
      '}',
      'fn after() {}',
    )
    expect(defs.map((d) => [d.kind, d.name, d.startLine, d.endLine])).toEqual([
      ['function', 'convert', 1, 6],
      ['function', 'after', 7, 7],
    ])
    expect(defs[0]!.signature).toContain('where T: Clone,')
  })

  test('Go receiver functions, named types and raw strings', () => {
    const defs = extract(
      'main.go',
      'package main',
      'type ID int',
      'type Box[T any] struct { value T }',
      'type Reader interface { Read() string }',
      'func (b Box[T]) Read() string {',
      '  return `}',
      'func fake() {`',
      '}',
      'func main() {}',
    )
    expect(defs.map((d) => [d.kind, d.name, d.endLine])).toEqual([
      ['type', 'ID', 2],
      ['struct', 'Box', 3],
      ['interface', 'Reader', 4],
      ['function', 'Read', 8],
      ['function', 'main', 9],
    ])
  })

  test('Go anonymous struct and interface return types stay in the signature', () => {
    const defs = extract(
      'main.go',
      'package main',
      'func (c *T) Done() <-chan struct{} {',
      '    return nil',
      '}',
      'func f() map[string]interface{} {',
      '    return nil',
      '}',
      'func next() int { return 1 }',
    )
    expect(defs.map((d) => [d.kind, d.name, d.startLine, d.endLine])).toEqual([
      ['function', 'Done', 2, 4],
      ['function', 'f', 5, 7],
      ['function', 'next', 8, 8],
    ])
    expect(defs[0]!.signature).toBe('func (c *T) Done() <-chan struct{}')
    expect(defs[1]!.signature).toBe('func f() map[string]interface{}')
  })

  test('Python hashes preserve indentation across loop boundaries', () => {
    const index = new DefinitionSymbolIndex()
    const before = index.indexContent(
      'find.py',
      ['def find(xs):', '    for x in xs:', '        work(x)', '        return x'].join('\n'),
    )
    const after = index.indexContent(
      'find.py',
      ['def find(xs):', '    for x in xs:', '        work(x)', '    return x'].join('\n'),
    )
    expect(after.definitions[0]!.bodyHash).not.toBe(before.definitions[0]!.bodyHash)
    const diff = diffSnapshots(before, after)
    expect(diff.modified).toEqual(after.definitions)
    expect(diff.unchanged).toEqual([])
  })

  test('Blood capability lists stay in the signature and the hash includes the actual body', () => {
    const text = [
      'effect Store { fn get(); }',
      'pub struct Request { id: Id }',
      'enum Error { Missing }',
      'trait Runner { fn run(); }',
      'pub fn load(id: Id) -> Request',
      '  needs { Store,',
      '          Clock }',
      '  fails Error {',
      '    log("}"); /* } */',
      '    get(id)',
      '}',
      'fn save() needs Store fails WriteError { put(); }',
    ]
    const defs = extract('main.blood', ...text)
    expect(defs.map((d) => d.kind)).toEqual(['effect', 'struct', 'enum', 'trait', 'function', 'function'])
    expect(defs[4]).toMatchObject({
      name: 'load',
      startLine: 5,
      endLine: 11,
      effects: ['Store', 'Clock', 'Error'],
      signature: 'pub fn load(id: Id) -> Request needs { Store, Clock } fails Error',
    })
    expect(defs[5].effects).toEqual(['Store', 'WriteError'])
    text[9] = '    get(other)'
    expect(extract('main.blood', ...text)[4].bodyHash).not.toBe(defs[4].bodyHash)
  })
})

describe('definition diffs', () => {
  test('matches unchanged overloads before pairing edits to the same name', () => {
    const index = new DefinitionSymbolIndex()
    const overload = 'function send(n: number): void;'
    const before = index.indexContent('m.ts', `${overload}\nfunction send(n: any) {}`)
    const after = index.indexContent('m.ts', `function send(n: any) { log(n) }\n${overload}`)
    expect(diffSnapshots(before, after)).toEqual({
      unchanged: [after.definitions[1]],
      modified: [after.definitions[0]],
      added: [],
      removed: [],
    })
  })

  test('pairs same-name modified definitions by signature before falling back to order', () => {
    const index = new DefinitionSymbolIndex()
    const before = index.indexContent('m.go', 'func (a *A) Close() error { return a.close() }')
    const after = index.indexContent(
      'm.go',
      'func (b *B) Close() error { return b.close() }\nfunc (a *A) Close() error { return a.shutdown() }',
    )
    const diff = diffSnapshots(before, after)
    expect(diff.modified).toEqual([after.definitions[1]])
    expect(diff.added).toEqual([after.definitions[0]])
    expect(diff.removed).toEqual([])
  })

  test('ignores moves and reports only changed identities with current locations', () => {
    const index = new DefinitionSymbolIndex()
    const before = index.indexContent('m.ts', 'function same() {}\nfunction edit() { return 0 }\nclass Old {}')
    const after = index.indexContent(
      'm.ts',
      'import "x"\n'.repeat(20) + 'function same() {}\nfunction edit() { return 1 }\ntype Old = string',
    )
    const diff = index.diffSnapshots(before, after)
    expect(diff).toEqual({
      added: [after.definitions[2]],
      modified: [after.definitions[1]],
      removed: [before.definitions[2]],
      unchanged: [after.definitions[0]],
    })
    expect(index.formatDefinitionDiff(diff)).toBe('+ type Old L23-23\n~ function edit L22-22\n- class Old L3-3')
    expect(formatDefinitionDiff(diffSnapshots(after, after))).toBe('')
  })
})
