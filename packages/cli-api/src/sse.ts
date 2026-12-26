export interface SseFrame {
  event?: string
  data: string
}

const FRAME_SEPARATOR = /\r?\n\r?\n/

export class SseParser {
  private buffer = ''

  push(chunk: string): SseFrame[] {
    this.buffer += chunk
    const frames: SseFrame[] = []

    // A skipped frame (ping, comment, [DONE]) must not end the loop: only a
    // missing separator means the rest of the buffer is still incomplete.
    let separator: RegExpExecArray | null
    while ((separator = FRAME_SEPARATOR.exec(this.buffer))) {
      const frame = this.parseFrame(this.buffer.slice(0, separator.index))
      this.buffer = this.buffer.slice(separator.index + separator[0].length)
      if (frame) frames.push(frame)
    }

    return frames
  }

  finish(): SseFrame[] {
    const remaining = this.buffer.trim()
    this.buffer = ''
    if (!remaining) return []

    const frame = this.parseFrame(remaining)
    return frame ? [frame] : []
  }

  private parseFrame(raw: string): SseFrame | null {
    const lines = raw.split(/\r?\n/)
    const dataLines: string[] = []
    let event: string | undefined

    for (const line of lines) {
      if (line.startsWith(':')) continue
      if (line.startsWith('event:')) {
        event = line.slice(6).trim()
        continue
      }
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^\s/, ''))
      }
    }

    if (event === 'ping') return null
    if (dataLines.length === 0) return null

    const data = dataLines.join('\n')
    if (data === '[DONE]') return null

    return { event, data }
  }
}
