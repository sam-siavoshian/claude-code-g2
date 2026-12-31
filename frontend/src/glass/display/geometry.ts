// The Even Hub display and what fits on it.

export const DISPLAY_W = 576
export const DISPLAY_H = 288

// The firmware's only font. It is proportional, so text pages are laid out by
// measured width (see textPage.ts).
export const TEXT_LINE_H = 27
export const TEXT_ROWS = 10

// The largest image container is 288x144 and a page may have four of them, so
// four cover the display exactly. That is how the terminal gets its own font.
export const TILE_W = 288
export const TILE_H = 144

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export const TERMINAL_TILES: readonly Rect[] = [
  { x: 0, y: 0, w: TILE_W, h: TILE_H },
  { x: TILE_W, y: 0, w: TILE_W, h: TILE_H },
  { x: 0, y: TILE_H, w: TILE_W, h: TILE_H },
  { x: TILE_W, y: TILE_H, w: TILE_W, h: TILE_H },
]

// Text pages: a column of icons on the left (two images, five rows each) and
// one text container beside it.
export const TEXT_TOP = (DISPLAY_H - TEXT_ROWS * TEXT_LINE_H) / 2
export const ICON_COLUMN_W = 24
const ICON_COLUMN_X = 4
export const TEXT_X = 34
export const TEXT_W = DISPLAY_W - TEXT_X - 6
export const ICON_TILES: readonly Rect[] = [
  { x: ICON_COLUMN_X, y: 0, w: ICON_COLUMN_W, h: TILE_H },
  { x: ICON_COLUMN_X, y: TILE_H, w: ICON_COLUMN_W, h: TILE_H },
]

// The terminal keeps a strip on the right for the scroll position.
export const SCROLL_STRIP_W = 14

export const LEVELS = 16
