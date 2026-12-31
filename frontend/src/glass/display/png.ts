import UPNG from 'upng-js'
import { LEVELS, type Rect } from './geometry'

// Cuts a rectangle out of a picture made of grey levels.
export function cut(pixels: Uint8Array, stride: number, { x, y, w, h }: Rect): Uint8Array {
  const out = new Uint8Array(w * h)
  for (let row = 0; row < h; row++) {
    const start = (y + row) * stride + x
    out.set(pixels.subarray(start, start + w), row * w)
  }
  return out
}

const LEVEL_STEP = 255 / (LEVELS - 1)

// The Even app takes PNGs. With at most 16 greys this comes out as a small
// 4-bit image with every pixel exact.
export function encodePng(levels: Uint8Array, width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(levels.length * 4)
  levels.forEach((level, i) => {
    rgba.fill(level * LEVEL_STEP, i * 4, i * 4 + 3)
    rgba[i * 4 + 3] = 255
  })
  return new Uint8Array(UPNG.encode([rgba.buffer as ArrayBuffer], width, height, 0))
}
