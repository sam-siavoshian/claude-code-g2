import type { Question } from './question'

// Decides whether an answer may be sent. The glasses run behind the terminal,
// so a second tap meant for one question could approve the next one, which
// nobody has seen. An answer therefore needs the question, with the option
// that is highlighted now, to have been on the glasses for a while.

// Counted from when the glasses have all of the question.
const READ_MS = 1_000
// After a swipe that seems to have moved nothing, as at the end of a list.
const MOVE_SETTLE_MS = 1_000
// An answered question that is still there is most likely a slow program, and
// a second Enter would go to whatever comes next.
const ANSWER_SETTLE_MS = 3_000

const NO_QUESTION = 'none'

// Names a question on a page for the glasses, which report when they show it.
export interface QuestionMark {
  id: number
  // Changes with the highlighted option.
  version: number
}

// Every appearance of a question gets a number of its own, in all sessions.
let lastId = 0

export class AnswerGuard {
  private isLive = false
  private question: (Question & { id: number }) | null = null
  private shown: { id: number; version: number | null; since: number } | null = null
  private leftAt = -Infinity
  private isAnswered = false
  // Input on its way to the terminal.
  private underway = 0
  private deliveredAt = -Infinity
  // The option that swipes lead to; NaN if that cannot be told.
  private expected: number | null = null

  // The screen is out of date until the next frame.
  lost(): void {
    this.isLive = false
    this.leave()
  }

  private leave(): void {
    if (this.question) this.leftAt = performance.now()
    this.question = null
  }

  frame(question: Question | null): void {
    this.isLive = true
    if (question && question.key === this.question?.key) {
      this.question = { ...question, id: this.question.id }
      return
    }
    this.leave()
    if (question) this.question = { ...question, id: ++lastId }
    this.isAnswered = false
    // A swipe on its way may land in this question.
    this.expected = this.underway > 0 ? NaN : null
  }

  get mark(): QuestionMark | null {
    return this.question && { id: this.question.id, version: this.question.pointer }
  }

  // What the glasses show in full: a question, and it with which highlight.
  markShown(id: number | null, version: number | null): void {
    if (id === null) this.shown = null
    else this.shown = { id, version, since: this.shown?.id === id ? this.shown.since : performance.now() }
  }

  sending(): void {
    this.underway++
  }

  delivered(): void {
    this.underway--
    this.deliveredAt = performance.now()
  }

  moved(step: 1 | -1): void {
    if (!this.question) return
    const { option, options } = this.question
    const next = (this.hasMoved() ? option : this.expected!) + step
    this.expected = next >= 1 && next <= options ? next : NaN
  }

  answered(): void {
    if (this.question) this.isAnswered = true
  }

  private hasPassed(ms: number): boolean {
    return performance.now() - this.deliveredAt >= ms
  }

  private hasMoved(): boolean {
    if (this.expected === null) return true
    return this.underway === 0 && (this.expected === this.question?.option || this.hasPassed(MOVE_SETTLE_MS))
  }

  private get isSettled(): boolean {
    return this.isLive && this.underway === 0 && this.hasMoved() && (!this.isAnswered || this.hasPassed(ANSWER_SETTLE_MS))
  }

  get canAnswer(): boolean {
    const { question, shown } = this
    return this.isSettled && question !== null && shown?.id === question.id && shown.version === question.pointer
      && performance.now() - shown.since >= READ_MS
  }

  // A tap right after a question has gone was meant for that question.
  get canSpeak(): boolean {
    return this.question === null && performance.now() - this.leftAt >= READ_MS
  }

  private get state(): string {
    const { question } = this
    return question ? `${question.id}:${question.pointer - question.top}` : NO_QUESTION
  }

  // What the user has seen, for when another page is about to cover it. null
  // if there is something they cannot have read yet.
  whatWasSeen(): string | null {
    if (!this.isLive) return null
    return this.question && !this.canAnswer ? null : this.state
  }

  // Whether the terminal still asks just that, or still asks nothing.
  isStill(seen: string | null): boolean {
    return this.isSettled && seen === this.state
  }

  // Text ends with Enter, so it must not reach a question that is new.
  canType(seen: string | null): boolean {
    return this.isLive && (this.question === null || this.isStill(seen))
  }
}
