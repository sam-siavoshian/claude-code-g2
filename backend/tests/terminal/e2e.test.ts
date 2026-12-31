import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import express from 'express'
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { parseTerminalConfig } from '../../src/terminal/config.ts'
import { TerminalHub, type DeviceView, type HubView } from '../../src/terminal/hub.ts'
import { terminalRouter } from '../../src/terminal/routes.ts'
import type { Run } from '../../src/terminal/screen.ts'
import { plainText } from '../../src/terminal/screen.ts'
import type { Tailnet } from '../../src/terminal/tailscale.ts'

// Runs the real routes against a private tmux server (`tmux -L ccg2-test`), a
// stand-in for Claude Code and a stand-in for ssh. The user's own sessions and
// computers are never touched.

const SOCKET = 'ccg2-test'
const TOKEN = 'test-token-0123456789'
const FIXTURES = path.join(import.meta.dir, 'fixtures/bin')
const hasTmux = Bun.which('tmux') !== null

const tmux = (...args: string[]) => {
  const { stdout, exitCode } = Bun.spawnSync(['tmux', '-u', '-L', SOCKET, '-f', '/dev/null', ...args])
  return { out: stdout.toString().trimEnd(), ok: exitCode === 0 }
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const childPids = () =>
  Bun.spawnSync(['pgrep', '-P', String(process.pid)]).stdout.toString().split('\n').filter(Boolean).map(Number)

async function until<T>(what: string, check: () => T | undefined | false | null, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(25)
  }
}

interface ScreenEvent {
  kind: 'screen' | 'end'
  full: boolean
  cols: number
  rows: number
  cursor: { x: number; y: number; visible: boolean }
  history: number
  asking: boolean
  status: string
  title: string
  alternate: boolean
  lines: { y: number; runs: Run[] }[]
  reason?: string
  gone?: boolean
}

// Reads a stream the way the phone does.
class Stream<T> {
  events: T[] = []
  status = 0
  isClosed = false
  private abort = new AbortController()

  static async open<T>(url: string, headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` }) {
    const stream = new Stream<T>()
    const response = await fetch(url, { headers, signal: stream.abort.signal })
    stream.status = response.status
    void stream.read(response).catch(() => {}).finally(() => (stream.isClosed = true))
    return stream
  }

  private async read(response: Response) {
    let rest = ''
    const decoder = new TextDecoder()
    for await (const chunk of response.body!) {
      const parts = (rest + decoder.decode(chunk as Uint8Array, { stream: true })).split('\n\n')
      rest = parts.pop()!
      for (const part of parts) if (part.startsWith('data: ')) this.events.push(JSON.parse(part.slice(6)))
    }
  }

  close() {
    this.abort.abort()
  }
}

class ScreenStream {
  grid: string[] = []
  constructor(readonly stream: Stream<ScreenEvent>) {}
  private applied = 0
  get last() {
    return this.stream.events.filter((event) => event.kind === 'screen').at(-1)
  }
  text(): string {
    for (; this.applied < this.stream.events.length; this.applied++) {
      const event = this.stream.events[this.applied]!
      if (event.kind !== 'screen') continue
      if (event.full) this.grid = Array(event.rows).fill('')
      for (const { y, runs } of event.lines) this.grid[y] = plainText(runs)
    }
    return this.grid.join('\n')
  }
}

describe.if(hasTmux)('terminal over HTTP', () => {
  let folder = ''
  let sshLog = ''
  let server: Server
  let base = ''
  let hub: TerminalHub
  let tailnet: Tailnet | null
  const oldPath = process.env.PATH
  const streams: { close(): void }[] = []

  async function startServer(config: object = {}, limits: { maxViewers?: number } = {}) {
    hub = new TerminalHub({
      config: parseTerminalConfig(config),
      claudeBinary: path.join(FIXTURES, 'claude'),
      localFolder: () => folder,
      localName: 'studio-mac',
      localSocket: SOCKET,
      readTailnet: async () => tailnet,
      pollMs: 150,
      retryMs: { first: 100, max: 400 },
    })
    const app = express()
    app.use('/api/terminal', terminalRouter({ token: TOKEN, hub, ...limits }))
    server = await new Promise((resolve) => {
      const started = app.listen(0, '127.0.0.1', () => resolve(started))
    })
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/terminal`
  }

  const call = (method: string, route: string, body?: unknown, token = TOKEN) =>
    fetch(base + route, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    })

  async function watchHub() {
    const stream = await Stream.open<HubView>(`${base}/hub`)
    streams.push(stream)
    const device = (id: string): DeviceView | undefined => stream.events.at(-1)?.devices.find((d) => d.id === id)
    return { stream, device }
  }

  async function watchScreen(id: string, query = 'cols=80&rows=22', device = 'local') {
    const stream = await Stream.open<ScreenEvent>(`${base}/devices/${device}/sessions/${id}/screen?${query}`)
    streams.push(stream)
    return new ScreenStream(stream)
  }

  const newSession = (command: string, ...options: string[]) =>
    tmux('new-session', '-d', '-P', '-F', '#{pane_id}-#{pid}', '-x', '120', '-y', '40', ...options, command).out.replace('%', '')

  beforeAll(() => {
    folder = realpathSync(mkdtempSync(path.join(tmpdir(), 'ccg2-')))
    sshLog = path.join(folder, 'ssh.log')
    writeFileSync(sshLog, '')
    process.env.PATH = `${FIXTURES}:${oldPath}`
    process.env.CCG2_SSH_LOG = sshLog
  })

  afterEach(async () => {
    for (const stream of streams.splice(0)) stream.close()
    hub?.close()
    server?.closeAllConnections()
    server?.close()
    tmux('kill-server')
    await until('children to exit', () => childPids().every((pid) => !isAlive(pid)) || childPids().length === 0)
  })

  afterAll(() => {
    process.env.PATH = oldPath
    delete process.env.CCG2_SSH_LOG
    rmSync(folder, { recursive: true, force: true })
  })

  test('every route refuses a missing, wrong or URL token', async () => {
    tailnet = null
    await startServer()
    const id = newSession('cat')
    const routes: [string, string][] = [
      ['GET', '/hub'],
      ['POST', '/devices/local/sessions'],
      ['DELETE', `/devices/local/sessions/${id}`],
      ['POST', `/devices/local/sessions/${id}/input`],
      ['GET', `/devices/local/sessions/${id}/history?start=0&count=5`],
      ['GET', `/devices/local/sessions/${id}/screen`],
      ['GET', '/nothing-here'],
    ]
    for (const [method, route] of routes) {
      const body = method === 'POST' ? { kind: 'shell', key: 'enter' } : undefined
      expect((await call(method, route, body, '')).status).toBe(401)
      expect((await call(method, route, body, 'wrong-token-0123456789')).status).toBe(401)
      const withQuery = `${route}${route.includes('?') ? '&' : '?'}token=${TOKEN}`
      expect((await call(method, withQuery, body, '')).status).toBe(401)
    }
    expect(tmux('list-panes', '-a').out.split('\n')).toHaveLength(1)
  })

  test('Claude from start to end: ask, answer, talk, work, end', async () => {
    tailnet = null
    await startServer()
    const { device } = await watchHub()
    const started = await call('POST', '/devices/local/sessions', { kind: 'claude' })
    expect(started.status).toBe(201)
    const { id } = (await started.json()) as { id: string }

    const inHub = () => device('local')?.sessions.find((session) => session.id === id)
    await until('waiting status', () => inHub()?.status === 'waiting' && inHub()?.name === 'Demo task')
    expect(inHub()!.kind).toBe('claude')

    const screen = await watchScreen(id)
    await until('the question at the phone\'s size', () => /size 80x22[\s\S]*❯ 1\. Yes/.test(screen.text()))
    // Claude asks for permissions here: nothing is skipped.
    expect(screen.text()).toContain('--permission-mode default')
    expect(screen.last).toMatchObject({ asking: true, status: 'waiting', cols: 80, rows: 22, title: 'Demo task' })

    const input = `/devices/local/sessions/${id}/input`
    expect((await call('POST', input, { key: 'down' })).status).toBe(200)
    await until('the second choice', () => screen.text().includes('❯ 2. No'))
    await call('POST', input, { key: 'enter' })
    await until('the answer', () => screen.text().includes('chose 2') && !screen.last!.asking)

    const words = `it's $(id) "; rm -rf ~; 日本 -x`
    await call('POST', input, { text: words, submit: true })
    await until('working', () => screen.last!.status === 'working' && inHub()?.status === 'working')
    await until('the words, unchanged', () => screen.text().includes(`heard: ${words}`))
    await until('idle again', () => inHub()?.status === 'idle')

    expect((await call('DELETE', `/devices/local/sessions/${id}`)).status).toBe(200)
    await until('the end of the stream', () => screen.stream.isClosed)
    expect(screen.stream.events.at(-1)).toMatchObject({ kind: 'end', gone: true })
    await until('an empty list', () => device('local')?.sessions.length === 0)
    expect((await call('DELETE', `/devices/local/sessions/${id}`)).status).toBe(404)
  }, 30_000)

  test('the stream is the grid tmux has, cell for cell', async () => {
    tailnet = null
    await startServer()
    const art = path.join(folder, 'art.sh')
    writeFileSync(art, `printf '\\033[2J\\033[H'
i=1; while [ $i -le 60 ]; do printf 'line %s \\033[3%dm│ ██ 日本 ⎿ ✻\\033[0m\\n' $i $((i % 8)); i=$((i+1)); done
printf 'end'; exec cat >/dev/null`)
    const id = newSession(`sh ${art}`)
    const screen = await watchScreen(id, 'cols=80&rows=22')
    await until('the last line at 80x22', () => screen.last?.rows === 22 && screen.text().includes('\nend'))
    const pane = `%${id.split('-')[0]}`
    expect(tmux('display-message', '-p', '-t', pane, '#{pane_width}x#{pane_height}').out).toBe('80x22')
    expect(screen.text().trimEnd()).toBe(tmux('capture-pane', '-p', '-t', pane).out)
    const [x, y] = tmux('display-message', '-p', '-t', pane, '#{cursor_x} #{cursor_y}').out.split(' ').map(Number)
    expect(screen.last!.cursor).toEqual({ x: x!, y: y!, visible: true })

    // Scrollback comes in pages and joins up with the screen.
    const { history } = screen.last!
    expect(history).toBeGreaterThan(30)
    const page = await (await call('GET', `/devices/local/sessions/${id}/history?start=${history - 5}&count=50`)).json() as { history: number; lines: Run[][] }
    expect(page.history).toBe(history)
    expect(page.lines).toHaveLength(5)
    const lastInHistory = Number(/^line (\d+)/.exec(plainText(page.lines.at(-1)!))![1])
    expect(screen.text()).toStartWith(`line ${lastInHistory + 1} `)
    const past = await (await call('GET', `/devices/local/sessions/${id}/history?start=${history + 5}&count=50`)).json() as { lines: Run[][] }
    expect(past.lines).toEqual([])
  }, 20_000)

  test('only changed lines are sent, and floods are thinned out', async () => {
    tailnet = null
    await startServer()
    const id = newSession('cat')
    const screen = await watchScreen(id)
    await until('the first frame', () => screen.last?.rows === 22)
    const input = `/devices/local/sessions/${id}/input`
    await call('POST', input, { text: 'hello' })
    await until('the text', () => screen.text().startsWith('hello'))
    expect(screen.last).toMatchObject({ full: false, lines: [{ y: 0 }] })

    const flood = newSession('sh -c "i=0; while [ \\$i -lt 60000 ]; do echo flood \\$i; i=\\$((i+1)); done; echo done; exec cat"')
    const flooded = await watchScreen(flood)
    await until('the end of the flood', () => flooded.text().includes('done'), 20_000)
    expect(flooded.stream.events.length).toBeLessThan(250)
  }, 30_000)

  test('leaving gives the window its size back and leaves no process behind', async () => {
    tailnet = null
    await startServer()
    const id = newSession('cat')
    const pane = `%${id.split('-')[0]}`
    const screen = await watchScreen(id)
    await until('80 columns', () => tmux('display-message', '-p', '-t', pane, '#{window_width}').out === '80' && screen.last)
    expect(tmux('list-clients').out.split('\n')).toHaveLength(1)
    expect(childPids().length).toBeGreaterThan(0)
    screen.stream.close()
    await until('no tmux client', () => tmux('list-clients').out === '')
    await until('no viewer process', () => childPids().filter(isAlive).length <= 1)
    // The program was not disturbed.
    expect(tmux('display-message', '-p', '-t', pane, '#{pane_dead}').out).toBe('0')
  }, 20_000)

  test('resizeWindows: false leaves the size alone', async () => {
    tailnet = null
    await startServer({ resizeWindows: false })
    const id = newSession('cat')
    const screen = await watchScreen(id)
    await until('a frame', () => screen.last)
    await Bun.sleep(300)
    expect(screen.last).toMatchObject({ cols: 120, rows: 40 })
  })

  test('bad requests', async () => {
    tailnet = null
    await startServer({}, { maxViewers: 1 })
    const id = newSession('cat')
    const session = `/devices/local/sessions/${id}`
    const expectStatus = async (code: number, ...args: Parameters<typeof call>) =>
      expect((await call(...args)).status).toBe(code)

    await expectStatus(404, 'POST', '/devices/nowhere/sessions', { kind: 'shell' })
    await expectStatus(404, 'POST', '/devices/-oProxyCommand=id/sessions', { kind: 'shell' })
    await expectStatus(400, 'POST', '/devices/local/sessions', { kind: 'claude; id' })
    await expectStatus(400, 'POST', `${session}/input`, { key: 'C-b' })
    await expectStatus(400, 'POST', `${session}/input`, { key: 'constructor' })
    await expectStatus(400, 'POST', `${session}/input`, { text: '\n\x1b' })
    await expectStatus(400, 'POST', `${session}/input`, { text: 'x'.repeat(4001) })
    await expectStatus(400, 'POST', `${session}/input`, '{broken')
    await expectStatus(413, 'POST', `${session}/input`, { text: 'x'.repeat(20_000) })
    await expectStatus(404, 'POST', '/devices/local/sessions/99-1/input', { key: 'enter' })
    await expectStatus(404, 'DELETE', '/devices/local/sessions/%250-1%3Bid')
    await expectStatus(400, 'GET', `${session}/history?start=-1&count=5`)
    await expectStatus(400, 'GET', `${session}/history?start=0;id&count=5`)
    // The pane exists, but in another tmux server: tmux was restarted since.
    await expectStatus(404, 'DELETE', `/devices/local/sessions/${id.split('-')[0]}-1`)
    expect(tmux('list-panes', '-a').out.split('\n')).toHaveLength(1)

    const first = await watchScreen(id)
    await until('a frame', () => first.last)
    await expectStatus(429, 'GET', `${session}/screen`)
    first.stream.close()
    await until('a free place', () => childPids().filter(isAlive).length <= 1)
    const second = await watchScreen(id)
    expect(second.stream.status).toBe(200)
  }, 20_000)

  test('text ending in ";" and long text arrive whole', async () => {
    tailnet = null
    await startServer()
    const id = newSession('stty -echo -icanon; cat')
    const screen = await watchScreen(id)
    await until('a frame', () => screen.last)
    await Bun.sleep(200)
    const text = `${'abcdefghi '.repeat(130)}end;`
    await call('POST', `/devices/local/sessions/${id}/input`, { text })
    await until('all of it', () => screen.text().replaceAll('\n', '').replaceAll(' ', '').includes(`${'abcdefghi'.repeat(130)}end;`))
  }, 20_000)

  test('input reaches a pane left in copy mode', async () => {
    tailnet = null
    await startServer()
    const id = newSession('cat')
    const pane = `%${id.split('-')[0]}`
    tmux('copy-mode', '-t', pane)
    await call('POST', `/devices/local/sessions/${id}/input`, { text: 'awake', submit: true })
    await until('the text', () => tmux('capture-pane', '-p', '-t', pane).out.includes('awake'))
  })

  test('a failing Claude leaves its reason on screen', async () => {
    tailnet = null
    const broken = path.join(folder, 'broken-claude')
    writeFileSync(broken, '#!/bin/sh\necho "please log in"\nexit 1\n')
    chmodSync(broken, 0o755)
    await startServer()
    ;(hub as unknown as { options: { claudeBinary: string } }).options.claudeBinary = broken
    const { device } = await watchHub()
    const { id } = await (await call('POST', '/devices/local/sessions', { kind: 'claude' })).json() as { id: string }
    await until('ended status', () => device('local')?.sessions.find((s) => s.id === id)?.status === 'ended')
    const screen = await watchScreen(id)
    await until('the reason', () => screen.text().includes('please log in'))
    expect((await call('DELETE', `/devices/local/sessions/${id}`)).status).toBe(200)
  }, 20_000)

  test('other computers: online, offline, refused, not trusted, coming back', async () => {
    const at = (name: string, online = true) => ({ name, host: `${name}.example.ts.net`, online })
    tailnet = { self: 'studio-mac', devices: [at('attic', false), at('flaky'), at('homelab'), at('refused'), at('unknown')] }
    await startServer({ devices: [{ name: 'homelab', user: 'dev', tmuxSocket: SOCKET }, { name: 'flaky', tmuxSocket: SOCKET }] })
    newSession('cat', '-s', 'remote')
    const { stream, device } = await watchHub()
    await until('homelab', () => device('homelab')?.state === 'online')
    expect(stream.events.at(-1)!.devices[0]).toMatchObject({ id: 'local', isLocal: true })
    expect(device('homelab')!.sessions[0]).toMatchObject({ kind: 'other', status: 'running' })
    await until('refused', () => device('refused')?.message === 'ssh is not turned on there')
    await until('unknown', () => device('unknown')?.message === 'not trusted yet. Run once: ssh unknown.example.ts.net')
    expect(device('attic')).toMatchObject({ state: 'offline', sessions: [] })
    // Two failed attempts, then it answers.
    await until('flaky', () => device('flaky')?.state === 'online')

    const log = readFileSync(sshLog, 'utf8')
    expect(log).not.toContain('attic')
    expect(log).toMatch(/-T .*BatchMode=yes.* -l dev -- homelab\.example\.ts\.net exec \/bin\/sh/)
    expect((await call('POST', '/devices/attic/sessions', { kind: 'shell' })).status).toBe(502)

    // The whole path also works over ssh.
    const { id } = device('homelab')!.sessions[0]!
    const screen = await watchScreen(id, 'cols=64&rows=16', 'homelab')
    await call('POST', `/devices/homelab/sessions/${id}/input`, { text: 'over ssh' })
    await until('the text', () => screen.last?.cols === 64 && screen.text().includes('over ssh'))
  }, 20_000)

  test('a lost connection ends the stream, and the next one resumes', async () => {
    tailnet = { self: 'studio-mac', devices: [{ name: 'homelab', host: 'homelab.example.ts.net', online: true }] }
    await startServer({ devices: [{ name: 'homelab', tmuxSocket: SOCKET }] })
    const id = newSession('cat')
    const { device } = await watchHub()
    await until('homelab', () => device('homelab')?.state === 'online')
    const before = new Set(childPids())
    const screen = await watchScreen(id, undefined, 'homelab')
    await until('a frame', () => screen.last)
    const viewers = childPids().filter((pid) => !before.has(pid))
    expect(viewers.length).toBeGreaterThan(0)
    for (const pid of viewers) process.kill(pid, 'SIGKILL')
    await until('the end event', () => screen.stream.isClosed)
    expect(screen.stream.events.at(-1)).toMatchObject({ kind: 'end', gone: false })

    for (const pid of before) process.kill(pid, 'SIGKILL')
    await until('homelab again', () => device('homelab')?.state === 'online' && childPids().length > 0)
    const again = await watchScreen(id, undefined, 'homelab')
    await until('a frame', () => again.last)
  }, 20_000)

  test('nothing runs when nobody is looking', async () => {
    tailnet = null
    await startServer()
    await Bun.sleep(300)
    expect(childPids()).toEqual([])
  })
})
