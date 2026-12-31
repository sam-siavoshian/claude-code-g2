import type { TerminalPicture } from '../glass/display/raster'
import { AnswerGuard, type QuestionMark } from './answerGuard'
import type { Closable, Target, TerminalApi } from './client'
import { findQuestion, type Question } from './question'
import { STYLE, type Frame, type Run, type ScreenEvent } from './types'

const HISTORY_CHUNK = 100
const HISTORY_RETRY_MS = 2_000

export interface Viewport {
  // The size asked of the terminal.
  cols: number
  rows: number
  // How many of its rows are shown at a time.
  shownRows: number
}

export function runsToText(runs: readonly Run[]): string {
  let text = ''
  let col = 0
  for (const [start, content, , , flags] of runs) {
    text += ' '.repeat(Math.max(0, start - col)) + content
    col = start + (flags & STYLE.wide ? 2 : [...content].length)
  }
  return text
}

// A question in the lines that are shown, with its first and last row there.
export type VisibleQuestion = QuestionMark & Pick<Question, 'top' | 'bottom'>

// Follows one terminal session: its live screen and, when scrolled, the lines
// above it. Lines are numbered from the oldest one tmux still has.
export class TerminalView implements Closable {
  frame: Frame | null = null
  // The session is over.
  ended: string | null = null
  readonly guard = new AnswerGuard()

  private stream: Closable
  private streamProblem: string | null = null
  private historyProblem: string | null = null
  // First line shown while scrolled; null follows the live screen.
  private top: number | null = null
  private history = new Map<number, Run[]>()
  private isLoading = false
  private isPaused = false
  private question: Question | null = null
  private inputs: (() => Promise<void>)[] = []

  constructor(
    private readonly api: TerminalApi,
    readonly target: Target,
    private viewport: Viewport,
    private readonly onChange: () => void,
  ) {
    this.stream = this.open()
  }

  // Why nothing arrives at the moment.
  get problem(): string | null {
    return this.streamProblem ?? this.historyProblem
  }

  private open(): Closable {
    this.guard.lost()
    return this.api.watchScreen(this.target, this.viewport, {
      onEvent: (event) => this.apply(event),
      onState: (problem) => {
        if (this.ended) return
        this.streamProblem = problem
        if (problem) this.guard.lost()
        this.onChange()
      },
    })
  }

  close(): void {
    this.stream.close()
  }

  pause(): void {
    this.isPaused = true
    this.stream.close()
  }

  resume(): void {
    if (!this.isPaused || this.ended) return
    this.isPaused = false
    this.stream = this.open()
  }

  // Asks for another terminal size, for example after a change of text size.
  resize(viewport: Viewport): void {
    this.viewport = viewport
    this.top = null
    this.stream.close()
    this.stream = this.open()
    this.onChange()
  }

  private apply(event: ScreenEvent): void {
    if (event.kind === 'end') {
      if (event.gone) {
        this.ended = event.reason
        this.stream.close()
      } else {
        this.streamProblem = event.reason
        this.guard.lost()
      }
      this.onChange()
      return
    }
    const { kind: _, full, lines, ...state } = event
    const before = this.frame
    // Changed lines mean nothing without the screen they belong to.
    if (!full && !before) return
    const next = full ? Array.from({ length: state.rows }, (): Run[] => []) : [...before!.lines]
    for (const { y, runs } of lines) next[y] = runs
    // tmux drops the oldest lines at its limit and wraps them anew at another
    // width; either way the numbers no longer fit.
    if (before && (before.cols !== state.cols || state.history < before.history)) {
      this.history.clear()
      if (this.top !== null) this.top = Math.min(this.top, state.history)
    }
    this.frame = { ...state, lines: next }
    this.streamProblem = null
    this.question = state.asking ? findQuestion(next.map(runsToText)) : null
    this.guard.frame(this.question)
    this.onChange()
  }

  // One after the other: requests on their way together may overtake each other.
  send(input: () => Promise<void>): void {
    this.guard.sending()
    this.inputs.push(input)
    if (this.inputs.length === 1) void this.sendInputs()
  }

  private async sendInputs(): Promise<void> {
    while (this.inputs.length > 0) {
      await this.inputs[0]!()
      this.inputs.shift()
      this.guard.delivered()
    }
  }

  // null as well while the highlighted option is out of sight.
  visibleQuestion(): VisibleQuestion | null {
    const { question, frame, guard: { mark } } = this
    if (!question || !frame || !mark || this.isScrolled) return null
    const hidden = this.liveTop() - frame.history
    const last = this.viewport.shownRows - 1
    const pointer = question.pointer - hidden
    if (pointer < 0 || pointer > last) return null
    return { ...mark, top: Math.max(0, question.top - hidden), bottom: Math.min(last, question.bottom - hidden) }
  }

  get isScrolled(): boolean {
    return this.top !== null
  }

  get canScroll(): boolean {
    return this.frame !== null && this.liveTop() > 0
  }

  // Where the live screen starts. If it is taller than what is shown, that is
  // the part down to its last text, or to the cursor if that is further up.
  private liveTop(): number {
    const { history, rows, cursor, lines } = this.frame!
    if (rows <= this.viewport.shownRows) return history
    const lastUsed = lines.reduce((last, runs, y) => (runs.length > 0 ? Math.max(last, y) : last), cursor.y)
    return history + Math.min(Math.max(0, lastUsed + 1 - this.viewport.shownRows), cursor.y)
  }

  // Negative is up, towards older lines.
  scroll(lines: number): void {
    if (!this.frame) return
    const live = this.liveTop()
    const top = Math.max(0, (this.top ?? live) + lines)
    this.top = top >= live ? null : top
    this.onChange()
  }

  scrollToLive(): void {
    this.top = null
    this.onChange()
  }

  visibleLines(): Run[][] {
    if (!this.frame) return []
    const { history, lines } = this.frame
    const top = this.top ?? this.liveTop()
    const end = Math.min(top + this.viewport.shownRows, history + lines.length)
    const visible: Run[][] = []
    let isMissing = false
    for (let at = top; at < end; at++) {
      const line = at < history ? this.history.get(at) : lines[at - history]
      if (!line) isMissing = true
      visible.push(line ?? [])
    }
    if (isMissing) void this.loadHistory(Math.max(0, Math.min(top + this.viewport.shownRows, history) - HISTORY_CHUNK))
    return visible
  }

  private async loadHistory(start: number): Promise<void> {
    if (this.isLoading) return
    this.isLoading = true
    const { cols } = this.frame!
    let isLoaded = false
    try {
      const page = await this.api.history(this.target, start, HISTORY_CHUNK)
      this.historyProblem = null
      // The numbers fit only if tmux dropped nothing since.
      if (this.frame!.cols === cols && page.history >= this.frame!.history) {
        page.lines.forEach((line, i) => this.history.set(start + i, line))
        isLoaded = page.lines.length > 0
      }
    } catch (err) {
      this.historyProblem = (err as Error).message
    }
    if (isLoaded) {
      this.isLoading = false
      this.onChange()
      return
    }
    this.onChange()
    // Every change draws the page, which asks for missing lines again. So
    // another request has to wait, or a dead connection gets a flood of them.
    setTimeout(() => {
      this.isLoading = false
      this.onChange()
    }, HISTORY_RETRY_MS)
  }

  picture(note: string | null): TerminalPicture {
    const frame = this.frame!
    const top = this.top ?? this.liveTop()
    const total = frame.history + frame.rows
    const { cursor } = frame
    return {
      lines: this.visibleLines(),
      firstCol: Math.max(0, Math.min(frame.cols - this.viewport.cols, cursor.x - this.viewport.cols + 1)),
      cursor: cursor.visible ? { x: cursor.x, y: frame.history + cursor.y - top } : null,
      scroll: total > this.viewport.shownRows ? { start: top / Math.max(1, this.liveTop()), size: this.viewport.shownRows / total } : null,
      note,
    }
  }
}
