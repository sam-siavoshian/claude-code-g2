import { DEFAULT_COLOR, STYLE, type Run } from '../../terminal/types'
import type { Font } from './font'
import { DISPLAY_H, DISPLAY_W, LEVELS, SCROLL_STRIP_W } from './geometry'

// Paints a terminal screen, cell for cell, as the display's 16 grey levels.

export type Pixels = Uint8Array

export const newPixels = (): Pixels => new Uint8Array(DISPLAY_W * DISPLAY_H)

// How many cells of a font fit on the display.
export function gridOf(font: Font): { cols: number; rows: number } {
  return {
    cols: Math.floor((DISPLAY_W - SCROLL_STRIP_W) / font.width),
    rows: Math.floor(DISPLAY_H / font.height),
  }
}

export interface TerminalPicture {
  lines: readonly Run[][]
  // Column at the left edge, for terminals wider than the display.
  firstCol: number
  cursor: { x: number; y: number } | null
  // Position in the scrollback, 0 to 1; null when there is nothing to scroll.
  scroll: { start: number; size: number } | null
  // A message over the last row.
  note: string | null
}

// Draws characters the bitmap font lacks (Chinese, emoji): coverage per pixel,
// 0 to 1. Without one, or if it gives up, a box is drawn.
export type GlyphFallback = (char: string, width: number, height: number) => Float32Array | null

const MAX = LEVELS - 1
const TEXT_LEVEL = 11
const BOLD_LEVEL = 15
// Darker text cannot be read on a see-through display.
const MIN_TEXT_LEVEL = 6
const DIM = 0.6
// Backgrounds stay darker than text, so that they do not glare.
const MAX_BACKGROUND_LEVEL = 11
const MIN_CONTRAST = 5

function luminance(color: number): number {
  return (0.299 * ((color >> 16) & 255) + 0.587 * ((color >> 8) & 255) + 0.114 * (color & 255)) / 255
}

export function cellLevels(fg: number, bg: number, flags: number): { ink: number; paper: number } {
  let ink = fg === DEFAULT_COLOR ? TEXT_LEVEL : Math.max(MIN_TEXT_LEVEL, Math.round(luminance(fg) * MAX))
  let paper = bg === DEFAULT_COLOR ? 0 : Math.round(luminance(bg) * MAX_BACKGROUND_LEVEL)
  if (flags & STYLE.bold) ink = fg === DEFAULT_COLOR ? BOLD_LEVEL : Math.min(MAX, ink + 2)
  if (flags & STYLE.dim) ink = Math.max(MIN_TEXT_LEVEL, Math.round(ink * DIM))
  if (flags & STYLE.inverse) [ink, paper] = [paper, Math.min(ink, MAX_BACKGROUND_LEVEL)]
  if (Math.abs(ink - paper) < MIN_CONTRAST) {
    ink = paper > MAX / 2 ? Math.max(0, paper - 8) : Math.min(MAX, paper + 8)
  }
  return { ink, paper }
}

function fillRect(out: Pixels, x: number, y: number, w: number, h: number, level: number): void {
  const right = Math.min(DISPLAY_W, x + w)
  const bottom = Math.min(DISPLAY_H, y + h)
  for (let row = Math.max(0, y); row < bottom; row++) {
    if (right > x) out.fill(level, row * DISPLAY_W + Math.max(0, x), row * DISPLAY_W + right)
  }
}

const fallbackCache = new Map<string, Float32Array | null>()

function drawGlyph(
  out: Pixels, font: Font, char: string, cells: number, x: number, y: number, ink: number, paper: number,
  fallback?: GlyphFallback,
): void {
  const width = font.width * cells
  const bitmap = cells === 1 ? font.glyph(char.codePointAt(0)!) : undefined
  let coverage: ArrayLike<number> | null = bitmap ?? null
  if (!bitmap && fallback) {
    const key = `${width}x${font.height}${char}`
    let drawn = fallbackCache.get(key)
    if (drawn === undefined) {
      drawn = fallback(char, width, font.height)
      fallbackCache.set(key, drawn)
    }
    coverage = drawn
  }
  for (let row = 0; row < font.height; row++) {
    for (let col = 0; col < width; col++) {
      const at = (y + row) * DISPLAY_W + x + col
      if (coverage) {
        const share = coverage[row * width + col]!
        if (share > 0) out[at] = Math.round(paper + (ink - paper) * share)
      } else if (
        row >= 2 && row <= font.height - 3 && col >= 1 && col <= width - 2 &&
        (row === 2 || row === font.height - 3 || col === 1 || col === width - 2)
      ) {
        out[at] = ink
      }
    }
  }
}

export function paintTerminal(
  picture: TerminalPicture, font: Font, out: Pixels = newPixels(), fallback?: GlyphFallback,
): Pixels {
  const { cols, rows } = gridOf(font)
  out.fill(0)

  const drawCell = (char: string, col: number, row: number, cells: number, run: Run, inverted = false) => {
    const x = (col - picture.firstCol) * font.width
    if (row >= rows || x < 0 || col - picture.firstCol + cells > cols) return
    const { ink, paper } = cellLevels(run[2], run[3], inverted ? run[4] ^ STYLE.inverse : run[4])
    const y = row * font.height
    fillRect(out, x, y, font.width * cells, font.height, paper)
    if (char !== ' ') drawGlyph(out, font, char, cells, x, y, ink, paper, fallback)
    if (run[4] & STYLE.underline) fillRect(out, x, y + font.height - 1, font.width * cells, 1, ink)
    if (run[4] & STYLE.strike) fillRect(out, x, y + (font.height >> 1), font.width * cells, 1, ink)
  }

  picture.lines.forEach((runs, row) => {
    const { cursor } = picture
    let isCursorDrawn = cursor?.y !== row
    for (const run of runs) {
      const cells = run[4] & STYLE.wide ? 2 : 1
      let col = run[0]
      for (const char of run[1]) {
        const isCursor = !isCursorDrawn && cursor!.x >= col && cursor!.x < col + cells
        if (isCursor) isCursorDrawn = true
        drawCell(char, col, row, cells, run, isCursor)
        col += cells
      }
    }
    if (!isCursorDrawn) drawCell(' ', cursor!.x, row, 1, [0, '', DEFAULT_COLOR, DEFAULT_COLOR, 0], true)
  })

  if (picture.note) {
    const text = ` ${picture.note} `.slice(0, cols)
    const run: Run = [0, text, DEFAULT_COLOR, DEFAULT_COLOR, STYLE.inverse]
    ;[...text].forEach((char, i) => drawCell(char, picture.firstCol + i, rows - 1, 1, run))
  }

  if (picture.scroll) {
    const { start, size } = picture.scroll
    const thumb = Math.max(12, Math.round(size * DISPLAY_H))
    const top = Math.round(start * (DISPLAY_H - thumb))
    fillRect(out, DISPLAY_W - 5, 0, 1, DISPLAY_H, 3)
    fillRect(out, DISPLAY_W - 6, top, 3, thumb, TEXT_LEVEL)
  }
  return out
}
