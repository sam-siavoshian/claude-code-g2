import { randomBytes } from 'node:crypto'
import type { TerminalConfig } from './config.ts'
import { listDevices, type Device } from './devices.ts'
import { HostShell } from './host.ts'
import { parseCapture, type Run } from './screen.ts'
import { readTailnet, type Tailnet } from './tailscale.ts'
import {
  describeSession, endScript, GONE, historyScript, keyScript, listScript, paneRefId, parseListing,
  parseScreens, parseStarted, screensScript, startScript, textScript,
  type KeyName, type PaneRef, type TerminalSession,
} from './tmux.ts'

// Knows the user's computers and what runs on them. Computers are only
// contacted while a phone is looking (see watch()).

export type DeviceState = 'connecting' | 'online' | 'offline' | 'unreachable'

export interface DeviceView {
  id: string
  name: string
  isLocal: boolean
  state: DeviceState
  // Why it is unreachable, in words for the user.
  message: string
  sessions: TerminalSession[]
}

export interface HubView {
  devices: DeviceView[]
  tailscale: 'on' | 'off' | 'unavailable'
}

export class NotFoundError extends Error {}

export interface HubOptions {
  config: TerminalConfig
  claudeBinary: string
  // Where new local sessions start. Remote ones start in the home folder.
  localFolder(): string | null
  readTailnet?: () => Promise<Tailnet | null>
  localName?: string
  pollMs?: number
  retryMs?: { first: number; max: number }
  // Test hook: the tmux socket of this computer when the config has none.
  localSocket?: string
}

const POLL_MS = 2_500
const TAILNET_POLL_MS = 15_000
const LINGER_MS = 10_000
const UNWATCHED_IDLE_MS = 30_000
const RETRY_MS = { first: 2_000, max: 60_000 }
const START_TIMEOUT_MS = 30_000
const MAX_SCREENS_READ = 24
const MAX_SESSIONS = 100

class DeviceLink {
  state: DeviceState = 'connecting'
  message = ''
  sessions: TerminalSession[] = []
  private shell: HostShell | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private polling = false
  private watching = false
  private retryDelay: number

  constructor(
    public device: Device,
    private readonly retry: { first: number; max: number },
    private readonly pollMs: number,
    private readonly changed: () => void,
  ) {
    this.retryDelay = retry.first
    if (!device.online) this.state = 'offline'
  }

  update(device: Device): void {
    const moved = JSON.stringify(device.ssh) !== JSON.stringify(this.device.ssh)
    const cameOnline = device.online && !this.device.online
    this.device = device
    if (!device.online) {
      this.disconnect()
      this.set('offline', '', [])
    } else if (moved || cameOnline) {
      this.disconnect()
      this.retryDelay = this.retry.first
      this.set('connecting', '', this.sessions)
      if (this.watching) void this.poll()
    }
  }

  watch(on: boolean): void {
    if (this.watching === on) return
    this.watching = on
    if (on) void this.poll()
    else this.disconnect()
  }

  disconnect(): void {
    if (this.timer) clearTimeout(this.timer)
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.timer = null
    this.idleTimer = null
    this.shell?.close()
    this.shell = null
  }

  // Used by requests as well as by polling, so it also works between polls.
  open(): HostShell {
    if (!this.device.online) throw new Error(`${this.device.name} is offline`)
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = this.watching ? null : setTimeout(() => this.watching || this.disconnect(), UNWATCHED_IDLE_MS)
    if (this.shell) return this.shell
    const shell = new HostShell(this.device)
    shell.onClose = () => {
      if (this.shell === shell) this.shell = null
    }
    this.shell = shell
    return shell
  }

  async poll(): Promise<void> {
    if (this.polling || !this.device.online) return
    this.polling = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    let wait = this.pollMs
    try {
      const sessions = await this.readSessions()
      this.retryDelay = this.retry.first
      if (this.watching && this.device.online) this.set('online', '', sessions)
    } catch (error) {
      if (this.watching && this.device.online) this.set('unreachable', (error as Error).message, [])
      wait = this.retryDelay
      this.retryDelay = Math.min(this.retryDelay * 2, this.retry.max)
    } finally {
      this.polling = false
      if (this.watching && this.device.online) {
        this.timer = setTimeout(() => void this.poll(), wait)
      }
    }
  }

  private async readSessions(): Promise<TerminalSession[]> {
    const shell = this.open()
    const socket = this.device.tmuxSocket
    const { rows } = parseListing(await shell.run(listScript(socket)))
    const claudes = rows.filter((row) => row.isClaude && !row.dead).slice(0, MAX_SCREENS_READ)
    let screens = new Map<number, string[]>()
    if (claudes.length > 0) {
      const word = `ccg2-${randomBytes(9).toString('hex')}`
      const { lines } = await shell.run(screensScript(claudes, word, socket))
      screens = parseScreens(lines, word)
    }
    return rows
      .slice(0, MAX_SESSIONS)
      .map((row) => describeSession(row, screens.get(row.pane)))
      // A fixed order: rows must not move under the user's finger.
      .sort((a, b) => Number(b.kind === 'claude') - Number(a.kind === 'claude') || parseInt(a.id) - parseInt(b.id))
  }

  private set(state: DeviceState, message: string, sessions: TerminalSession[]): void {
    const before = JSON.stringify([this.state, this.message, this.sessions])
    this.state = state
    this.message = message
    this.sessions = sessions
    if (JSON.stringify([state, message, sessions]) !== before) this.changed()
  }

  view(): DeviceView {
    const { id, name, ssh } = this.device
    return { id, name, isLocal: ssh === null, state: this.state, message: this.message, sessions: this.sessions }
  }
}

export class TerminalHub {
  readonly config: TerminalConfig
  private links = new Map<string, DeviceLink>()
  private watchers = new Set<(view: HubView) => void>()
  private tailnet: Tailnet | null = null
  private tailnetTimer: ReturnType<typeof setTimeout> | null = null
  private lingerTimer: ReturnType<typeof setTimeout> | null = null
  private refreshing: Promise<void> | null = null
  private active = false
  private closed = false

  constructor(private readonly options: HubOptions) {
    this.config = options.config
    this.applyDevices()
  }

  view(): HubView {
    const { tailscale } = this.config
    return {
      devices: [...this.links.values()].map((link) => link.view()),
      tailscale: !tailscale ? 'off' : this.tailnet ? 'on' : 'unavailable',
    }
  }

  // Calls back now and on every change, until the returned function is called.
  watch(callback: (view: HubView) => void): () => void {
    this.watchers.add(callback)
    if (this.lingerTimer) clearTimeout(this.lingerTimer)
    this.lingerTimer = null
    callback(this.view())
    this.activate()
    return () => {
      if (!this.watchers.delete(callback) || this.watchers.size > 0 || this.closed) return
      // A phone that reloads or loses its network is back within seconds.
      this.lingerTimer = setTimeout(() => this.deactivate(), LINGER_MS)
    }
  }

  close(): void {
    this.closed = true
    if (this.lingerTimer) clearTimeout(this.lingerTimer)
    this.deactivate()
    this.watchers.clear()
  }

  // ---- requests -------------------------------------------------------------------

  // Throws for anything that is not one of the user's computers.
  device(id: string): Device {
    return this.link(id).device
  }

  // Throws for sessions the last listing did not have. If nobody has looked
  // yet, or it was just started, it looks first.
  async session(deviceId: string, ref: PaneRef): Promise<Device> {
    const link = this.link(deviceId)
    const isListed = () => link.sessions.some((session) => session.id === paneRefId(ref))
    if (!isListed()) {
      const { rows } = parseListing(await link.open().run(listScript(link.device.tmuxSocket)))
      if (!rows.some((row) => row.pane === ref.pane && row.server === ref.server)) throw new NotFoundError('session not found')
    }
    return link.device
  }

  async start(deviceId: string, kind: 'claude' | 'shell'): Promise<PaneRef> {
    const link = this.link(deviceId)
    const isLocal = link.device.ssh === null
    const script = startScript({
      kind,
      folder: isLocal ? this.options.localFolder() : null,
      claudeBinary: isLocal ? this.options.claudeBinary : 'claude',
      permissionMode: this.config.claudePermissionMode,
      socket: link.device.tmuxSocket,
    })
    const ref = parseStarted(await link.open().run(script, START_TIMEOUT_MS))
    void link.poll()
    return ref
  }

  async end(deviceId: string, ref: PaneRef): Promise<void> {
    const device = await this.session(deviceId, ref)
    await this.runOnPane(deviceId, endScript(ref, device.tmuxSocket))
    void this.link(deviceId).poll()
  }

  async sendText(deviceId: string, ref: PaneRef, text: string, submit: boolean): Promise<void> {
    const device = await this.session(deviceId, ref)
    await this.runOnPane(deviceId, textScript(ref, text, submit, device.tmuxSocket))
  }

  async sendKey(deviceId: string, ref: PaneRef, key: KeyName): Promise<void> {
    const device = await this.session(deviceId, ref)
    await this.runOnPane(deviceId, keyScript(ref, key, device.tmuxSocket))
  }

  async history(
    deviceId: string, ref: PaneRef, start: number, count: number,
  ): Promise<{ start: number; history: number; lines: Run[][] }> {
    const device = await this.session(deviceId, ref)
    const lines = await this.runOnPane(deviceId, historyScript(ref, start, count, device.tmuxSocket))
    return { start, history: Number(lines[0]) || 0, lines: parseCapture(lines.slice(1)) }
  }

  private async runOnPane(deviceId: string, script: string): Promise<string[]> {
    const { status, lines } = await this.link(deviceId).open().run(script)
    if (lines.includes(GONE)) throw new NotFoundError('session not found')
    if (status !== 0) throw new Error(lines.at(-1)?.slice(0, 200) || 'tmux failed')
    return lines
  }

  private link(id: string): DeviceLink {
    const link = this.links.get(id)
    if (!link) throw new NotFoundError('device not found')
    return link
  }

  // ---- devices --------------------------------------------------------------------

  private activate(): void {
    if (this.active || this.closed) return
    this.active = true
    for (const link of this.links.values()) link.watch(true)
    void this.refreshTailnet()
  }

  private deactivate(): void {
    this.active = false
    if (this.tailnetTimer) clearTimeout(this.tailnetTimer)
    this.tailnetTimer = null
    for (const link of this.links.values()) {
      link.watch(false)
      link.disconnect()
    }
  }

  private refreshTailnet(): Promise<void> {
    if (!this.config.tailscale) return Promise.resolve()
    this.refreshing ??= (async () => {
      this.tailnet = await (this.options.readTailnet ?? readTailnet)()
      this.refreshing = null
      if (this.closed) return
      this.applyDevices()
      this.publish()
      if (this.active && !this.tailnetTimer) {
        this.tailnetTimer = setTimeout(() => {
          this.tailnetTimer = null
          void this.refreshTailnet()
        }, TAILNET_POLL_MS)
      }
    })()
    return this.refreshing
  }

  private applyDevices(): void {
    const { localName, localSocket, retryMs = RETRY_MS, pollMs = POLL_MS } = this.options
    const devices = listDevices(this.config, this.tailnet, localName)
    const links = new Map<string, DeviceLink>()
    for (const device of devices) {
      if (device.ssh === null) device.tmuxSocket ??= localSocket
      const link = this.links.get(device.id)
      if (link) link.update(device)
      links.set(device.id, link ?? new DeviceLink(device, retryMs, pollMs, () => this.publish()))
    }
    for (const [id, link] of this.links) if (!links.has(id)) link.watch(false)
    this.links = links
    if (this.active) for (const link of links.values()) link.watch(true)
  }

  private publish(): void {
    const view = this.view()
    for (const watcher of [...this.watchers]) watcher(view)
  }
}
