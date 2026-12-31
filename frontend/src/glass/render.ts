import type { GlassAction, GlassNavState } from 'even-toolkit/types'
import type { AppMode } from '../types'
import { NO_POINTER, POINTER, type ControllerPage, type Gesture, type TerminalController } from '../terminal/controller'
import type { GlassPage } from './display/driver'
import { drawWithPhoneFont } from './display/fallback'
import { terminalFont } from './display/font'
import { DISPLAY_H } from './display/geometry'
import { paintTerminal } from './display/raster'
import { layoutRows, paintIcons, type TextRow } from './display/textPage'
import { toDisplayData } from './selectors'
import type { AppSnapshot } from './shared'

// Decides what the glasses show and turns it into a page for the display.

const SPEECH_MODES: ReadonlySet<AppMode> = new Set([
  'recording-new', 'recording-turn', 'recording-terminal', 'transcribing', 'confirming-transcript', 'picking-project',
])

// Speech takes over the display wherever it was started.
export function isVoicePage(mode: AppMode, terminal: TerminalController): boolean {
  if (mode === 'unconfigured') return false
  return SPEECH_MODES.has(mode) || terminal.screen.name === 'voice'
}

export function gestureOf(action: GlassAction): Gesture | null {
  if (action.type === 'HIGHLIGHT_MOVE') return action.direction
  if (action.type === 'SELECT_HIGHLIGHTED') return 'tap'
  if (action.type === 'GO_BACK') return 'double-tap'
  return null
}

const SETUP: TextRow[] = [
  { text: 'Claude Code G2', icon: 'claude' },
  { text: '' },
  { text: 'Open the app on your phone and enter' },
  { text: 'the backend address and token.' },
]

function voiceRows(snapshot: AppSnapshot, nav: GlassNavState): TextRow[] {
  const { lines } = toDisplayData(snapshot, nav)
  const hasPointer = lines.some((line) => line.inverted)
  return lines.map(({ text, inverted, style }, row): TextRow => ({
    text: style === 'separator' ? '───' : (inverted ? POINTER : hasPointer ? NO_POINTER : '') + text,
    icon: row === 0 ? 'claude' : undefined,
  }))
}

export function toGlassPage(page: ControllerPage): GlassPage {
  const question = page.question ?? undefined
  if (page.kind === 'terminal') {
    const font = terminalFont(page.size)
    const pixels = paintTerminal(page.picture, font, undefined, drawWithPhoneFont)
    const mark = question && { ...question, top: question.top * font.height, bottom: (question.bottom + 1) * font.height }
    return { kind: 'terminal', pixels, mark }
  }
  // All of the text arrives at once.
  const mark = question && { ...question, top: 0, bottom: DISPLAY_H }
  return { kind: 'text', text: layoutRows(page.rows), icons: paintIcons(page.rows), mark }
}

export function renderPage(snapshot: AppSnapshot, nav: GlassNavState, terminal: TerminalController): GlassPage {
  if (snapshot.mode === 'unconfigured') return toGlassPage({ kind: 'text', rows: SETUP })
  // The nav helpers know the router's screens by the app's mode.
  if (isVoicePage(snapshot.mode, terminal)) {
    return toGlassPage({ kind: 'text', rows: voiceRows(snapshot, { ...nav, screen: snapshot.mode }) })
  }
  return toGlassPage(terminal.page())
}
