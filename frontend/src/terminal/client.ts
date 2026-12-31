import { authFetch } from '../api'
import type { HubView, KeyName, Run, ScreenEvent } from './types'

// The backend's /api/terminal routes.

export interface StreamHandlers<T> {
  onEvent(event: T): void
  // Called with null once connected, and with the reason when it is lost.
  onState(problem: string | null): void
}

export interface TerminalApi {
  watchHub(handlers: StreamHandlers<HubView>): Closable
  watchScreen(target: Target, size: { cols: number; rows: number }, handlers: StreamHandlers<ScreenEvent>): Closable
  start(device: string, kind: 'claude' | 'shell'): Promise<string>
  end(target: Target): Promise<void>
  sendKey(target: Target, key: KeyName): Promise<void>
  sendText(target: Target, text: string): Promise<void>
  history(target: Target, start: number, count: number): Promise<{ history: number; lines: Run[][] }>
}

export interface Closable {
  close(): void
}

export interface Target {
  device: string
  session: string
}

// The backend gives up on a slow computer after 10 seconds.
const INPUT_TIMEOUT_MS = 15_000
const RETRY_MS = { first: 1_000, max: 30_000 }
// The backend sends something at least every 15 seconds.
const SILENCE_MS = 40_000

// A server-sent event stream read with fetch, because EventSource cannot send
// the Authorization header. Reconnects until closed.
export class EventStream<T> implements Closable {
  private isClosed = false
  private abort = new AbortController()
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retryDelay = RETRY_MS.first

  constructor(
    private readonly open: (signal: AbortSignal) => Promise<Response>,
    private readonly handlers: StreamHandlers<T>,
    private readonly silenceMs = SILENCE_MS,
  ) {
    void this.connect()
  }

  close(): void {
    this.isClosed = true
    this.abort.abort()
    if (this.retryTimer) clearTimeout(this.retryTimer)
  }

  private async connect(): Promise<void> {
    const abort = (this.abort = new AbortController())
    let watchdog = setTimeout(() => abort.abort(), this.silenceMs)
    const heard = () => {
      clearTimeout(watchdog)
      watchdog = setTimeout(() => abort.abort(), this.silenceMs)
    }
    let problem = 'connection lost'
    try {
      const response = await this.open(abort.signal)
      if (!response.ok) throw new Error(await readError(response))
      if (this.isClosed) return
      this.handlers.onState(null)
      await this.read(response, heard)
    } catch (err) {
      if (!abort.signal.aborted) problem = (err as Error).message || problem
    } finally {
      clearTimeout(watchdog)
      abort.abort()
    }
    if (this.isClosed) return
    this.handlers.onState(problem)
    if (this.isClosed) return
    this.retryTimer = setTimeout(() => void this.connect(), this.retryDelay)
    this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MS.max)
  }

  private async read(response: Response, heard: () => void): Promise<void> {
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let rest = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done || this.isClosed) return
      heard()
      const parts = (rest + decoder.decode(value, { stream: true })).split('\n\n')
      rest = parts.pop()!
      for (const part of parts) {
        if (!part.startsWith('data: ')) continue
        this.retryDelay = RETRY_MS.first
        this.handlers.onEvent(JSON.parse(part.slice(6)) as T)
        if (this.isClosed) return
      }
    }
  }
}

async function readError(response: Response): Promise<string> {
  try {
    return ((await response.json()) as { error: string }).error
  } catch {
    return `HTTP ${response.status}`
  }
}

const ROOT = '/api/terminal'
const sessionPath = ({ device, session }: Target) =>
  `${ROOT}/devices/${encodeURIComponent(device)}/sessions/${encodeURIComponent(session)}`

async function send<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await authFetch(path, { method, signal, ...(body ? { body: JSON.stringify(body) } : {}) })
  if (!response.ok) throw new Error(await readError(response))
  return (await response.json()) as T
}

// Input waits for the one before it, so none may take forever.
async function sendInput(target: Target, input: { key: KeyName } | { text: string; submit: true }): Promise<void> {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), INPUT_TIMEOUT_MS)
  try {
    await send('POST', `${sessionPath(target)}/input`, input, abort.signal)
  } catch (err) {
    throw abort.signal.aborted ? new Error('no answer (timed out)') : err
  } finally {
    clearTimeout(timer)
  }
}

export const terminalApi: TerminalApi = {
  watchHub: (handlers) => new EventStream((signal) => authFetch(`${ROOT}/hub`, { signal }), handlers),
  watchScreen: (target, { cols, rows }, handlers) =>
    new EventStream((signal) => authFetch(`${sessionPath(target)}/screen?cols=${cols}&rows=${rows}`, { signal }), handlers),
  start: async (device, kind) =>
    (await send<{ id: string }>('POST', `${ROOT}/devices/${encodeURIComponent(device)}/sessions`, { kind })).id,
  end: async (target) => void (await send('DELETE', sessionPath(target))),
  sendKey: (target, key) => sendInput(target, { key }),
  sendText: (target, text) => sendInput(target, { text, submit: true }),
  history: (target, start, count) => send('GET', `${sessionPath(target)}/history?start=${start}&count=${count}`),
}
