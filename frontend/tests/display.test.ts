import { describe, expect, test } from 'bun:test'
import { getTextWidth } from '@evenrealities/pretext'
import { GlassesDisplay, type GlassPage } from '../src/glass/display/driver'
import { terminalFont } from '../src/glass/display/font'
import { DISPLAY_H, DISPLAY_W, ICON_COLUMN_W, TERMINAL_TILES, TEXT_W } from '../src/glass/display/geometry'
import { cut, encodePng } from '../src/glass/display/png'
import { cellLevels, gridOf, newPixels, paintTerminal, type TerminalPicture } from '../src/glass/display/raster'
import { layoutRow, toFirmwareText, wrapText } from '../src/glass/display/textPage'
import { DEFAULT_COLOR, STYLE, type Run } from '../src/terminal/types'
import { FakeHost } from './fakeHost'

const plain = (text: string, flags = 0): Run => [0, text, DEFAULT_COLOR, DEFAULT_COLOR, flags]
const picture = (over: Partial<TerminalPicture>): TerminalPicture => ({
  lines: [], firstCol: 0, cursor: null, scroll: null, note: null, ...over,
})
const small = terminalFont('small')

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await Bun.sleep(2)
  }
}

describe('the grid', () => {
  test('80 columns and 22 rows fit in the small size, 62 by 16 in the large', () => {
    expect(gridOf(small)).toEqual({ cols: 80, rows: 22 })
    expect(gridOf(terminalFont('large'))).toEqual({ cols: 62, rows: 16 })
  })

  test('four tiles cover every pixel once', () => {
    const covered = newPixels()
    for (const { x, y, w, h } of TERMINAL_TILES) {
      for (let row = y; row < y + h; row++) for (let col = x; col < x + w; col++) covered[row * DISPLAY_W + col]!++
    }
    expect(covered.every((count) => count === 1)).toBe(true)
  })

  test('both fonts have the signs Claude Code draws with', () => {
    for (const size of ['small', 'large'] as const) {
      const font = terminalFont(size)
      for (const char of '⏺⎿✻✶✳✢✽·❯⏵⏸✔✓✗✘⚠⧉…│─╭╮╰╯├█▌▐▛▜▘▝░▒☐☒→↓↑•◯◉⠋⠙éñ€') {
        const glyph = font.glyph(char.codePointAt(0)!)
        expect({ char, ink: glyph?.some(Boolean) }).toEqual({ char, ink: true })
      }
    }
    expect(small.glyph('日'.codePointAt(0)!)).toBeUndefined()
  })
})

describe('painting', () => {
  // The levels of one cell, row by row.
  const cell = (pixels: Uint8Array, col: number, row: number, cells = 1) =>
    cut(pixels, DISPLAY_W, { x: col * small.width, y: row * small.height, w: small.width * cells, h: small.height })

  test('a character lands in its cell, pixel for pixel', () => {
    const pixels = paintTerminal(picture({ lines: [[], [[3, 'Ab', DEFAULT_COLOR, DEFAULT_COLOR, 0]]] }), small)
    const glyph = small.glyph(65)!
    expect([...cell(pixels, 3, 1)]).toEqual([...glyph].map((bit) => (bit ? 11 : 0)))
    expect(cell(pixels, 2, 1).every((level) => level === 0)).toBe(true)
    expect(cell(pixels, 5, 1).every((level) => level === 0)).toBe(true)
  })

  test('box lines join from cell to cell', () => {
    const pixels = paintTerminal(picture({ lines: [[plain('─'.repeat(80))], [plain('│')], [plain('│')]] }), small)
    const rows = Array.from({ length: 13 }, (_, y) => pixels.subarray(y * DISPLAY_W, y * DISPLAY_W + 560))
    expect(rows.some((row) => row.every((level) => level > 0))).toBe(true)
    const column = [0, 1, 2, 3, 4, 5, 6].map((x) => Array.from({ length: 26 }, (_, y) => pixels[(13 + y) * DISPLAY_W + x]!))
    expect(column.some((levels) => levels.every((level) => level > 0))).toBe(true)
  })

  test('the last column and row are inside the display, what is beyond is left out', () => {
    const lines = Array.from({ length: 30 }, () => [plain('#'.repeat(120))])
    const pixels = paintTerminal(picture({ lines }), small)
    expect(cell(pixels, 79, 21).some(Boolean)).toBe(true)
    for (let y = 0; y < DISPLAY_H; y++) {
      expect(pixels.subarray(y * DISPLAY_W + 560, (y + 1) * DISPLAY_W).every((level) => level === 0)).toBe(true)
    }
  })

  test('the cursor is an inverted cell, also after the text and on wide characters', () => {
    const at = (x: number) => paintTerminal(picture({ lines: [[plain('ab')]], cursor: { x, y: 0 } }), small)
    expect(cell(at(1), 1, 0)[0]).toBe(11)
    expect(cell(at(1), 0, 0)[0]).toBe(0)
    expect(cell(at(40), 40, 0).every((level) => level === 11)).toBe(true)
    const wide: Run = [0, '日', DEFAULT_COLOR, DEFAULT_COLOR, STYLE.wide]
    const pixels = paintTerminal(picture({ lines: [[wide]], cursor: { x: 1, y: 0 } }), small)
    expect(cell(pixels, 0, 0, 2)[0]).toBe(11)
  })

  test('a terminal wider than the display is shown from its first column', () => {
    const line: Run = [0, `${'.'.repeat(100)}X`, DEFAULT_COLOR, DEFAULT_COLOR, 0]
    const pixels = paintTerminal(picture({ lines: [[line]], firstCol: 21 }), small)
    expect(cell(pixels, 79, 0)).toEqual(cell(paintTerminal(picture({ lines: [[plain('X')]] }), small), 0, 0))
  })

  test('text stays readable whatever the colours', () => {
    const colors = [DEFAULT_COLOR, 0, 0xffffff, 0x2472c8, 0x808080, 0xffff00, 0x303030]
    for (const fg of colors) for (const bg of colors) for (const flags of [0, STYLE.dim, STYLE.bold, STYLE.inverse, STYLE.dim | STYLE.inverse]) {
      const { ink, paper } = cellLevels(fg, bg, flags)
      expect(Math.abs(ink - paper)).toBeGreaterThanOrEqual(5)
      expect(Math.min(ink, paper)).toBeGreaterThanOrEqual(0)
      expect(Math.max(ink, paper)).toBeLessThanOrEqual(15)
    }
  })

  test('PNGs keep every level', async () => {
    const levels = Uint8Array.from({ length: 288 * 144 }, (_, i) => i % 16)
    const host = new FakeHost()
    host.images.set(1, { width: 288, height: 144, xPosition: 0, yPosition: 0 })
    const update = { containerID: 1, imageData: encodePng(levels, 288, 144) }
    expect(await host.updateImageRawData(update as never)).toBe('success' as never)
    expect(host.images.get(1)!.levels).toEqual(levels)
  })
})

describe('text rows', () => {
  test('never wider than the text container, with the right part at the edge', () => {
    for (const text of ['x', 'W'.repeat(100), 'Fix the login test that fails on CI since Tuesday morning', '日本語'.repeat(20)]) {
      const row = layoutRow({ text, right: '◆ waiting for you' })
      expect(getTextWidth(row)).toBeLessThanOrEqual(TEXT_W)
      expect(getTextWidth(row)).toBeGreaterThan(TEXT_W - 25)
      expect(row).toEndWith('waiting for you')
    }
    expect(getTextWidth(layoutRow({ text: '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━' }))).toBeLessThanOrEqual(TEXT_W)
  })

  test('characters without a glyph are swapped or dropped', () => {
    expect(toFirmwareText('✓ ❯ ⏺ 🎤 ok')).toBe('√ ▶ ●  ok')
  })

  test('wrapping keeps every word and breaks long ones', () => {
    const text = `the quick brown fox ${'x'.repeat(200)} jumps over the lazy dog again and again and again`
    const lines = wrapText(text)
    expect(lines.every((line) => getTextWidth(line) <= TEXT_W)).toBe(true)
    expect(lines.join('').replaceAll(' ', '')).toBe(text.replaceAll(' ', ''))
  })
})

describe('sending to the glasses', () => {
  const textPage = (text: string, level = 0): GlassPage => ({
    kind: 'text', text, icons: new Uint8Array(ICON_COLUMN_W * DISPLAY_H).fill(level),
  })
  const terminalPage = (text: string): GlassPage => ({
    kind: 'terminal', pixels: paintTerminal(picture({ lines: [[plain(text)]] }), small),
  })

  test('one start-up, then rebuilds, text updates and only changed tiles', async () => {
    const host = new FakeHost()
    const display = new GlassesDisplay(host)
    display.show(textPage('one', 3))
    await until(() => host.calls.length === 3)
    expect(host.calls).toEqual(['startUp', 'image', 'image'])
    display.show(textPage('two', 3))
    await until(() => host.text() === 'two')
    expect(host.calls.slice(3)).toEqual(['text'])

    const page = terminalPage('hello')
    display.show(page)
    await until(() => host.calls.length === 9)
    expect(host.calls.slice(4)).toEqual(['rebuild', 'image', 'image', 'image', 'image'])
    expect(host.pixels()).toEqual((page as { pixels: Uint8Array }).pixels)

    display.show(terminalPage('hellO'))
    await Bun.sleep(30)
    expect(host.calls.length).toBe(10)
    display.show(terminalPage('hellO'))
    await Bun.sleep(30)
    expect(host.calls.length).toBe(10)
  })

  test('a slow display skips to the latest screen', async () => {
    const host = new FakeHost()
    host.delays.image = 20
    const display = new GlassesDisplay(host)
    display.show(terminalPage('0'))
    for (let i = 1; i <= 50; i++) {
      display.show(terminalPage(`count ${i}`))
      await Bun.sleep(4)
    }
    const last = terminalPage('count 50') as { pixels: Uint8Array }
    await until(() => Buffer.compare(host.pixels(), last.pixels) === 0)
    expect(host.calls.length).toBeLessThan(25)
  })

  test('the start-up call fails after a reload; the page is rebuilt instead', async () => {
    const host = new FakeHost()
    host.startUpResult = 1
    new GlassesDisplay(host).show(textPage('again'))
    await until(() => host.texts.size > 0)
    expect(host.calls.slice(0, 2)).toEqual(['startUp', 'rebuild'])
  })

  test('failed calls are tried again', async () => {
    const host = new FakeHost()
    const display = new GlassesDisplay(host)
    display.show(textPage('one'))
    await until(() => host.calls.length === 3)
    host.failing.add('text')
    display.show(textPage('two'))
    await until(() => host.calls.includes('text'))
    host.failing.clear()
    await until(() => host.text() === 'two')
  })

  test('pictures that keep failing are reported once and given up', async () => {
    const host = new FakeHost()
    host.failing.add('image')
    const display = new GlassesDisplay(host)
    let reports = 0
    display.onImagesFail = () => {
      reports++
      display.show(textPage('as text'))
    }
    display.show(terminalPage('x'))
    await until(() => host.texts.size === 2 && host.text() === 'as text', 10_000)
    expect(reports).toBe(1)
  }, 15_000)

  test('redraw sends everything again', async () => {
    const host = new FakeHost()
    const display = new GlassesDisplay(host)
    display.show(terminalPage('x'))
    await until(() => host.calls.length === 5)
    display.redraw()
    await until(() => host.calls.length === 10)
    expect(host.calls[5]).toBe('rebuild')
  })
})
