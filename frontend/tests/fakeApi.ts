import type { StreamHandlers, Target, TerminalApi } from '../src/terminal/client'
import { DEFAULT_COLOR, type Device, type HubView, type Run, type ScreenEvent, type TerminalSession } from '../src/terminal/types'

export const session = (id: string, over: Partial<TerminalSession> = {}): TerminalSession => ({
  id, kind: 'claude', name: `Task ${id}`, detail: 'shop · 0:0', status: 'idle', lastActivity: 0, ...over,
})
export const device = (id: string, over: Partial<Device> = {}): Device => ({
  id, name: id, isLocal: id === 'local', state: 'online', message: '', sessions: [], ...over,
})
export const run = (text: string): Run[] => [[0, text, DEFAULT_COLOR, DEFAULT_COLOR, 0]]

// A stand-in for the backend.
export class FakeApi implements TerminalApi {
  calls: unknown[][] = []
  hub!: StreamHandlers<HubView>
  screen!: StreamHandlers<ScreenEvent>
  size = { cols: 0, rows: 0 }
  open = 0
  failure: string | null = null
  past: string[] = []
  keyDelay = 0
  onKey: () => void = () => {}

  watchHub(handlers: StreamHandlers<HubView>) {
    this.hub = handlers
    return { close() {} }
  }
  watchScreen(target: Target, size: { cols: number; rows: number }, handlers: StreamHandlers<ScreenEvent>) {
    this.calls.push(['watch', target.device, target.session])
    this.screen = handlers
    this.size = size
    this.open++
    return { close: () => void this.open-- }
  }
  private async note(...call: unknown[]) {
    this.calls.push(call)
    if (this.failure) throw new Error(this.failure)
  }
  start = async (deviceId: string, kind: string) => {
    await this.note('start', deviceId, kind)
    return '9-1'
  }
  end = (target: Target) => this.note('end', target.device, target.session)
  sendKey = async (_: Target, key: string) => {
    await this.note('key', key)
    if (this.keyDelay) await new Promise((resolve) => setTimeout(resolve, this.keyDelay))
    this.onKey()
  }
  sendText = (_: Target, text: string) => this.note('text', text)
  history = async (_: Target, start: number, count: number) => {
    await this.note('history', start, count)
    return { history: this.past.length, lines: this.past.slice(start, start + count).map(run) }
  }

  frame(lines: string[], over: Partial<ScreenEvent & { kind: 'screen' }> = {}) {
    this.screen.onEvent({
      kind: 'screen', full: true, ...this.size, cursor: { x: 0, y: 0, visible: true }, alternate: false,
      history: this.past.length, title: '', asking: false, status: 'idle',
      lines: lines.map((text, y) => ({ y, runs: run(text) })), ...over,
    })
  }
}
