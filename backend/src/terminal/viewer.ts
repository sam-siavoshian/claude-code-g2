import { asksForChoice, claudeStatus, cleanTitle, type SessionStatus } from './claude.ts'
import type { Device } from './devices.ts'
import { LineProcess, explainSshError, shellCommand } from './host.ts'
import { parseCapture, plainText, type Run } from './screen.ts'
import { attachScript, GONE, NO_TMUX, parsePaneState, STATE_FORMAT, type PaneRef } from './tmux.ts'

// Watches one tmux pane live.
//
// A control-mode client is attached to the pane's session. tmux tells it when
// the pane prints something; the viewer then asks tmux for the finished screen
// (capture-pane) instead of emulating a terminal itself. So a frame is always
// exactly the grid tmux has, and one lost message cannot garble the next.

export interface Frame {
  cols: number
  rows: number
  cursor: { x: number; y: number; visible: boolean }
  alternate: boolean
  // Lines of scrollback above the screen.
  history: number
  title: string
  asking: boolean
  status: SessionStatus
  lines: Run[][]
}

export interface ViewerOptions {
  device: Device
  ref: PaneRef
  cols: number
  rows: number
  // Give the window this size while it is watched.
  resize: boolean
  onFrame(frame: Frame): void
  // `gone`: the session is over, so there is nothing to reconnect to.
  onEnd(reason: string, gone: boolean): void
}

interface Reply {
  ok: boolean
  lines: string[]
}

interface PendingCommands {
  count: number
  replies: Reply[]
  done(replies: Reply[]): void
}

// The glasses take longer than this to draw a change.
const MIN_CAPTURE_GAP_MS = 100
// Catches changes tmux does not report, such as a resize by someone else.
const IDLE_CAPTURE_MS = 5_000
const REPLY_TIMEOUT_MS = 15_000

export class PaneViewer {
  private process: LineProcess
  private attached = false
  private ended = false
  private window = ''
  private block: { tail: string; own: boolean; lines: string[] } | null = null
  private pending: PendingCommands[] = []
  private capturing = false
  private captureWanted = false
  private captureTimer: ReturnType<typeof setTimeout> | null = null
  private idleTimer: ReturnType<typeof setInterval> | null = null
  private replyTimer: ReturnType<typeof setTimeout> | null = null
  private greeting: string[] = []

  constructor(private readonly options: ViewerOptions) {
    this.process = new LineProcess(shellCommand(options.device))
    this.process.onLine = (line) => this.handleLine(line)
    this.process.onClose = (stderr) => {
      const reason = explainSshError(stderr, options.device) || stderr.split('\n').at(-1) || 'connection closed'
      this.end(reason, false)
    }
    this.process.write(attachScript(options.ref, options.device.tmuxSocket))
    this.expectReply()
  }

  get pid(): number | undefined {
    return this.process.pid
  }

  // Stops watching; the window gets its own size back.
  close(): void {
    if (this.ended) return
    this.stop()
    const giveSizeBack = this.options.resize && this.window ? `refresh-client -C ${this.window}:\n` : ''
    this.process.close(this.attached ? `${giveSizeBack}detach-client\n` : '')
  }

  private stop(): void {
    this.ended = true
    this.pending = []
    if (this.captureTimer) clearTimeout(this.captureTimer)
    if (this.idleTimer) clearInterval(this.idleTimer)
    if (this.replyTimer) clearTimeout(this.replyTimer)
  }

  private end(reason: string, gone: boolean): void {
    if (this.ended) return
    this.stop()
    this.process.close()
    this.options.onEnd(reason, gone)
  }

  private expectReply(): void {
    if (this.replyTimer) clearTimeout(this.replyTimer)
    this.replyTimer = setTimeout(() => this.end('no answer (timed out)', false), REPLY_TIMEOUT_MS)
  }

  // ---- control mode -------------------------------------------------------------

  private handleLine(line: string): void {
    if (this.ended) return
    if (!this.attached) return this.handleGreeting(line)
    if (this.block) {
      if (line === `%end ${this.block.tail}` || line === `%error ${this.block.tail}`) {
        const { own, lines } = this.block
        this.block = null
        if (own) this.handleReply({ ok: line.startsWith('%end'), lines })
      } else {
        this.block.lines.push(line)
      }
      return
    }
    const [kind, first] = line.split(' ', 2)
    switch (kind) {
      case '%begin': {
        const tail = line.slice('%begin '.length)
        // The last number is 1 for commands this client sent.
        this.block = { tail, own: tail.endsWith(' 1'), lines: [] }
        return
      }
      case '%output':
      case '%extended-output':
        if (first === `%${this.options.ref.pane}`) this.requestCapture()
        return
      case '%pause':
        // Too much output to follow. tmux dropped it; skip to the present.
        if (first === `%${this.options.ref.pane}`) {
          this.send([`refresh-client -A '%${this.options.ref.pane}:continue'`])
          this.requestCapture()
        }
        return
      case '%exit':
        this.end('session ended', true)
        return
      case '%layout-change':
      case '%window-close':
      case '%unlinked-window-close':
      case '%window-pane-changed':
        this.requestCapture()
        return
      default:
        return
    }
  }

  // Until tmux answers the attach, lines may also come from login files.
  private handleGreeting(line: string): void {
    if (line === GONE) return this.end('session ended', true)
    if (line === NO_TMUX) return this.end('tmux is not installed there', true)
    if (line.startsWith('%end ')) {
      this.attached = true
      this.idleTimer = setInterval(() => this.requestCapture(), IDLE_CAPTURE_MS)
      this.requestCapture()
    } else if (line.startsWith('%error ')) {
      this.end(this.greeting.at(-1) ?? 'tmux refused to attach', false)
    } else {
      this.greeting = [...this.greeting, line].slice(-5)
    }
  }

  // Sent as one line, tmux runs the commands with nothing in between, so a
  // screen and the cursor read with it belong together. After a command that
  // fails, tmux skips the rest of the line.
  private send(commands: string[], done: (replies: Reply[]) => void = () => {}): void {
    this.pending.push({ count: commands.length, replies: [], done })
    this.process.write(`${commands.join(' ; ')}\n`)
  }

  private handleReply(reply: Reply): void {
    const pending = this.pending[0]
    if (!pending) return
    pending.replies.push(reply)
    if (reply.ok && pending.replies.length < pending.count) return
    this.pending.shift()
    pending.done(pending.replies)
  }

  // ---- frames -------------------------------------------------------------------

  private requestCapture(): void {
    this.captureWanted = true
    if (this.capturing || this.captureTimer || this.ended) return
    this.capture()
  }

  private capture(): void {
    this.capturing = true
    this.captureWanted = false
    this.expectReply()
    const target = `%${this.options.ref.pane}`
    this.send(
      [`display-message -p -t ${target} '${STATE_FORMAT}'`, `capture-pane -p -e -N -t ${target}`],
      ([stateReply, screenReply]) => {
        if (this.replyTimer) clearTimeout(this.replyTimer)
        this.replyTimer = null
        const state = stateReply?.ok ? parsePaneState(stateReply.lines[0] ?? '') : null
        if (!state || !screenReply?.ok) return this.end('session ended', true)
        this.fitWindow(state.window)
        this.emit(state, screenReply!.lines)
        this.captureTimer = setTimeout(() => {
          this.captureTimer = null
          this.capturing = false
          if (this.captureWanted) this.capture()
        }, MIN_CAPTURE_GAP_MS)
      },
    )
  }

  // Caps the pane's window at the phone's grid, for as long as this client is
  // attached. Done again if the pane was moved to another window.
  private fitWindow(window: string): void {
    if (window === this.window) return
    this.window = window
    if (!this.options.resize) return
    const size = `${this.options.cols}x${this.options.rows}`
    this.send([`refresh-client -C ${window}:${size}`], ([reply]) => {
      // tmux 3.2 can only size the whole client.
      if (!reply?.ok) this.send([`refresh-client -C ${size}`])
      this.requestCapture()
    })
  }

  private emit(state: ReturnType<typeof parsePaneState> & object, captured: string[]): void {
    const lines = parseCapture(captured.slice(0, state.rows))
    while (lines.length < state.rows) lines.push([])
    const text = lines.map(plainText)
    this.options.onFrame({
      cols: state.cols,
      rows: state.rows,
      cursor: state.cursor,
      alternate: state.alternate,
      history: state.history,
      title: cleanTitle(state.title),
      asking: asksForChoice(text),
      status: state.dead ? 'ended' : claudeStatus(state.title, text),
      lines,
    })
  }
}
