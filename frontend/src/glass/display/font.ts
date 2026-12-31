import { FONT_7X13, FONT_9X18, type FontData } from './fontData'

export interface Font {
  width: number
  height: number
  // Whether the pixel is set; undefined if the font lacks the character.
  glyph(code: number): Uint8Array | undefined
}

// Signs that no bitmap font here has, by their nearest look-alike.
const ALIASES: Record<number, number> = {
  0x23fa: 0x25cf, // ⏺ ●
  0x23f5: 0x25b6, // ⏵ ▶
  0x23f8: 0x2016, // ⏸ ‖
  0x29c9: 0x2750, // ⧉ ❐
  0x26a0: 0x25b2, // ⚠ ▲
  0x2705: 0x2713, // ✅ ✓
  0x274c: 0x2717, // ❌ ✗
  0x00a0: 0x20,
  0x202f: 0x20,
}

function loadFont(data: FontData): Font {
  const { width, height, ranges } = data
  const bits = Uint8Array.from(atob(data.bits), (char) => char.charCodeAt(0))
  const glyphBytes = Math.ceil((width * height) / 8)
  const offsets = new Map<number, number>()
  for (const [first, count] of ranges as [number, number][]) {
    for (let i = 0; i < count; i++) offsets.set(first + i, offsets.size * glyphBytes)
  }
  const cache = new Map<number, Uint8Array>()
  return {
    width,
    height,
    glyph(code) {
      const cached = cache.get(code)
      if (cached) return cached
      const offset = offsets.get(code) ?? offsets.get(ALIASES[code] ?? -1)
      if (offset === undefined) return undefined
      const pixels = new Uint8Array(width * height)
      for (let i = 0; i < pixels.length; i++) {
        pixels[i] = (bits[offset + (i >> 3)]! >> (7 - (i & 7))) & 1
      }
      cache.set(code, pixels)
      return pixels
    },
  }
}

export type TextSize = 'small' | 'large'

const fonts: Partial<Record<TextSize, Font>> = {}

export function terminalFont(size: TextSize): Font {
  return (fonts[size] ??= loadFont(size === 'small' ? FONT_7X13 : FONT_9X18))
}
