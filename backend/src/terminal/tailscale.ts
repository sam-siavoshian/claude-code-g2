import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { isHostName } from './shell.ts'

// Finds the tailnet's computers with `tailscale status --json`. Only fields
// needed to reach a computer are read; nothing is logged.

export interface TailnetDevice {
  name: string
  host: string
  online: boolean
}

export interface Tailnet {
  self: string | null
  devices: TailnetDevice[]
}

// tmux and an ssh server run here. Phones, tablets, TVs and Windows are left out.
const TERMINAL_SYSTEMS = new Set(['macos', 'linux', 'freebsd', 'openbsd'])

const BINARIES = [
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
  '/usr/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
]

const TIMEOUT_MS = 5_000
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024

interface StatusNode {
  HostName?: unknown
  DNSName?: unknown
  OS?: unknown
  UserID?: unknown
  Online?: unknown
  TailscaleIPs?: unknown
}

function dnsName(node: StatusNode): string {
  return typeof node.DNSName === 'string' ? node.DNSName.replace(/\.$/, '') : ''
}

function displayName(node: StatusNode): string {
  const label = dnsName(node).split('.')[0]
  if (label) return label
  return typeof node.HostName === 'string' ? node.HostName : ''
}

export function parseTailscaleStatus(json: string): Tailnet {
  const status = JSON.parse(json) as {
    BackendState?: unknown
    Self?: StatusNode
    Peer?: Record<string, StatusNode> | null
    CurrentTailnet?: { MagicDNSEnabled?: unknown } | null
  }
  if (status.BackendState !== 'Running' || !status.Self) return { self: null, devices: [] }

  const useNames = status.CurrentTailnet?.MagicDNSEnabled !== false
  const devices: TailnetDevice[] = []
  for (const peer of Object.values(status.Peer ?? {})) {
    // Other people's computers on a shared tailnet are never contacted unless
    // the config names them. The same rule leaves out VPN exit nodes.
    if (peer.UserID !== status.Self.UserID) continue
    if (typeof peer.OS !== 'string' || !TERMINAL_SYSTEMS.has(peer.OS.toLowerCase())) continue
    const addresses = Array.isArray(peer.TailscaleIPs) ? peer.TailscaleIPs : []
    const host = useNames && dnsName(peer) ? dnsName(peer) : addresses[0]
    const name = displayName(peer)
    if (!name || !isHostName(host)) continue
    devices.push({ name, host, online: peer.Online === true })
  }
  devices.sort((a, b) => a.name.localeCompare(b.name))
  return { self: displayName(status.Self) || null, devices }
}

function findBinary(): string {
  const onPath = Bun.which('tailscale')
  if (onPath) return onPath
  for (const path of BINARIES) {
    try {
      accessSync(path, constants.X_OK)
      return path
    } catch {
      /* try the next one */
    }
  }
  return ''
}

// null: Tailscale is not installed or did not answer. The hub then shows this
// computer and the ones from the config.
export async function readTailnet(binary = findBinary()): Promise<Tailnet | null> {
  if (!binary) return null
  const output = await new Promise<string | null>((resolve) => {
    // The macOS app's binary only acts as a command line tool with this set.
    const child = spawn(binary, ['status', '--json'], {
      env: { ...process.env, TAILSCALE_BE_CLI: '1' },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const chunks: Buffer[] = []
    let size = 0
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS)
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_OUTPUT_BYTES) child.kill('SIGKILL')
      else chunks.push(chunk)
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve(code === 0 ? Buffer.concat(chunks).toString('utf8') : null)
    })
  })
  if (output === null) return null
  try {
    return parseTailscaleStatus(output)
  } catch {
    return null
  }
}
