import { ICON_COLUMN_W, TEXT_LINE_H } from './geometry'

export type IconName = 'claude' | 'computer' | 'computer-off' | 'shell' | 'voice'

const ICON_SIZE = 20
const BRIGHT = 13
const FAINT = 5

const DRAWINGS: Record<Exclude<IconName, 'claude' | 'computer-off'>, string[]> = {
  computer: [
    '..################..',
    '..#..............#..',
    '..#..............#..',
    '..#..............#..',
    '..#..............#..',
    '..#..............#..',
    '..#..............#..',
    '..#..............#..',
    '..#..............#..',
    '..################..',
    '....................',
    '####################',
    '.##################.',
  ],
  shell: [
    '####################',
    '#..................#',
    '#..##..............#',
    '#...##.............#',
    '#....##............#',
    '#.....##...........#',
    '#....##............#',
    '#...##.............#',
    '#..##...#######....#',
    '#..................#',
    '#..................#',
    '####################',
  ],
  voice: [
    '........####........',
    '.......######.......',
    '.......######.......',
    '.......######.......',
    '.......######.......',
    '....#..######..#....',
    '....#..######..#....',
    '....#..######..#....',
    '....##..####..##....',
    '.....##......##.....',
    '......########......',
    '.........##.........',
    '.........##.........',
    '......########......',
  ],
}

// Loaded from the PNG when the app starts (see ../logo.ts).
let claudeLogo: Uint8Array | null = null

export function setClaudeLogo(levels: Uint8Array): void {
  claudeLogo = levels
}

export const CLAUDE_ICON_SIZE = ICON_SIZE

// `top` is the top of the icon's row. The column is ICON_COLUMN_W wide.
export function drawIcon(out: Uint8Array, name: IconName, top: number): void {
  const left = (ICON_COLUMN_W - ICON_SIZE) / 2
  if (name === 'claude') {
    if (!claudeLogo) return
    const y = top + Math.floor((TEXT_LINE_H - ICON_SIZE) / 2)
    for (let i = 0; i < claudeLogo.length; i++) {
      out[(y + Math.floor(i / ICON_SIZE)) * ICON_COLUMN_W + left + (i % ICON_SIZE)] = claudeLogo[i]!
    }
    return
  }
  const drawing = DRAWINGS[name === 'computer-off' ? 'computer' : name]
  const level = name === 'computer-off' ? FAINT : BRIGHT
  const y = top + Math.floor((TEXT_LINE_H - drawing.length) / 2)
  drawing.forEach((line, row) => {
    for (let col = 0; col < line.length; col++) {
      if (line[col] === '#') out[(y + row) * ICON_COLUMN_W + left + col] = level
    }
  })
}
