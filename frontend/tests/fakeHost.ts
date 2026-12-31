import UPNG from 'upng-js'
import { getAdvW, getTextWidth } from '@evenrealities/pretext'
import { DISPLAY_H, DISPLAY_W, TEXT_LINE_H } from '../src/glass/display/geometry'
import type { GlassesHost } from '../src/glass/display/driver'

// A stand-in for the Even app and the glasses. It holds what the glasses would
// show and enforces the limits Even Hub documents.

interface Container {
  containerID?: number
  containerName?: string
  xPosition?: number
  yPosition?: number
  width?: number
  height?: number
  content?: string
  isEventCapture?: number
}

type Page = { containerTotalNum?: number; textObject?: Container[]; imageObject?: Container[] }

export class FakeHost implements GlassesHost {
  calls: string[] = []
  texts = new Map<number, Container>()
  images = new Map<number, Container & { levels?: Uint8Array }>()
  delays: Record<string, number> = {}
  failing = new Set<string>()
  startUpResult = 0
  private isBusy = false
  private isStarted = false

  private async call(name: string): Promise<boolean> {
    if (this.isBusy) throw new Error(`${name}: called while another call is running`)
    this.isBusy = true
    this.calls.push(name)
    await new Promise((resolve) => setTimeout(resolve, this.delays[name] ?? 0))
    this.isBusy = false
    return !this.failing.has(name)
  }

  private load(page: Page, maxText: number): void {
    const { textObject = [], imageObject = [] } = page
    const all = [...textObject, ...imageObject]
    const check = (ok: boolean, message: string) => {
      if (!ok) throw new Error(message)
    }
    check(page.containerTotalNum === all.length && all.length <= 12, 'container count')
    check(textObject.length <= 8 && imageObject.length <= 4, 'containers per kind')
    check(textObject.filter((text) => text.isEventCapture === 1).length === 1, 'one container takes the input')
    check(new Set(all.map((one) => one.containerID)).size === all.length, 'unique ids')
    check(new Set(all.map((one) => one.containerName)).size === all.length, 'unique names')
    for (const { containerName, xPosition: x, yPosition: y, width, height } of all) {
      check(containerName!.length <= 16, 'name length')
      check(x! >= 0 && y! >= 0 && x! + width! <= DISPLAY_W && y! + height! <= DISPLAY_H, 'inside the display')
    }
    for (const { width, height } of imageObject) {
      check(width! >= 20 && width! <= 288 && height! >= 20 && height! <= 144, 'image size')
    }
    for (const { content } of textObject) check(content!.length <= maxText, 'text length')
    this.texts = new Map(textObject.map((text) => [text.containerID!, { ...text }]))
    this.images = new Map(imageObject.map((image) => [image.containerID!, { ...image }]))
  }

  createStartUpPageContainer: GlassesHost['createStartUpPageContainer'] = async (page) => {
    const ok = await this.call('startUp')
    if (this.isStarted) throw new Error('startUp works once')
    this.isStarted = true
    if (ok && this.startUpResult === 0) this.load(page as Page, 1000)
    return this.startUpResult
  }

  rebuildPageContainer: GlassesHost['rebuildPageContainer'] = async (page) => {
    const ok = await this.call('rebuild')
    if (ok) this.load(page as Page, 1000)
    return ok
  }

  textContainerUpgrade: GlassesHost['textContainerUpgrade'] = async (update) => {
    const ok = await this.call('text')
    if (update.content!.length > 2000) throw new Error('text length')
    if (ok) this.texts.get(update.containerID!)!.content = update.content
    return ok
  }

  updateImageRawData: GlassesHost['updateImageRawData'] = async (update) => {
    const ok = await this.call('image')
    const container = this.images.get(update.containerID!)
    type Result = Awaited<ReturnType<GlassesHost['updateImageRawData']>>
    if (!ok || !container) return 'sendFailed' as Result
    const png = update.imageData as Uint8Array
    const image = UPNG.decode(png.slice().buffer as ArrayBuffer)
    if (image.width !== container.width || image.height !== container.height) return 'imageSizeInvalid' as Result
    const rgba = new Uint8Array(UPNG.toRGBA8(image)[0]!)
    container.levels = Uint8Array.from({ length: image.width * image.height }, (_, i) => Math.round(rgba[i * 4]! / 17))
    return 'success' as Result
  }

  // The images as the display would show them.
  pixels(): Uint8Array {
    const out = new Uint8Array(DISPLAY_W * DISPLAY_H)
    for (const { levels, xPosition: x, yPosition: y, width: w, height: h } of this.images.values()) {
      if (!levels) continue
      for (let row = 0; row < h!; row++) out.set(levels.subarray(row * w!, (row + 1) * w!), (y! + row) * DISPLAY_W + x!)
    }
    return out
  }

  // The visible text, and a check that it fits: nothing wraps, nothing is cut
  // off, and the firmware has a glyph for every character.
  text(): string {
    const [, visible] = [...this.texts.values()]
    if (!visible) return ''
    const lines = visible.content!.split('\n')
    if (lines.length * TEXT_LINE_H > visible.height!) throw new Error(`too many rows: ${lines.length}`)
    for (const line of lines) {
      for (const char of line) {
        if (!getAdvW(char.codePointAt(0)!)) throw new Error(`no glyph for "${char}" in "${line}"`)
      }
      const width = getTextWidth(line)
      if (width > visible.width!) throw new Error(`${width} px is too wide: "${line}"`)
    }
    return visible.content!
  }
}
