import express, { type NextFunction, type Request, type Response, type Router } from 'express'
import { bearerHeaderAuth } from '../auth.ts'
import { NotFoundError, type TerminalHub } from './hub.ts'
import { cleanText, isKeyName, paneRefId, parsePaneRef, type PaneRef } from './tmux.ts'
import { PaneViewer, type Frame } from './viewer.ts'

// HTTP routes under /api/terminal. All of them need the bearer token in the
// Authorization header; a token in the URL is not accepted here, because URLs
// end up in logs.

const MAX_BODY = '16kb'
const MAX_TEXT = 4_000
const MAX_HISTORY_LINES = 200
const PING_MS = 15_000
const GRID = { cols: { min: 20, max: 200, usual: 80 }, rows: { min: 5, max: 60, usual: 22 } }

export interface TerminalRouterOptions {
  token: string
  hub: TerminalHub
  maxViewers?: number
  maxWatchers?: number
}

// One server-sent event stream. The phone reads it with fetch(), which can
// send the header that EventSource cannot.
class EventStream {
  onDrain: () => void = () => {}
  private open = true

  constructor(private readonly res: Response, onClose: () => void) {
    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-store, no-transform')
    res.setHeader('X-Accel-Buffering', 'no')
    res.flushHeaders()
    const ping = setInterval(() => this.open && res.write(': ping\n\n'), PING_MS)
    res.on('drain', () => this.onDrain())
    res.on('close', () => {
      this.open = false
      clearInterval(ping)
      onClose()
    })
  }

  // False while the phone is slower than the terminal.
  get isReady(): boolean {
    return this.open && !this.res.writableNeedDrain
  }

  send(event: unknown): void {
    if (this.open) this.res.write(`data: ${JSON.stringify(event)}\n\n`)
  }

  end(): void {
    if (this.open) this.res.end()
  }
}

// Sends only the lines that changed since the frame the phone last got.
class FrameSender {
  private sent: { size: string; lines: string[] } | null = null
  private latest: Frame | null = null
  private lastEvent = ''

  constructor(private readonly stream: EventStream) {
    stream.onDrain = () => this.flush()
  }

  push(frame: Frame): void {
    this.latest = frame
    this.flush()
  }

  private flush(): void {
    if (!this.latest || !this.stream.isReady) return
    const { lines, ...rest } = this.latest
    this.latest = null
    const size = `${rest.cols}x${rest.rows}`
    const before = this.sent?.size === size ? this.sent.lines : null
    const encoded = lines.map((line) => JSON.stringify(line))
    const changed = lines.flatMap((runs, y) => (encoded[y] === before?.[y] ? [] : [{ y, runs }]))
    this.sent = { size, lines: encoded }
    const state = JSON.stringify(rest)
    if (before && changed.length === 0 && state === this.lastEvent) return
    this.lastEvent = state
    this.stream.send({ kind: 'screen', full: before === null, ...rest, lines: changed })
  }
}

function readSize(value: unknown, { min, max, usual }: { min: number; max: number; usual: number }): number {
  const size = Number(value ?? usual)
  return Number.isInteger(size) ? Math.min(max, Math.max(min, size)) : usual
}

function readRef(req: Request): PaneRef {
  const ref = parsePaneRef(String(req.params.session))
  if (!ref) throw new NotFoundError('session not found')
  return ref
}

export function terminalRouter(options: TerminalRouterOptions): Router {
  const { token, hub, maxViewers = 6, maxWatchers = 12 } = options
  let viewers = 0
  let watchers = 0

  const router = express.Router()
  router.use(bearerHeaderAuth(token))
  router.use(express.json({ limit: MAX_BODY }))

  const device = (req: Request) => String(req.params.device)
  const handle = (action: (req: Request, res: Response) => Promise<void>) =>
    async (req: Request, res: Response) => {
      try {
        await action(req, res)
      } catch (error) {
        if (res.headersSent) return void res.end()
        const status = error instanceof NotFoundError ? 404 : 502
        res.status(status).json({ error: (error as Error).message })
      }
    }

  // Computers and sessions, live.
  router.get('/hub', handle(async (_req, res) => {
    if (watchers >= maxWatchers) return void res.status(429).json({ error: 'too many streams' })
    watchers++
    let stop = () => {}
    const stream = new EventStream(res, () => {
      watchers--
      stop()
    })
    stop = hub.watch((view) => stream.send({ kind: 'hub', ...view }))
  }))

  router.post('/devices/:device/sessions', handle(async (req, res) => {
    const kind: unknown = req.body?.kind
    if (kind !== 'claude' && kind !== 'shell') {
      return void res.status(400).json({ error: 'kind must be "claude" or "shell"' })
    }
    const ref = await hub.start(device(req), kind)
    res.status(201).json({ id: paneRefId(ref) })
  }))

  router.delete('/devices/:device/sessions/:session', handle(async (req, res) => {
    await hub.end(device(req), readRef(req))
    res.json({ ok: true })
  }))

  router.post('/devices/:device/sessions/:session/input', handle(async (req, res) => {
    const { text, key, submit } = (req.body ?? {}) as Record<string, unknown>
    const ref = readRef(req)
    if (isKeyName(key)) {
      await hub.sendKey(device(req), ref, key)
    } else if (typeof text === 'string' && text.length <= MAX_TEXT && cleanText(text)) {
      await hub.sendText(device(req), ref, text, submit === true)
    } else {
      return void res.status(400).json({ error: `send a known "key", or "text" of 1 to ${MAX_TEXT} characters` })
    }
    res.json({ ok: true })
  }))

  router.get('/devices/:device/sessions/:session/history', handle(async (req, res) => {
    const start = Number(req.query.start)
    const count = Number(req.query.count)
    if (!Number.isInteger(start) || start < 0 || start > 1e9 || !Number.isInteger(count) || count < 1) {
      return void res.status(400).json({ error: 'start and count must be whole numbers' })
    }
    res.json(await hub.history(device(req), readRef(req), start, Math.min(count, MAX_HISTORY_LINES)))
  }))

  // The live screen of one session.
  router.get('/devices/:device/sessions/:session/screen', handle(async (req, res) => {
    const ref = readRef(req)
    if (viewers >= maxViewers) return void res.status(429).json({ error: 'too many streams' })
    viewers++
    let viewer: PaneViewer | null = null
    let isOver = false
    const release = () => {
      if (isOver) return
      isOver = true
      viewers--
      viewer?.close()
    }
    res.on('close', release)
    let target
    try {
      target = await hub.session(device(req), ref)
    } catch (error) {
      release()
      throw error
    }
    if (isOver) return
    const stream = new EventStream(res, release)
    const sender = new FrameSender(stream)
    viewer = new PaneViewer({
      device: target,
      ref,
      cols: readSize(req.query.cols, GRID.cols),
      rows: readSize(req.query.rows, GRID.rows),
      resize: hub.config.resizeWindows,
      onFrame: (frame) => sender.push(frame),
      onEnd: (reason, gone) => {
        stream.send({ kind: 'end', reason, gone })
        stream.end()
      },
    })
  }))

  // Express would answer a bad body with an HTML page and a stack trace.
  router.use((error: { status?: number }, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(error)
    const status = error.status === 413 ? 413 : 400
    res.status(status).json({ error: status === 413 ? 'request too large' : 'bad request' })
  })
  return router
}
