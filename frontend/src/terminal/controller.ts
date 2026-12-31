import { terminalFont, type TextSize } from '../glass/display/font'
import type { IconName } from '../glass/display/icons'
import { TEXT_ROWS } from '../glass/display/geometry'
import { gridOf, type TerminalPicture } from '../glass/display/raster'
import { wrapText, type TextRow } from '../glass/display/textPage'
import type { Closable, Target, TerminalApi } from './client'
import type { Device, HubView, KeyName, SessionStatus, TerminalSession } from './types'
import { runsToText, TerminalView, type Viewport, type VisibleQuestion } from './view'

// What the glasses show outside the voice sessions, and what taps and swipes
// do there: computers, their sessions, and one session's live terminal.

export type Gesture = 'up' | 'down' | 'tap' | 'double-tap'

export type Screen =
  | { name: 'home' }
  | { name: 'device'; device: string }
  | { name: 'pick-end'; device: string }
  | { name: 'confirm-end'; target: Target; title: string; back: Screen }
  | { name: 'terminal' }
  | { name: 'menu' }
  | { name: 'exit' }
  // The app's voice sessions, drawn by glass/screens.
  | { name: 'voice' }

export type ControllerPage = (
  | { kind: 'text'; rows: TextRow[] }
  | { kind: 'terminal'; picture: TerminalPicture; size: TextSize }
) & { question?: VisibleQuestion | null }

export interface ControllerHooks {
  // Records speech and calls sendText() with it once confirmed.
  startVoice(): void
  exit(): void
  // For the "Voice sessions" row.
  voiceSessionCount(): number
}

interface Item extends TextRow {
  id: string
  run(): void
}

const LIST_ROWS = TEXT_ROWS - 2
// As plain text, about this many characters fit in a row.
const PLAIN_TEXT = { cols: 50, rows: 22, shownRows: TEXT_ROWS - 1 }
const NOTICE_MS = 5_000
// Shift + Tab is "Yes, and don't ask again" in some of Claude's questions.
const ANSWER_KEYS: ReadonlySet<KeyName> = new Set(['enter', 'tab', 'shift-tab'])
export const POINTER = '▶ '
// Five of the firmware's spaces are as wide as the pointer and its space.
export const NO_POINTER = '     '

const STATUS_LABEL: Record<SessionStatus, string> = {
  waiting: '◆ waiting for you',
  working: '◐ working',
  idle: '○ idle',
  running: '● running',
  ended: '× ended',
}

const HINT_LIST = 'swipe: move · tap: open · 2tap: '

export function describeDevice(device: Device): string {
  if (device.state === 'offline') return 'offline'
  if (device.state === 'unreachable') return 'unreachable'
  if (device.state === 'connecting') return 'connecting…'
  const count = (status: SessionStatus) => device.sessions.filter((session) => session.status === status).length
  const [waiting, working] = [count('waiting'), count('working')]
  if (waiting + working > 0) {
    return [waiting && `◆ ${waiting} waiting`, working && `◐ ${working} working`].filter(Boolean).join('  ')
  }
  const total = device.sessions.length
  return total === 0 ? 'no sessions' : `${total} session${total === 1 ? '' : 's'}`
}

export class TerminalController {
  hub: HubView | null = null
  // Why the backend cannot be reached at the moment.
  hubProblem: string | null = null
  screen: Screen = { name: 'home' }
  view: TerminalView | null = null
  textSize: TextSize = 'small'
  // Shows the terminal in the firmware's font instead of as pictures.
  isPlainText = false
  notice: string | null = null

  private title = ''
  // What the terminal asked when the menu or speech took over the glasses.
  private seen: string | null = null
  private selection = new Map<string, string>()
  private noticeTimer: ReturnType<typeof setTimeout> | null = null
  private hubStream: Closable | null = null
  private isStarting = false
  private listeners = new Set<() => void>()
  private version = 0

  // Set by the component that owns the microphone and the glasses.
  hooks: ControllerHooks = { startVoice() {}, exit() {}, voiceSessionCount: () => 0 }

  constructor(private readonly api: TerminalApi) {}

  // ---- for React ----------------------------------------------------------------

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getVersion = (): number => this.version

  private changed = (): void => {
    this.version++
    for (const listener of this.listeners) listener()
  }

  // ---- connection -----------------------------------------------------------------

  connect(): void {
    this.disconnect()
    this.hubStream = this.api.watchHub({
      onEvent: (hub) => {
        this.hub = hub
        this.changed()
      },
      onState: (problem) => {
        this.hubProblem = problem
        this.changed()
      },
    })
  }

  disconnect(): void {
    this.hubStream?.close()
    this.hubStream = null
    this.view?.close()
    this.view = null
    this.hub = null
    this.hubProblem = null
    this.screen = { name: 'home' }
    this.changed()
  }

  // While the glasses show something else, the session gets its own window size
  // back and nothing is streamed.
  suspend(): void {
    this.view?.pause()
  }

  resume(): void {
    this.view?.resume()
  }

  private device(id: string): Device | undefined {
    return this.hub?.devices.find((device) => device.id === id)
  }

  // ---- actions ----------------------------------------------------------------------

  private go(screen: Screen): void {
    if (screen.name !== 'terminal' && screen.name !== 'menu' && screen.name !== 'confirm-end') {
      this.view?.close()
      this.view = null
    }
    this.screen = screen
    this.changed()
  }

  goHome(): void {
    this.go({ name: 'home' })
  }

  say(message: string): void {
    if (this.noticeTimer) clearTimeout(this.noticeTimer)
    this.notice = message
    this.noticeTimer = setTimeout(() => {
      this.notice = null
      this.changed()
    }, NOTICE_MS)
    this.changed()
  }

  private async attempt(action: () => Promise<void>): Promise<void> {
    try {
      await action()
    } catch (err) {
      this.say(`! ${(err as Error).message}`)
    }
  }

  openSession(target: Target, title: string): void {
    this.view?.close()
    this.title = title
    this.view = new TerminalView(this.api, target, this.viewport(), this.changed)
    this.go({ name: 'terminal' })
  }

  async startSession(device: string, kind: 'claude' | 'shell'): Promise<void> {
    if (this.isStarting) return
    this.isStarting = true
    const name = kind === 'claude' ? 'Claude' : 'a shell'
    const before = this.screen
    this.say(`Starting ${name}…`)
    await this.attempt(async () => {
      const session = await this.api.start(device, kind)
      this.notice = null
      // Not if the user has gone elsewhere meanwhile.
      if (this.screen === before) this.openSession({ device, session }, kind === 'claude' ? 'Claude' : 'Shell')
    })
    this.isStarting = false
  }

  async endSession(target: Target): Promise<void> {
    await this.attempt(async () => {
      await this.api.end(target)
      const device = this.device(target.device)
      if (device) device.sessions = device.sessions.filter((session) => session.id !== target.session)
      this.say('Session ended')
    })
  }

  // From the display, whenever this changes.
  markShown = (id: number | null, version: number | null): void => {
    this.view?.guard.markShown(id, version)
  }

  private sendKey(key: KeyName): void {
    const { view } = this
    if (!view) return
    if (key === 'up' || key === 'down') view.guard.moved(key === 'up' ? -1 : 1)
    else view.guard.answered()
    view.send(() => this.attempt(() => this.api.sendKey(view.target, key)))
  }

  private startVoice(): void {
    this.seen = this.view!.guard.whatWasSeen()
    this.hooks.startVoice()
  }

  sendText(text: string): void {
    const { view } = this
    if (!view) return
    view.scrollToLive()
    if (!view.guard.canType(this.seen)) return this.say('! Not sent, the terminal has changed')
    view.guard.answered()
    view.send(() => this.attempt(() => this.api.sendText(view.target, text)))
  }

  private viewport(): Viewport {
    if (this.isPlainText) return PLAIN_TEXT
    const { cols, rows } = gridOf(terminalFont(this.textSize))
    return { cols, rows, shownRows: rows }
  }

  setTextSize(size: TextSize): void {
    this.textSize = size
    this.setPlainText(false)
  }

  setPlainText(isPlainText: boolean): void {
    this.isPlainText = isPlainText
    this.view?.resize(this.viewport())
    this.changed()
  }

  // ---- lists --------------------------------------------------------------------------

  private items(): Item[] {
    const { screen } = this
    switch (screen.name) {
      case 'home':
        return this.homeItems()
      case 'device':
        return this.deviceItems(screen.device)
      case 'pick-end': {
        const sessions = this.device(screen.device)?.sessions ?? []
        return sessions.map((session) => ({
          ...sessionRow(session),
          run: () => this.askToEnd({ device: screen.device, session: session.id }, session.name),
        }))
      }
      case 'confirm-end':
        return [
          { id: 'keep', text: 'Keep it', run: () => this.go(screen.back) },
          {
            id: 'end',
            text: 'End session',
            run: () => {
              this.go({ name: 'device', device: screen.target.device })
              void this.endSession(screen.target)
            },
          },
        ]
      case 'menu':
        return this.menuItems()
      case 'exit':
        return [
          { id: 'stay', text: 'Stay', run: () => this.go({ name: 'home' }) },
          { id: 'close', text: 'Close the app', run: () => this.hooks.exit() },
        ]
      default:
        return []
    }
  }

  private homeItems(): Item[] {
    const devices = (this.hub?.devices ?? []).map((device): Item => ({
      id: `device:${device.id}`,
      text: device.name,
      right: describeDevice(device),
      icon: device.state === 'offline' || device.state === 'unreachable' ? 'computer-off' : 'computer',
      run: () => this.go({ name: 'device', device: device.id }),
    }))
    const local = this.hub?.devices.find((device) => device.isLocal)
    const start: Item[] = local
      ? [{
          id: 'new', text: 'New Claude session', right: `on ${local.name}`, icon: 'claude',
          run: () => void this.startSession(local.id, 'claude'),
        }]
      : []
    const count = this.hooks.voiceSessionCount()
    return [...devices, ...start, {
      id: 'voice', text: 'Voice sessions', right: count ? String(count) : '', icon: 'voice',
      run: () => this.go({ name: 'voice' }),
    }]
  }

  private deviceItems(id: string): Item[] {
    const device = this.device(id)
    if (!device || device.state === 'offline' || device.state === 'unreachable') return []
    const sessions = device.sessions.map((session): Item => ({
      ...sessionRow(session),
      run: () => this.openSession({ device: id, session: session.id }, session.name),
    }))
    const items: Item[] = [
      ...sessions,
      { id: 'new', text: 'New Claude session', icon: 'claude', run: () => void this.startSession(id, 'claude') },
      { id: 'shell', text: 'New shell', icon: 'shell', run: () => void this.startSession(id, 'shell') },
    ]
    if (sessions.length > 0) {
      items.push({ id: 'end', text: 'End a session…', run: () => this.go({ name: 'pick-end', device: id }) })
    }
    return items
  }

  private menuItems(): Item[] {
    const { view } = this
    if (!view) return []
    const back = () => this.go({ name: 'terminal' })
    const key = (id: KeyName, text: string): Item => ({
      id,
      text,
      run: () => {
        view.scrollToLive()
        // Otherwise the terminal is shown first.
        if (!ANSWER_KEYS.has(id) || view.guard.isStill(this.seen)) this.sendKey(id)
        back()
      },
    })
    const otherSize: TextSize = this.textSize === 'small' ? 'large' : 'small'
    const leave: Item = {
      id: 'leave', text: 'Back to the sessions', run: () => this.go({ name: 'device', device: view.target.device }),
    }
    const end: Item = {
      id: 'end-session', text: 'End session…', run: () => this.askToEnd(view.target, this.sessionTitle()),
    }
    if (view.ended) return [leave]
    return [
      leave,
      { id: 'speak', text: 'Speak', run: () => { back(); if (view.guard.isStill(this.seen)) this.hooks.startVoice() } },
      key('enter', 'Enter'),
      key('escape', 'Escape'),
      key('tab', 'Tab'),
      key('shift-tab', 'Shift + Tab'),
      key('up', 'Up'),
      key('down', 'Down'),
      key('ctrl-c', 'Ctrl + C'),
      {
        id: 'size', text: otherSize === 'large' ? 'Larger text' : 'Smaller text',
        run: () => { this.setTextSize(otherSize); back() },
      },
      {
        id: 'plain', text: this.isPlainText ? 'Show the real screen' : 'Show as plain text',
        run: () => { this.setPlainText(!this.isPlainText); back() },
      },
      end,
    ]
  }

  private askToEnd(target: Target, title: string): void {
    const back = this.screen
    // Never start on "End session".
    this.selection.set('confirm-end', 'keep')
    this.go({ name: 'confirm-end', target, title, back })
  }

  private openedSession(): TerminalSession | undefined {
    const target = this.view?.target
    return target && this.device(target.device)?.sessions.find(({ id }) => id === target.session)
  }

  private sessionTitle(): string {
    return this.openedSession()?.name ?? this.title
  }

  private sessionIcon(): IconName {
    return this.openedSession()?.kind === 'other' ? 'shell' : 'claude'
  }

  // The selection is kept by id, since rows come and go under it.
  private selectionKey(): string {
    const { screen } = this
    return 'device' in screen ? `${screen.name}:${screen.device}` : screen.name
  }

  private selectedIndex(items: Item[]): number {
    const id = this.selection.get(this.selectionKey())
    return Math.max(0, items.findIndex((item) => item.id === id))
  }

  // ---- gestures ---------------------------------------------------------------------

  handle(gesture: Gesture): void {
    this.resume()
    if (this.screen.name === 'terminal') return this.handleTerminal(gesture)
    if (gesture === 'double-tap') return this.goBack()
    const items = this.items()
    const index = this.selectedIndex(items)
    if (gesture === 'tap') return items[index]?.run()
    const next = items[index + (gesture === 'down' ? 1 : -1)]
    if (!next) return
    this.selection.set(this.selectionKey(), next.id)
    this.changed()
  }

  private goBack(): void {
    const { screen } = this
    switch (screen.name) {
      case 'home':
        this.selection.set('exit', 'stay')
        return this.go({ name: 'exit' })
      case 'pick-end':
        return this.go({ name: 'device', device: screen.device })
      case 'confirm-end':
        return this.go(screen.back)
      case 'menu':
        return this.go({ name: 'terminal' })
      default:
        return this.go({ name: 'home' })
    }
  }

  private handleTerminal(gesture: Gesture): void {
    const view = this.view!
    const frame = view.frame
    if (gesture === 'double-tap') {
      if (view.isScrolled) return view.scrollToLive()
      this.seen = view.guard.whatWasSeen()
      this.selection.set('menu', 'leave')
      return this.go({ name: 'menu' })
    }
    if (view.ended || !frame) return
    const isAsked = frame.asking && !view.isScrolled
    if (gesture === 'tap') {
      if (!frame.asking) {
        if (view.guard.canSpeak) this.startVoice()
      } else if (view.isScrolled) view.scrollToLive()
      else if (view.guard.canAnswer) this.sendKey('enter')
      return
    }
    if (isAsked) return this.sendKey(gesture)
    // Full-screen programs keep no scrollback; they page by themselves.
    if (frame.alternate && !view.canScroll) return this.sendKey(gesture === 'up' ? 'page-up' : 'page-down')
    const page = this.viewport().shownRows - 2
    view.scroll(gesture === 'up' ? -page : page)
  }

  // ---- pages --------------------------------------------------------------------------

  page(): ControllerPage {
    if (this.screen.name === 'terminal') return this.terminalPage()
    const items = this.items()
    const selected = this.selectedIndex(items)
    const { title, body, hint } = this.frameOfList(items)
    const room = LIST_ROWS - body.length
    const first = Math.max(0, Math.min(selected - (room >> 1), items.length - room))
    const rows: TextRow[] = items.slice(first, first + room).map(({ text, right, icon }, i) => ({
      text: (first + i === selected ? POINTER : NO_POINTER) + text, right, icon,
    }))
    const more = `${first > 0 ? '▲' : ''}${first + room < items.length ? '▼' : ''}`
    const page = [title, ...body, ...rows]
    while (page.length < TEXT_ROWS - 1) page.push({ text: '' })
    page.push(this.notice ? { text: this.notice } : { text: hint, right: more })
    return { kind: 'text', rows: page }
  }

  private frameOfList(items: Item[]): { title: TextRow; body: TextRow[]; hint: string } {
    const { screen, hub, hubProblem } = this
    const wrapped = (text: string) => wrapText(text).slice(0, 4).map((line) => ({ text: line }))
    if (screen.name === 'device' || screen.name === 'pick-end') {
      const device = this.device(screen.device)
      if (screen.name === 'pick-end') {
        return {
          title: { text: 'End which session?', right: device?.name, icon: 'computer' },
          body: items.length ? [] : wrapped('No sessions.'),
          hint: `swipe: move · tap: choose · 2tap: back`,
        }
      }
      const isDown = !device || device.state === 'offline' || device.state === 'unreachable'
      const reason = !device ? 'This computer is no longer in the list.'
        : device.state === 'offline' ? 'Offline. It shows up again when it is back.'
          : `Cannot reach it: ${device.message}`
      return {
        title: {
          text: device?.name ?? 'Unknown computer', right: hubProblem ? 'reconnecting…' : device && describeDevice(device),
          icon: isDown ? 'computer-off' : 'computer',
        },
        body: isDown ? wrapped(reason) : [],
        hint: isDown ? '2tap: back' : `${HINT_LIST}back`,
      }
    }
    if (screen.name === 'confirm-end') {
      return {
        title: { text: 'End this session?' },
        body: [...wrapped(`“${screen.title}” is stopped and its window closed.`), { text: '' }],
        hint: 'swipe: move · tap: choose · 2tap: keep',
      }
    }
    if (screen.name === 'menu') {
      return { title: { text: this.sessionTitle(), icon: this.sessionIcon() }, body: [], hint: 'swipe: move · tap: choose · 2tap: close' }
    }
    if (screen.name === 'exit') {
      return {
        title: { text: 'Close Claude Code G2?' },
        body: [...wrapped('Your sessions keep running.'), { text: '' }],
        hint: 'swipe: move · tap: choose · 2tap: stay',
      }
    }
    return {
      title: { text: 'Claude Code G2', right: hubProblem ? 'reconnecting…' : '', icon: 'claude' },
      body: hub ? [] : wrapped(hubProblem ? `Cannot reach the backend: ${hubProblem}` : 'Connecting…'),
      hint: `${HINT_LIST}exit`,
    }
  }

  private terminalPage(): ControllerPage {
    const view = this.view!
    const { frame } = view
    const note = this.notice
      ?? (view.ended ? `${view.ended} - 2tap: menu` : view.problem ? `reconnecting: ${view.problem}` : null)
    if (!frame) {
      return {
        kind: 'text',
        rows: [{ text: this.title, icon: this.sessionIcon() }, ...wrapText(note ?? 'Opening…').slice(0, 4).map((text) => ({ text }))],
      }
    }
    if (!this.isPlainText) {
      return { kind: 'terminal', picture: view.picture(note), size: this.textSize, question: view.visibleQuestion() }
    }

    const rows = view.visibleLines().map((runs): TextRow => ({ text: runsToText(runs) }))
    while (rows.length < TEXT_ROWS - 1) rows.push({ text: '' })
    const hint = frame.asking ? 'swipe: move · tap: choose · 2tap: menu' : 'swipe: scroll · tap: talk · 2tap: menu'
    return {
      kind: 'text', rows: [...rows, { text: note ?? hint, right: STATUS_LABEL[frame.status] }],
      question: view.visibleQuestion(),
    }
  }
}

function sessionRow(session: TerminalSession): Omit<Item, 'run'> {
  return {
    id: `session:${session.id}`, text: session.name, right: STATUS_LABEL[session.status],
    icon: session.kind === 'claude' ? 'claude' : 'shell',
  }
}
