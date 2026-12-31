// Characters the bitmap fonts lack, such as Chinese or emoji, are drawn by the
// phone's own fonts.

let context: CanvasRenderingContext2D | null | undefined

// A character may stick out of its cells a little; only then is it shrunk.
const FONT_SHARE = 0.85

export function drawWithPhoneFont(char: string, width: number, height: number): Float32Array | null {
  if (typeof document === 'undefined') return null
  context ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  if (!context) return null
  context.canvas.width = width
  context.canvas.height = height
  context.font = `${Math.round(height * FONT_SHARE)}px sans-serif`
  context.textAlign = 'center'
  context.textBaseline = 'middle'
  context.fillStyle = '#fff'
  context.fillText(char, width / 2, height / 2 + 1, width)
  const { data } = context.getImageData(0, 0, width, height)
  // Brightness times opacity, so that emoji keep their inner lines.
  return Float32Array.from({ length: width * height }, (_, i) =>
    (Math.max(data[i * 4]!, data[i * 4 + 1]!, data[i * 4 + 2]!) / 255) * (data[i * 4 + 3]! / 255),
  )
}
