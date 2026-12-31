import { afterEach, describe, expect, test } from 'bun:test'
import { layoutRows } from '../src/glass/display/textPage'
import { renderPage, toGlassPage } from '../src/glass/render'
import type { AppSnapshot } from '../src/glass/shared'
import type { StreamHandlers, Target, TerminalApi } from '../src/terminal/client'
import { EventStream } from '../src/terminal/client'
import { TerminalController } from '../src/terminal/controller'
import { DEFAULT_COLOR, type Device, type HubView, type Run, type ScreenEvent, type TerminalSession } from '../src/terminal/types'
import { FakeHost } from './fakeHost'
import { GlassesDisplay } from '../src/glass/display/driver'

const session = (id: string, over: Partial<TerminalSession> = {}): TerminalSession => ({
  id, kind: 'claude', name: `Task ${id}`, detail: 'shop · 0:0', status: 'idle', lastActivity: 0, ...over,
})
const device = (id: string, over: Partial<Device> = {}): Device => ({
  id, name: id, isLocal: id === 'local', state: 'online', message: '', sessions: [], ...over,
})
const run = (text: string): Run[] => [[0, text, DEFAULT_COLOR, DEFAULT_COLOR, 0]]

class FakeApi implements TerminalApi {
  calls: unknown[][] = []
  hub!: StreamHandlers<HubView>
  screen!: StreamHandlers<ScreenEvent>
  size = { cols: 0, rows: 0 }
  open = 0
  failure: string | null = null
  past: string[] = []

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
  sendKey = (_: Target, key: string) => this.note('key', key)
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

function setUp(devices: Device[] = [device('local', { name: 'studio-mac' })]) {
  const api = new FakeApi()
  const controller = new TerminalController(api)
  const events: string[] = []
  controller.hooks = { startVoice: () => events.push('voice'), exit: () => events.push('exit'), voiceSessionCount: () => 2 }
  controller.connect()
  api.hub.onState(null)
  api.hub.onEvent({ devices, tailscale: 'on' })
  const text = () => {
    const page = controller.page()
    return page.kind === 'text' ? layoutRows(page.rows) : '(picture)'
  }
  const choose = (label: string) => {
    for (let i = 0; i < 30 && !text().includes(`▶ ${label}`); i++) controller.handle('down')
    expect(text()).toContain(`▶ ${label}`)
    controller.handle('tap')
  }
  return { api, controller, events, text, choose }
}

const settled = () => Bun.sleep(1)

describe('lists', () => {
  test('home shows the computers with what needs attention', () => {
    const { text } = setUp([
      device('local', { name: 'studio-mac', sessions: [session('1', { status: 'waiting' }), session('2', { status: 'working' }), session('3')] }),
      device('homelab', { sessions: [session('1')] }),
      device('attic', { state: 'offline' }),
      device('shed', { state: 'unreachable', message: 'ssh key not accepted' }),
    ])
    const rows = text().split('\n')
    expect(rows).toHaveLength(10)
    expect(rows[1]).toMatch(/^▶ studio-mac +◆ 1 waiting  ◐ 1 working$/)
    expect(rows[2]).toMatch(/homelab +1 session$/)
    expect(rows[3]).toMatch(/attic +offline$/)
    expect(rows[4]).toMatch(/shed +unreachable$/)
    expect(rows[5]).toMatch(/New Claude session +on studio-mac$/)
    expect(rows[6]).toMatch(/Voice sessions +2$/)
  })

  test('says why a computer cannot be used', () => {
    const { text, choose } = setUp([device('shed', { state: 'unreachable', message: 'not trusted yet. Run once: ssh dev@shed.example.ts.net' })])
    choose('shed')
    expect(text().replaceAll('\n', ' ')).toContain('Run once: ssh dev@shed.example.ts.net')
    expect(text()).not.toContain('New Claude')
  })

  test('the selection stays on its row when the list changes', () => {
    const sessions = [session('1'), session('2'), session('3')]
    const { api, controller, text, choose } = setUp([device('homelab', { sessions })])
    choose('homelab')
    controller.handle('down')
    controller.handle('down')
    expect(text()).toContain('▶ Task 3')
    api.hub.onEvent({ devices: [device('homelab', { sessions: [session('0'), ...sessions.slice(1)] })], tailscale: 'on' })
    expect(text()).toContain('▶ Task 3')
    api.hub.onEvent({ devices: [device('homelab', { sessions: [] })], tailscale: 'on' })
    expect(text()).toContain('▶ New Claude session')
  })

  test('long lists scroll', () => {
    const sessions = Array.from({ length: 20 }, (_, i) => session(String(i + 1)))
    const { controller, text, choose } = setUp([device('homelab', { sessions })])
    choose('homelab')
    expect(text().split('\n')).toHaveLength(10)
    expect(text()).toEndWith('▼')
    for (let i = 0; i < 40; i++) controller.handle('down')
    expect(text()).toContain('▶ End a session…')
    expect(text()).toEndWith('▲')
  })

  test('an unreachable backend is shown', () => {
    const { api, text } = setUp()
    api.hub.onState('unauthorized')
    expect(text()).toContain('reconnecting…')
    const fresh = setUp([])
    fresh.controller.hub = null
    fresh.api.hub.onState('unauthorized')
    expect(fresh.text()).toContain('Cannot reach the backend: unauthorized')
  })

  test('leaving the app is asked first', () => {
    const { controller, events, text, choose } = setUp()
    controller.handle('double-tap')
    controller.handle('tap')
    expect(events).toEqual([])
    controller.handle('double-tap')
    expect(text()).toContain('▶ Stay')
    choose('Close the app')
    expect(events).toEqual(['exit'])
  })
})

describe('starting and ending', () => {
  test('a new session opens by itself', async () => {
    const { api, choose, controller } = setUp()
    choose('New Claude session')
    controller.handle('tap')
    await settled()
    expect(api.calls).toEqual([['start', 'local', 'claude'], ['watch', 'local', '9-1']])
    expect(controller.screen.name).toBe('terminal')
  })

  test('a failed start says why and stays', async () => {
    const { api, choose, text } = setUp()
    api.failure = 'Claude Code is not installed there'
    choose('New Claude session')
    await settled()
    expect(text()).toContain('! Claude Code is not installed there')
    expect(text()).toContain('Claude Code G2')
  })

  test('ending takes a confirmation that starts on "Keep it"', async () => {
    const { api, choose, controller, text } = setUp([device('homelab', { sessions: [session('1'), session('2')] })])
    choose('homelab')
    choose('End a session…')
    choose('Task 2')
    expect(text()).toContain('▶ Keep it')
    controller.handle('tap')
    await settled()
    expect(api.calls).toEqual([])
    choose('Task 2')
    expect(text()).toContain('“Task 2”')
    choose('End session')
    await settled()
    expect(api.calls).toEqual([['end', 'homelab', '2']])
    expect(text()).toContain('Session ended')
    expect(text()).not.toContain('Task 2')
  })
})

describe('the terminal', () => {
  function open(sessionOver: Partial<TerminalSession> = {}) {
    const all = setUp([device('homelab', { sessions: [session('1', sessionOver)] })])
    all.choose('homelab')
    all.choose('Task 1')
    const visible = () => {
      const page = all.controller.page()
      return page.kind === 'terminal' ? page.picture.lines.map((runs) => runs[0]?.[1] ?? '') : []
    }
    return { ...all, visible }
  }

  test('asks for the grid that fits and applies changed lines', () => {
    const { api, visible, text } = open()
    expect(api.size).toMatchObject({ cols: 80, rows: 22 })
    expect(text()).toContain('Opening…')
    // Changes to a screen that never arrived are of no use.
    api.frame(['x'], { full: false })
    expect(text()).toContain('Opening…')
    api.frame(['one', 'two'])
    api.screen.onEvent({
      kind: 'screen', full: false, ...api.size, cursor: { x: 3, y: 1, visible: true }, alternate: false, history: 0,
      title: '', asking: false, status: 'idle', lines: [{ y: 1, runs: run('2') }],
    })
    expect(visible().slice(0, 3)).toEqual(['one', '2', ''])
    expect(visible()).toHaveLength(22)
  })

  test('a question: swipes move, a tap answers; otherwise a tap speaks', async () => {
    const { api, controller, events } = open()
    api.frame(['❯ 1. Yes', '  2. No'], { asking: true, status: 'waiting' })
    controller.handle('down')
    controller.handle('up')
    controller.handle('tap')
    api.frame(['done'])
    controller.handle('tap')
    expect(api.calls.slice(1)).toEqual([['key', 'down'], ['key', 'up'], ['key', 'enter']])
    expect(events).toEqual(['voice'])
    controller.sendText('fix it')
    expect(api.calls.at(-1)).toEqual(['text', 'fix it'])
  })

  test('swipes scroll back through history and a double tap returns', async () => {
    const { api, controller, visible } = open()
    api.past = Array.from({ length: 500 }, (_, i) => `old ${i}`)
    api.frame(Array.from({ length: 22 }, (_, i) => `live ${i}`))
    controller.handle('up')
    controller.page()
    await settled()
    expect(visible().slice(0, 21)).toEqual([...Array.from({ length: 20 }, (_, i) => `old ${480 + i}`), 'live 0'])
    // New output does not move the lines being read.
    api.past = [...api.past, 'live 0']
    api.frame(Array.from({ length: 22 }, (_, i) => `live ${i + 1}`))
    expect(visible()[0]).toBe('old 480')
    for (let i = 0; i < 40; i++) {
      controller.handle('up')
      controller.page()
      await settled()
    }
    expect(visible()[0]).toBe('old 0')
    const requests = api.calls.filter(([name]) => name === 'history')
    expect(requests.length).toBeLessThan(10)
    controller.handle('double-tap')
    expect(controller.screen.name).toBe('terminal')
    expect(visible()[0]).toBe('live 1')
    controller.handle('up')
    controller.handle('down')
    expect(controller.view!.isScrolled).toBe(false)
  })

  test('history that fails to load is not asked for over and over', async () => {
    const { api, controller, choose } = setUp([device('homelab', { sessions: [session('1')] })])
    api.past = Array.from({ length: 300 }, (_, i) => `old ${i}`)
    choose('homelab')
    choose('Task 1')
    api.frame(['now'])
    // The glasses draw the page again after every change.
    const stop = controller.subscribe(() => void controller.page())
    api.failure = 'backend is gone'
    controller.handle('up')
    await Bun.sleep(50)
    expect(api.calls.filter(([name]) => name === 'history')).toHaveLength(1)
    stop()
  })

  test('history that tmux dropped or wrapped anew is read again', async () => {
    const { api, controller, visible } = open()
    api.past = Array.from({ length: 50 }, (_, i) => `old ${i}`)
    api.frame(['live'])
    controller.handle('up')
    controller.page()
    await settled()
    api.past = Array.from({ length: 45 }, (_, i) => `new ${i}`)
    api.frame(['live'])
    controller.page()
    await settled()
    expect(visible()[0]).toBe('new 30')
  })

  test('full-screen programs get page keys', () => {
    const { api, controller } = open()
    api.frame(['vim'], { alternate: true })
    controller.handle('up')
    controller.handle('down')
    expect(api.calls.slice(1)).toEqual([['key', 'page-up'], ['key', 'page-down']])
  })

  test('the menu sends keys and goes back to the terminal', () => {
    const { api, controller, choose, text } = open()
    api.frame(['x'])
    controller.handle('double-tap')
    expect(text()).toContain('▶ Back to the sessions')
    choose('Ctrl + C')
    expect(api.calls.at(-1)).toEqual(['key', 'ctrl-c'])
    expect(controller.screen.name).toBe('terminal')
    controller.handle('double-tap')
    choose('Larger text')
    expect(api.size).toMatchObject({ cols: 62, rows: 16 })
    expect(api.open).toBe(1)
    controller.handle('double-tap')
    choose('Back to the sessions')
    expect(api.open).toBe(0)
  })

  test('plain text: rows that fit, ending with the last text', () => {
    const { api, controller, choose, text } = open()
    api.frame(['x'])
    controller.handle('double-tap')
    choose('Show as plain text')
    expect(api.size).toMatchObject({ cols: 50, rows: 22 })
    api.frame(Array.from({ length: 15 }, (_, i) => `row ${i}`), { cursor: { x: 0, y: 14, visible: true } })
    expect(text().split('\n').slice(0, 9)).toEqual(Array.from({ length: 9 }, (_, i) => `row ${i + 6}`))
  })

  test('connection problems and the end are shown over the last screen', () => {
    const { api, controller, choose } = open()
    const note = () => {
      const page = controller.page()
      return page.kind === 'terminal' ? page.picture.note : undefined
    }
    api.frame(['x'])
    expect(note()).toBeNull()
    api.screen.onState('connection lost')
    expect(note()).toBe('reconnecting: connection lost')
    api.frame(['x'])
    expect(note()).toBeNull()
    api.screen.onEvent({ kind: 'end', reason: 'session ended', gone: true })
    expect(note()).toBe('session ended - 2tap: menu')
    expect(api.open).toBe(0)
    controller.handle('tap')
    controller.handle('double-tap')
    choose('Back to the sessions')
    expect(controller.screen.name).toBe('device')
  })

  test('nothing is streamed while the glasses show something else', () => {
    const { api, controller } = open()
    controller.suspend()
    expect(api.open).toBe(0)
    controller.resume()
    controller.resume()
    expect(api.open).toBe(1)
  })
})

test('every page fits on the glasses', async () => {
  const long = 'A very long session name about refactoring the payment service and its tests'
  const { api, controller } = setUp([
    device('local', { name: 'studio-mac', sessions: [session('1', { name: long, status: 'waiting' }), session('2', { kind: 'other', status: 'running' })] }),
    device('homelab-with-a-rather-long-name-in-the-tailnet-somewhere', { state: 'unreachable', message: 'x'.repeat(300) }),
  ])
  const host = new FakeHost()
  const display = new GlassesDisplay(host)
  const target = { device: 'local', session: '1' }
  const screens: (() => void)[] = [
    () => controller.goHome(),
    () => { controller.screen = { name: 'device', device: 'local' } },
    () => { controller.screen = { name: 'device', device: 'homelab-with-a-rather-long-name-in-the-tailnet-somewhere' } },
    () => { controller.screen = { name: 'pick-end', device: 'local' } },
    () => { controller.screen = { name: 'confirm-end', target, title: long, back: { name: 'home' } } },
    () => controller.openSession(target, long),
    () => { controller.screen = { name: 'menu' } },
    () => { controller.screen = { name: 'exit' } },
    () => controller.say(`! ${long} ${long}`),
  ]
  for (const show of screens) {
    show()
    display.show(toGlassPage(controller.page()))
    await Bun.sleep(15)
    expect(host.text().split('\n').length).toBeGreaterThan(1)
  }
  expect(api.open).toBe(1)
})

test('the voice pages fit too', async () => {
  const controller = new TerminalController(new FakeApi())
  controller.screen = { name: 'voice' }
  const words = 'please fix the login test that has been failing on the build server since Tuesday '.repeat(6)
  const base: AppSnapshot = {
    mode: 'main', activeSessionId: null, transcript: [], activeBusy: false, recordStartedAt: Date.now(),
    sessions: Array.from({ length: 9 }, (_, i) => ({ id: String(i), title: words, projectName: 'shop', createdAt: 0, lastActiveAt: 0 })),
    pendingTranscript: words, projects: ['shop', 'blog'], sessionScrollOffset: 0, error: null, connection: 'ok',
    confirmAction: null, lastActivityAt: 0, confirmTranscriptFlow: 'terminal', scrollingTranscript: false, sidebarVisible: false,
    pendingQuestion: { toolUseId: 'x', text: words, options: ['Yes', words] },
  }
  const host = new FakeHost()
  const display = new GlassesDisplay(host)
  const pages: Partial<AppSnapshot>[] = [
    {}, { mode: 'recording-terminal' }, { mode: 'transcribing' }, { mode: 'confirming-transcript' }, { mode: 'picking-project' },
    { mode: 'answering' }, { mode: 'unconfigured' },
    {
      activeSessionId: '1',
      transcript: [
        { kind: 'user', text: words, ts: 0 }, { kind: 'assistant_text', text: words, ts: 0 },
        { kind: 'tool_use', toolUseId: 'a', name: 'Read', input: { file_path: '/x/login.ts' }, ts: 0 },
        { kind: 'tool_result', toolUseId: 'a', content: 'ok', isError: false, ts: 0 },
      ],
    },
  ]
  for (const over of pages) {
    display.show(renderPage({ ...base, ...over }, { highlightedIndex: 0, screen: '' }, controller))
    await Bun.sleep(15)
    expect(host.text()).not.toBe('')
  }
})

describe('event streams', () => {
  let server: ReturnType<typeof Bun.serve> | null = null
  afterEach(() => void server?.stop(true))

  test('reassembles split events, reconnects, and stops when closed', async () => {
    let requests = 0
    server = Bun.serve({
      port: 0,
      fetch() {
        requests++
        if (requests === 2) return Response.json({ error: 'too many streams' }, { status: 429 })
        const bytes = new TextEncoder().encode(`: ping\n\ndata: {"n":"${requests}é"}\n\n`)
        return new Response(new ReadableStream({
          async start(controller) {
            for (const byte of bytes) {
              controller.enqueue(new Uint8Array([byte]))
              if (byte > 127) await Bun.sleep(2)
            }
            if (requests === 1) controller.close()
          },
        }))
      },
    })
    const events: unknown[] = []
    const states: (string | null)[] = []
    const stream = new EventStream<unknown>((signal) => fetch(server!.url, { signal }), {
      onEvent: (event) => events.push(event),
      onState: (problem) => states.push(problem),
    })
    for (let i = 0; i < 400 && events.length < 2; i++) await Bun.sleep(10)
    expect(events).toEqual([{ n: '1é' }, { n: '3é' }])
    expect(states).toEqual([null, 'connection lost', 'too many streams', null])
    stream.close()
    await Bun.sleep(1200)
    expect(requests).toBe(3)
  }, 10_000)

  test('a silent connection is given up', async () => {
    server = Bun.serve({ port: 0, fetch: () => new Response(new ReadableStream({ start() {} })) })
    const states: (string | null)[] = []
    const stream = new EventStream((signal) => fetch(server!.url, { signal }), {
      onEvent() {}, onState: (problem) => states.push(problem),
    }, 100)
    for (let i = 0; i < 100 && states.at(-1) !== 'connection lost'; i++) await Bun.sleep(10)
    expect(states.at(-1)).toBe('connection lost')
    stream.close()
  })
})
