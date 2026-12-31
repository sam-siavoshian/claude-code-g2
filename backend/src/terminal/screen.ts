// Turns the lines of `tmux capture-pane -e` into runs of equally styled cells.
// tmux has already done the terminal emulation, so what arrives here is the
// finished screen: plain text plus SGR colour codes, one line per row.

export const STYLE = {
  bold: 1,
  dim: 2,
  italic: 4,
  underline: 8,
  inverse: 16,
  strike: 32,
  // The run is one character that takes two cells.
  wide: 64,
} as const

export const DEFAULT_COLOR = -1

// [column, text, foreground, background, style flags]. Colours are 0xRRGGBB or
// DEFAULT_COLOR. Every character of a run takes one cell, except in wide runs.
export type Run = [col: number, text: string, fg: number, bg: number, flags: number]

const BASE_COLORS = [
  0x000000, 0xcd3131, 0x0dbc79, 0xe5e510, 0x2472c8, 0xbc3fbc, 0x11a8cd, 0xe5e5e5,
  0x666666, 0xf14c4c, 0x23d18b, 0xf5f543, 0x3b8eea, 0xd670d6, 0x29b8db, 0xffffff,
]

export function paletteColor(index: number): number {
  if (index < 16) return BASE_COLORS[index] ?? DEFAULT_COLOR
  if (index >= 232) {
    const level = 8 + (Math.min(index, 255) - 232) * 10
    return (level << 16) | (level << 8) | level
  }
  const cube = index - 16
  const channel = (step: number) => (step === 0 ? 0 : 55 + step * 40)
  const [r, g, b] = [Math.floor(cube / 36), Math.floor(cube / 6) % 6, cube % 6]
  return (channel(r) << 16) | (channel(g) << 8) | channel(b)
}

interface Pen {
  fg: number
  bg: number
  flags: number
}

// Reads the colour after a 38 or 48: "5;n" or "2;r;g;b".
function extendedColor(params: number[], at: number): { color: number; used: number } {
  if (params[at] === 5) return { color: paletteColor(params[at + 1] ?? 0), used: 2 }
  if (params[at] === 2) {
    const [r = 0, g = 0, b = 0] = params.slice(at + 1, at + 4)
    return { color: ((r & 255) << 16) | ((g & 255) << 8) | (b & 255), used: 4 }
  }
  return { color: DEFAULT_COLOR, used: 1 }
}

function applySgr(pen: Pen, body: string): void {
  const params = body.split(/[;:]/).map((part) => Number(part) || 0)
  for (let i = 0; i < params.length; i++) {
    const code = params[i]!
    if (code === 0) Object.assign(pen, { fg: DEFAULT_COLOR, bg: DEFAULT_COLOR, flags: 0 })
    else if (code === 1) pen.flags |= STYLE.bold
    else if (code === 2) pen.flags |= STYLE.dim
    else if (code === 3) pen.flags |= STYLE.italic
    else if (code === 4) pen.flags |= STYLE.underline
    else if (code === 7) pen.flags |= STYLE.inverse
    else if (code === 9) pen.flags |= STYLE.strike
    else if (code === 22) pen.flags &= ~(STYLE.bold | STYLE.dim)
    else if (code === 23) pen.flags &= ~STYLE.italic
    else if (code === 24) pen.flags &= ~STYLE.underline
    else if (code === 27) pen.flags &= ~STYLE.inverse
    else if (code === 29) pen.flags &= ~STYLE.strike
    else if (code >= 30 && code <= 37) pen.fg = paletteColor(code - 30)
    else if (code === 39) pen.fg = DEFAULT_COLOR
    else if (code >= 40 && code <= 47) pen.bg = paletteColor(code - 40)
    else if (code === 49) pen.bg = DEFAULT_COLOR
    else if (code >= 90 && code <= 97) pen.fg = paletteColor(code - 90 + 8)
    else if (code >= 100 && code <= 107) pen.bg = paletteColor(code - 100 + 8)
    else if (code === 38 || code === 48) {
      const { color, used } = extendedColor(params, i + 1)
      if (code === 38) pen.fg = color
      else pen.bg = color
      i += used
    }
  }
}

// tmux writes line-drawing cells as letters between SO and SI.
const LINE_DRAWING: Record<string, string> = {
  '`': '◆', a: '▒', f: '°', g: '±', j: '┘', k: '┐', l: '┌', m: '└', n: '┼', o: '⎺', p: '⎻',
  q: '─', r: '⎼', s: '⎽', t: '├', u: '┤', v: '┴', w: '┬', x: '│', y: '≤', z: '≥', '{': 'π',
  '|': '≠', '}': '£', '~': '·',
}

// CSI ... letter | OSC ... (BEL | ESC \) | any other two-character escape | one character
// eslint-disable-next-line no-control-regex
const TOKEN = /\x1b\[([0-9;:?]*)([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b.|[\s\S]/gu

const isPlain = (run: Run) => run[3] === DEFAULT_COLOR && !(run[4] & (STYLE.inverse | STYLE.underline | STYLE.strike))

// Parses a whole capture. Styles carry over from one line to the next.
export function parseCapture(lines: readonly string[]): Run[][] {
  const pen: Pen = { fg: DEFAULT_COLOR, bg: DEFAULT_COLOR, flags: 0 }
  let lineDrawing = false
  return lines.map((line) => {
    const runs: Run[] = []
    let col = 0
    for (const match of line.matchAll(TOKEN)) {
      let char = match[0]
      if (match[2]) {
        if (match[2] === 'm') applySgr(pen, match[1]!)
        continue
      }
      if (char === '\x0e' || char === '\x0f') {
        lineDrawing = char === '\x0e'
        continue
      }
      if (char < ' ' || (char >= '\x7f' && char < '\xa0') || char.startsWith('\x1b')) continue
      if (lineDrawing) char = LINE_DRAWING[char] ?? char
      const width = Bun.stringWidth(char, { ambiguousIsNarrow: true })
      // Combining marks take no cell of their own and are left out.
      if (width === 0) continue
      const flags = pen.flags | (width === 2 ? STYLE.wide : 0)
      const last = runs.at(-1)
      if (last && width === 1 && last[2] === pen.fg && last[3] === pen.bg && last[4] === flags) last[1] += char
      else runs.push([col, char, pen.fg, pen.bg, flags])
      col += width
    }
    // Trailing blanks matter only where they are visibly coloured.
    while (runs.length > 0 && isPlain(runs.at(-1)!)) {
      const last = runs.at(-1)!
      last[1] = last[1].trimEnd()
      if (last[1]) break
      runs.pop()
    }
    return runs
  })
}

export function plainText(runs: readonly Run[]): string {
  let text = ''
  let col = 0
  for (const [start, content, , , flags] of runs) {
    text += ' '.repeat(Math.max(0, start - col)) + content
    col = start + (flags & STYLE.wide ? 2 : [...content].length)
  }
  return text
}
