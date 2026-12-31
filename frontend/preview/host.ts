import UPNG from 'upng-js'
import { getTextWidth } from '@evenrealities/pretext'
import { DISPLAY_H, DISPLAY_W, TEXT_LINE_H } from '../src/glass/display/geometry'

// Stands in for the Even app in a normal browser: takes the app's calls and
// draws what the glasses would show. Open http://localhost:5173/preview/ while
// `bun run dev` runs. It is not part of the build.
//
// Pictures are drawn pixel for pixel. Text is placed by the firmware's glyph
// widths but drawn in a font of the browser, since the firmware's own font is
// not published.

const SCALE = 2
const TEXT_FONT = `${20 * SCALE}px "Helvetica Neue", Arial, sans-serif`
const TEXT_LEVEL = 13

interface Container {
  containerID: number
  xPosition: number
  yPosition: number
  width: number
  height: number
  content?: string
  picture?: ImageData
}

type Call = { method: string; data?: Record<string, unknown> }

const canvas = document.querySelector<HTMLCanvasElement>('#glasses')!
const context = canvas.getContext('2d')!
context.imageSmoothingEnabled = false

let texts: Container[] = []
let images: Container[] = []
const storage = new Map(Object.entries(localStorage))

// The display is green on clear glass; black is see-through.
const green = (level: number) => `rgb(${level * 5}, ${level * 17}, ${level * 8})`

function draw(): void {
  context.fillStyle = '#000'
  context.fillRect(0, 0, DISPLAY_W * SCALE, DISPLAY_H * SCALE)
  for (const { picture, xPosition, yPosition } of images) {
    if (!picture) continue
    const { width, height, data } = picture
    for (let i = 0; i < width * height; i++) {
      const level = Math.round(data[i * 4]! / 17)
      if (!level) continue
      context.fillStyle = green(level)
      context.fillRect((xPosition + (i % width)) * SCALE, (yPosition + Math.floor(i / width)) * SCALE, SCALE, SCALE)
    }
  }
  context.fillStyle = green(TEXT_LEVEL)
  context.font = TEXT_FONT
  context.textBaseline = 'middle'
  context.textAlign = 'center'
  for (const { content = '', xPosition, yPosition } of texts) {
    content.split('\n').forEach((line, row) => {
      let before = ''
      for (const char of line) {
        const left = getTextWidth(before)
        before += char
        const width = getTextWidth(before) - left
        const x = xPosition + left + width / 2
        context.fillText(char, x * SCALE, (yPosition + (row + 0.5) * TEXT_LINE_H) * SCALE, (width + 1) * SCALE)
      }
    })
  }
}

function load(page: Record<string, unknown>): void {
  texts = (page.textObject ?? []) as Container[]
  images = (page.imageObject ?? []) as Container[]
}

async function answer({ method, data = {} }: Call): Promise<unknown> {
  switch (method) {
    case 'createStartUpPageContainer':
      load(data)
      draw()
      return 0
    case 'rebuildPageContainer':
      load(data)
      draw()
      return true
    case 'textContainerUpgrade': {
      const text = texts.find(({ containerID }) => containerID === data.containerID)
      if (text) text.content = data.content as string
      draw()
      return !!text
    }
    case 'updateImageRawData': {
      const image = images.find(({ containerID }) => containerID === data.containerID)
      if (!image) return 'sendFailed'
      const png = UPNG.decode(Uint8Array.from(data.imageData as number[]).buffer as ArrayBuffer)
      image.picture = new ImageData(new Uint8ClampedArray(UPNG.toRGBA8(png)[0]!), png.width, png.height)
      draw()
      return 'success'
    }
    case 'setLocalStorage':
      storage.set(data.key as string, data.value as string)
      localStorage.setItem(data.key as string, data.value as string)
      return true
    case 'getLocalStorage':
      return storage.get(data.key as string) ?? ''
    default:
      console.log('[preview]', method, data)
      return true
  }
}

Object.assign(window, {
  flutter_inappwebview: {
    callHandler: (_name: string, message: Call | string) =>
      answer(typeof message === 'string' ? (JSON.parse(message) as Call) : message),
  },
})
// The SDK looks for the host as soon as it is loaded.
await import('../src/main')
window.dispatchEvent(new Event('flutterInAppWebViewPlatformReady'))
