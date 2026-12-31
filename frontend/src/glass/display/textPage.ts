import { getAdvW, getTextWidth, pxTruncate } from '@evenrealities/pretext'
import { drawIcon, type IconName } from './icons'
import { ICON_COLUMN_W, DISPLAY_H, TEXT_LINE_H, TEXT_ROWS, TEXT_TOP, TEXT_W } from './geometry'

// Text pages: ten rows in the firmware's proportional font, each with an
// optional icon in front and an optional part at the right edge.

export interface TextRow {
  text: string
  right?: string
  icon?: IconName
}

// The firmware leaves out characters it has no glyph for, so they are swapped
// for ones it has.
const REPLACEMENTS: Record<string, string> = {
  '✓': '√', '✔': '√', '✗': '×', '✘': '×', '❯': '▶', '⏺': '●', '⏵': '▶', '⎿': '└', '✻': '*', '✳': '*', '✶': '*',
  '▓': '■', '░': '□', '█': '■', '\t': ' ', '\u00a0': ' ',
}

export function toFirmwareText(text: string): string {
  let result = ''
  for (const char of text) {
    const replaced = REPLACEMENTS[char] ?? char
    if (getAdvW(replaced.codePointAt(0)!) > 0) result += replaced
  }
  return result
}

const SPACE_W = getTextWidth(' ')
const MIN_GAP = 2 * SPACE_W
const RULE = /^\s*[─━]{3,}\s*$/

export function layoutRow(row: TextRow, width = TEXT_W): string {
  if (RULE.test(row.text)) {
    const char = row.text.trim()[0]!
    return char.repeat(Math.floor(width / getTextWidth(char)))
  }
  const right = toFirmwareText(row.right ?? '')
  const text = toFirmwareText(row.text)
  if (!right) return pxTruncate(text, width).trimEnd()
  const room = width - getTextWidth(right) - MIN_GAP
  const left = pxTruncate(text, room)
  // Kerning can shift the sum by a pixel or two; one space of slack takes it.
  const spaces = Math.max(2, Math.floor((width - getTextWidth(left) - getTextWidth(right)) / SPACE_W) - 1)
  return left + ' '.repeat(spaces) + right
}

export const layoutRows = (rows: readonly TextRow[]): string =>
  rows.slice(0, TEXT_ROWS).map((row) => layoutRow(row)).join('\n')

export function wrapText(text: string, width = TEXT_W): string[] {
  const lines: string[] = []
  let line = ''
  for (const word of toFirmwareText(text).split(/\s+/).filter(Boolean)) {
    const longer = line ? `${line} ${word}` : word
    if (getTextWidth(longer) <= width) {
      line = longer
      continue
    }
    if (line) lines.push(line)
    line = ''
    // A word wider than the display is cut.
    for (const char of word) {
      if (line && getTextWidth(line + char) > width) {
        lines.push(line)
        line = ''
      }
      line += char
    }
  }
  if (line) lines.push(line)
  return lines
}

// The icon column as grey levels, ICON_COLUMN_W x DISPLAY_H.
export function paintIcons(rows: readonly TextRow[]): Uint8Array {
  const out = new Uint8Array(ICON_COLUMN_W * DISPLAY_H)
  rows.slice(0, TEXT_ROWS).forEach(({ icon }, row) => {
    if (icon) drawIcon(out, icon, TEXT_TOP + row * TEXT_LINE_H)
  })
  return out
}
