import {
  CreateStartUpPageContainer, ImageContainerProperty, ImageRawDataUpdate, RebuildPageContainer,
  TextContainerProperty, TextContainerUpgrade, type EvenAppBridge,
} from '@evenrealities/even_hub_sdk'
import {
  DISPLAY_H, DISPLAY_W, ICON_COLUMN_W, ICON_TILES, TERMINAL_TILES, TEXT_LINE_H, TEXT_ROWS, TEXT_TOP, TEXT_W,
  TEXT_X, type Rect,
} from './geometry'
import { cut, encodePng } from './png'
import type { QuestionMark } from '../../terminal/answerGuard'

// A part of a page, by pixel rows, whose arrival on the glasses is reported.
export interface PageMark extends QuestionMark {
  top: number
  bottom: number
}

export type GlassPage = (
  // Text beside a column of icons (ICON_COLUMN_W x DISPLAY_H grey levels).
  | { kind: 'text'; text: string; icons: Uint8Array }
  // A whole picture (DISPLAY_W x DISPLAY_H grey levels).
  | { kind: 'terminal'; pixels: Uint8Array }
) & { mark?: PageMark }

export type GlassesHost = Pick<
  EvenAppBridge,
  'createStartUpPageContainer' | 'rebuildPageContainer' | 'textContainerUpgrade' | 'updateImageRawData'
>

const INPUT_ID = 1
const TEXT_ID = 2
const FIRST_IMAGE_ID = 10
// The start-up call takes this much text, later ones twice as much.
const MAX_TEXT = 1000
const MAX_UPGRADE = 2000

const CALL_TIMEOUT_MS = 6_000
const RETRY_MS = 400
const MAX_RETRY_MS = 5_000
const MAX_IMAGE_FAILURES = 4

const imageId = (index: number) => FIRST_IMAGE_ID + index
const imageName = (index: number) => `tile${index}`

// Input goes to an empty text container over the whole display: with nothing
// to scroll in it, every swipe is reported at once.
const inputContainer = () =>
  new TextContainerProperty({
    containerID: INPUT_ID, containerName: 'input', isEventCapture: 1, content: ' ',
    xPosition: 0, yPosition: 0, width: DISPLAY_W, height: DISPLAY_H, borderWidth: 0, paddingLength: 0,
  })

const imageContainer = ({ x, y, w, h }: Rect, index: number) =>
  new ImageContainerProperty({
    containerID: imageId(index), containerName: imageName(index), xPosition: x, yPosition: y, width: w, height: h,
  })

const tilesOf = (page: GlassPage) => (page.kind === 'text' ? ICON_TILES : TERMINAL_TILES)

// The icon tiles are cut from a column of their own, which starts at x = 0.
function tilePixels(page: GlassPage, index: number): Uint8Array {
  const tile = tilesOf(page)[index]!
  return page.kind === 'text'
    ? cut(page.icons, ICON_COLUMN_W, { ...tile, x: 0 })
    : cut(page.pixels, DISPLAY_W, tile)
}

function isEqual(a: Uint8Array | null | undefined, b: Uint8Array): boolean {
  return !!a && a.length === b.length && a.every((value, i) => value === b[i])
}

function containersOf(page: GlassPage) {
  const text = [inputContainer()]
  if (page.kind === 'text') {
    text.push(
      new TextContainerProperty({
        containerID: TEXT_ID, containerName: 'text', isEventCapture: 0, content: page.text.slice(0, MAX_TEXT) || ' ',
        xPosition: TEXT_X, yPosition: TEXT_TOP, width: TEXT_W, height: TEXT_ROWS * TEXT_LINE_H,
        borderWidth: 0, paddingLength: 0,
      }),
    )
  }
  const images = tilesOf(page).map(imageContainer)
  return { containerTotalNum: text.length + images.length, textObject: text, imageObject: images }
}

interface Step {
  send(): Promise<boolean>
  // Notes the outcome. Not called if the glasses were cleared meanwhile.
  settle(ok: boolean): void
}

// Brings the glasses to the page last asked for. The Even app accepts one call
// at a time, and a picture takes far longer to send than Claude takes to
// change it. So there is no queue of pages: each step looks at what the
// glasses show now and what they should show, and sends the next difference.
export class GlassesDisplay {
  // Pictures keep failing; show the page as text instead.
  onImagesFail: () => void = () => {}
  // After each text change. The firmware answers those with stray swipes.
  onTextSent: () => void = () => {}
  // Which mark the glasses show in full, and in which version.
  onMarkShown: (id: number | null, version: number | null) => void = () => {}

  private wanted: GlassPage | null = null
  private shownKind: GlassPage['kind'] | null = null
  private shownText = ''
  private shownTiles: (Uint8Array | null)[] = []
  // The marks of the pages that the text and the tiles were sent for.
  private textMark: PageMark | undefined
  private tileMarks: (PageMark | undefined)[] = []
  private reported: { id: number | null; version: number | null } = { id: null, version: null }
  private tileTurn = 0
  private epoch = 0
  private isStarted = false
  private isRunning = false
  private isClosed = false
  private failures = 0
  private imageFailures = 0

  constructor(private readonly host: GlassesHost) {}

  show(page: GlassPage): void {
    this.wanted = page
    this.reportMark()
    if (!this.isRunning) void this.run()
  }

  // The glasses may have shown something else meanwhile: draw all of it again.
  redraw(): void {
    this.epoch++
    this.shownKind = null
    this.imageFailures = 0
    this.reportMark()
    if (this.wanted && !this.isRunning) void this.run()
  }

  close(): void {
    this.isClosed = true
  }

  private async run(): Promise<void> {
    this.isRunning = true
    while (!this.isClosed) {
      const step = this.nextStep()
      if (!step) break
      const { epoch } = this
      const ok = await withTimeout(step.send)
      if (epoch === this.epoch) step.settle(ok)
      this.reportMark()
      this.failures = ok ? 0 : this.failures + 1
      if (!ok) await sleep(Math.min(RETRY_MS * 2 ** (this.failures - 1), MAX_RETRY_MS))
    }
    this.isRunning = false
  }

  // Something else on the page may change all the time, so this looks only at
  // the parts that the mark covers, not at whether the whole page has arrived.
  private reportMark(): void {
    const page = this.wanted
    const mark = page?.mark
    const parts: (PageMark | undefined)[] = []
    if (mark && page.kind === this.shownKind) {
      if (page.kind === 'text') {
        if (page.text === this.shownText) this.textMark = mark
        parts.push(this.textMark)
      } else {
        TERMINAL_TILES.forEach(({ y, h }, index) => {
          if (y >= mark.bottom || y + h <= mark.top) return
          // Nothing to send if it looks the same as before.
          if (isEqual(this.shownTiles[index], tilePixels(page, index))) this.tileMarks[index] = mark
          parts.push(this.tileMarks[index])
        })
      }
    }
    const isShown = parts.length > 0 && parts.every((part) => part?.id === mark!.id)
    const isCurrent = isShown && parts.every((part) => part?.version === mark!.version)
    const [id, version] = [isShown ? mark!.id : null, isCurrent ? mark!.version : null]
    if (id === this.reported.id && version === this.reported.version) return
    this.reported = { id, version }
    this.onMarkShown(id, version)
  }

  // Layout first, then text, then one picture. Text is quick and pictures are
  // slow, so text never waits for more than the picture on its way.
  private nextStep(): Step | null {
    const page = this.wanted
    if (!page) return null
    if (this.shownKind !== page.kind) return this.layoutStep(page)
    if (page.kind === 'text' && page.text !== this.shownText) return this.textStep(page.text, page.mark)
    if (this.imageFailures >= MAX_IMAGE_FAILURES) return null
    const count = this.shownTiles.length
    for (let i = 0; i < count; i++) {
      const index = (this.tileTurn + i) % count
      const pixels = tilePixels(page, index)
      if (!isEqual(this.shownTiles[index], pixels)) return this.tileStep(page, index, pixels)
    }
    return null
  }

  private layoutStep(page: GlassPage): Step {
    const containers = containersOf(page)
    return {
      send: async () => {
        if (!this.isStarted) {
          // Works once per session, whatever the answer. After a reload of
          // this web page the glasses still have the old layout to rebuild.
          this.isStarted = true
          const result = await this.host.createStartUpPageContainer(new CreateStartUpPageContainer(containers))
          if (result === 0) return true
        }
        return this.host.rebuildPageContainer(new RebuildPageContainer(containers))
      },
      settle: (ok) => {
        if (!ok) return
        this.shownKind = page.kind
        this.shownText = page.kind === 'text' ? page.text : ''
        this.shownTiles = tilesOf(page).map(() => null)
        this.textMark = page.mark
        this.tileMarks = []
        this.tileTurn = 0
        this.imageFailures = 0
        this.onTextSent()
      },
    }
  }

  private textStep(text: string, mark?: PageMark): Step {
    return {
      send: () =>
        this.host.textContainerUpgrade(
          new TextContainerUpgrade({
            containerID: TEXT_ID, containerName: 'text', contentOffset: 0, contentLength: MAX_UPGRADE,
            content: text.slice(0, MAX_TEXT) || ' ',
          }),
        ),
      settle: (ok) => {
        this.shownText = text
        this.textMark = mark
        // The layout may be gone, so the next try starts from there.
        if (!ok) this.shownKind = null
        this.onTextSent()
      },
    }
  }

  private tileStep(page: GlassPage, index: number, pixels: Uint8Array): Step {
    const { w, h } = tilesOf(page)[index]!
    return {
      send: async () => {
        const update = new ImageRawDataUpdate({
          containerID: imageId(index), containerName: imageName(index), imageData: encodePng(pixels, w, h),
        })
        const result: string = await this.host.updateImageRawData(update)
        if (result !== 'success') console.warn('[display] image refused:', result)
        return result === 'success'
      },
      settle: (ok) => {
        // The other tiles get their turn before this one is sent again.
        this.tileTurn = index + 1
        if (ok) {
          this.shownTiles[index] = pixels
          this.tileMarks[index] = page.mark
          this.imageFailures = 0
        } else if (++this.imageFailures === MAX_IMAGE_FAILURES && page.kind === 'terminal') {
          this.onImagesFail()
        }
      },
    }
  }
}

async function withTimeout(send: () => Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  // A call made while the app is in the background may never be answered.
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), CALL_TIMEOUT_MS)
  })
  try {
    return await Promise.race([send(), timeout])
  } catch (err) {
    console.warn('[display] call failed:', err)
    return false
  } finally {
    clearTimeout(timer)
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
