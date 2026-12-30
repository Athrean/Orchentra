import React, { memo, useMemo } from 'react'
import { Box, Text } from 'ink'
import { useColumns, wrapWords } from '../columns'
import { THEME } from '../theme'
import type { Theme } from '../theme-registry'
import { parseMarkdown, type Block, type TableBlock } from '../markdown/parse'
import { tokenizeInline, type InlineToken } from '../markdown/inline'
import { splitAtStreamBoundary } from '../markdown/stream'
import { computeColumnWidths, inlineWidth, wrapCell, type CellAlign } from '../markdown/table'

export interface MarkdownViewProps {
  readonly width?: number
  readonly text: string
  /**
   * When true, defer rendering of the trailing partial block (open fence,
   * mid-paragraph) as plain text instead of styled markdown — avoids the
   * flicker of a half-typed code block being rendered as a closed box.
   */
  readonly streaming?: boolean
}

export function MarkdownView(props: MarkdownViewProps): React.ReactElement {
  const available = useColumns(props.width)
  const { blocks, pending } = useMemo(() => {
    const split = props.streaming ? splitAtStreamBoundary(props.text) : { safe: props.text, pending: '' }
    return { blocks: parseMarkdown(split.safe), pending: split.pending }
  }, [props.text, props.streaming])
  return (
    <Box width={available} flexDirection="column">
      {blocks.map((block, i) => (
        <BlockView key={i} block={block} width={available} theme={THEME} />
      ))}
      {pending.length > 0 &&
        (/^(?:[-*+] |\d+\. )/.test(pending) ? (
          <PendingList text={pending} width={available} />
        ) : (
          <Text>{pending}</Text>
        ))}
    </Box>
  )
}

function PendingList({ text, width }: { text: string; width: number }): React.ReactElement {
  return (
    <Box flexDirection="column">
      {text.split('\n').map((line, i) => {
        const marker = /^(?:[-*+] |\d+\. )/.exec(line)?.[0] ?? ''
        const room = width - marker.length
        return (
          <Box key={i}>
            <Text color={THEME.brand}>{marker}</Text>
            <Box width={room}>
              <Text>{wrapWords(line.slice(marker.length), room)}</Text>
            </Box>
          </Box>
        )
      })}
    </Box>
  )
}

/**
 * Memoized per block: `parseMarkdown` caches by input, so while only the
 * pending tail grows, finished blocks keep their identity and skip inline
 * lexing and table layout. `theme` is never read; it invalidates the memo.
 */
const BlockView = memo(function BlockView({
  block,
  width,
}: {
  readonly block: Block
  readonly width: number
  readonly theme: Theme
}): React.ReactElement {
  switch (block.kind) {
    case 'heading': {
      const color =
        block.level === 1
          ? THEME.brand
          : block.level === 2
            ? THEME.heading
            : block.level === 3
              ? THEME.headingAlt
              : undefined
      return (
        <Text bold color={color}>
          <Inline text={block.text} />
        </Text>
      )
    }
    case 'paragraph':
      return (
        <Text>
          <Inline text={block.text} />
        </Text>
      )
    case 'list':
      return (
        <Box flexDirection="column">
          {block.items.map((item, i) => (
            <Box key={i} flexDirection="row">
              <Text color={THEME.brand}>{block.ordered ? `${i + 1}. ` : '• '}</Text>
              <Box width={width - (block.ordered ? String(i + 1).length + 2 : 2)}>
                <Text>
                  <Inline text={item} width={width - (block.ordered ? String(i + 1).length + 2 : 2)} />
                </Text>
              </Box>
            </Box>
          ))}
        </Box>
      )
    case 'quote':
      return (
        <Box flexDirection="row">
          <Text color={THEME.quote}>{'│ '}</Text>
          <Box width={width - 2}>
            <Text color={THEME.quote} italic>
              <Inline text={block.text} />
            </Text>
          </Box>
        </Box>
      )
    case 'code': {
      const lines = block.text.split('\n')
      return (
        <Box flexDirection="column" borderStyle="round" borderColor={THEME.codeBorder} paddingX={1}>
          {block.lang ? (
            <Text color={THEME.brand} dimColor>
              {block.lang}
            </Text>
          ) : null}
          {lines.map((line, i) => (
            <Text key={i}>{line.length === 0 ? ' ' : line}</Text>
          ))}
        </Box>
      )
    }
    case 'table':
      return <TableView block={block} width={width} />
  }
})

function TableView({ block, width }: { readonly block: TableBlock; readonly width: number }): React.ReactElement {
  if (block.headers.length * 6 + 1 > width) {
    return (
      <Box flexDirection="column">
        {block.rows.map((row, i) => (
          <Box flexDirection="column" key={i} marginBottom={1}>
            {block.headers.map((header, c) => (
              <Text key={c}>
                <Text color={THEME.brand}>{header}: </Text>
                <Inline text={row[c] ?? ''} />
              </Text>
            ))}
          </Box>
        ))}
      </Box>
    )
  }
  const widths = computeColumnWidths(block.headers, block.rows, width)
  const border = THEME.codeBorder
  const rule = (l: string, mid: string, r: string): string => l + widths.map((w) => '─'.repeat(w + 2)).join(mid) + r
  return (
    <Box flexDirection="column">
      <Text color={border}>{rule('╭', '┬', '╮')}</Text>
      <TableRow cells={block.headers} widths={widths} aligns={block.aligns} border={border} header />
      <Text color={border}>{rule('├', '┼', '┤')}</Text>
      {block.rows.map((row, i) => (
        <TableRow key={i} cells={row} widths={widths} aligns={block.aligns} border={border} />
      ))}
      <Text color={border}>{rule('╰', '┴', '╯')}</Text>
    </Box>
  )
}

function TableRow(props: {
  readonly cells: readonly string[]
  readonly widths: readonly number[]
  readonly aligns: readonly CellAlign[]
  readonly border: string
  readonly header?: boolean
}): React.ReactElement {
  const wrapped = props.widths.map((w, c) => wrapCell(props.cells[c] ?? '', w))
  const height = wrapped.reduce((h, lines) => Math.max(h, lines.length), 1)
  const bar = <Text color={props.border}>│</Text>
  return (
    <Box flexDirection="column">
      {Array.from({ length: height }, (_, r) => (
        <Text key={r}>
          {props.widths.map((w, c) => {
            const seg = wrapped[c][r] ?? ''
            const pad = Math.max(0, w - Bun.stringWidth(seg))
            const content =
              r === 0 && wrapped[c].length === 1 && Bun.stringWidth(seg) === inlineWidth(props.cells[c] ?? '') ? (
                <Inline text={props.cells[c] ?? ''} />
              ) : (
                seg
              )
            const align = props.aligns[c] ?? 'left'
            const leftPad = align === 'right' ? pad : align === 'center' ? Math.floor(pad / 2) : 0
            const rightPad = pad - leftPad
            return (
              <React.Fragment key={c}>
                {bar}
                <Text>{` ${' '.repeat(leftPad)}`}</Text>
                {props.header ? (
                  <Text bold color={THEME.brand}>
                    {content}
                  </Text>
                ) : (
                  content
                )}
                <Text>{`${' '.repeat(rightPad)} `}</Text>
              </React.Fragment>
            )
          })}
          {bar}
        </Text>
      ))}
    </Box>
  )
}

function Inline({ text, width }: { readonly text: string; readonly width?: number }): React.ReactElement {
  const tokens = tokenizeInline(text)
  if (width && tokens.length === 1 && tokens[0].kind === 'text') return <Text>{wrapWords(text, width)}</Text>
  return (
    <>
      {tokens.map((tok, i) => (
        <InlineToken key={i} token={tok} />
      ))}
    </>
  )
}

function InlineToken({ token }: { readonly token: InlineToken }): React.ReactElement {
  switch (token.kind) {
    case 'text':
      return <Text>{token.value}</Text>
    case 'code':
      return (
        <Text color={THEME.inlineCode} backgroundColor={undefined}>
          {`\`${token.value}\``}
        </Text>
      )
    case 'bold':
      return (
        <Text bold color={THEME.strong}>
          {token.value}
        </Text>
      )
    case 'italic':
      return (
        <Text italic color={THEME.emphasis}>
          {token.value}
        </Text>
      )
    case 'link':
      return (
        <Text underline color={THEME.link}>
          {token.text}
          {token.text === token.href ? '' : ` (${token.href})`}
        </Text>
      )
  }
}
