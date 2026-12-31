import { CLAUDE_ICON_SIZE } from './display/icons'
import { LEVELS } from './display/geometry'

// Loads the Claude logo and scales it to the size of a row icon, as the
// display's grey levels.
export async function loadClaudeLogo(): Promise<Uint8Array | null> {
  try {
    const image = new Image()
    image.src = '/claudecode-color.png'
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = CLAUDE_ICON_SIZE
    const context = canvas.getContext('2d')
    if (!context) return null
    context.imageSmoothingQuality = 'high'
    context.drawImage(image, 0, 0, CLAUDE_ICON_SIZE, CLAUDE_ICON_SIZE)
    const { data } = context.getImageData(0, 0, CLAUDE_ICON_SIZE, CLAUDE_ICON_SIZE)
    // The logo is one colour, so its shape is in the transparency.
    return Uint8Array.from({ length: CLAUDE_ICON_SIZE ** 2 }, (_, i) =>
      Math.round((data[i * 4 + 3]! / 255) * (LEVELS - 1)),
    )
  } catch (err) {
    console.warn('[logo] failed:', err)
    return null
  }
}
