import { isHostName, isPort, isSocketName, isUserName, slug } from './shell.ts'

// The optional "terminal" section of ~/.cc-g2/config.json.

export type ClaudePermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'

const PERMISSION_MODES: readonly ClaudePermissionMode[] = [
  'default',
  'acceptEdits',
  'plan',
  'bypassPermissions',
]

export interface DeviceEntry {
  // Matched against the names Tailscale knows. A name it does not know adds a
  // device that is reached at `host`.
  name: string
  host?: string
  user?: string
  port?: number
  // `tmux -L <name>` for people who keep their sessions on another socket.
  tmuxSocket?: string
}

export interface TerminalConfig {
  tailscale: boolean
  devices: DeviceEntry[]
  hidden: string[]
  // Separate from the voice sessions' permissionMode on purpose: a terminal
  // can show Claude's permission prompts, so it does not need to skip them.
  claudePermissionMode: ClaudePermissionMode
  resizeWindows: boolean
}

export const DEFAULT_TERMINAL_CONFIG: TerminalConfig = {
  tailscale: true,
  devices: [],
  hidden: [],
  claudePermissionMode: 'default',
  resizeWindows: true,
}

function parseDevice(raw: unknown, warn: (message: string) => void): DeviceEntry | null {
  const entry = raw as Record<string, unknown> | null
  const name = typeof entry?.name === 'string' ? entry.name.trim() : ''
  if (!entry || !slug(name)) {
    warn('a device without a usable "name" was skipped')
    return null
  }
  const device: DeviceEntry = { name }
  const fields = [
    ['host', isHostName],
    ['user', isUserName],
    ['port', isPort],
    ['tmuxSocket', isSocketName],
  ] as const
  for (const [key, isValid] of fields) {
    const value = entry[key]
    if (value === undefined) continue
    if (!isValid(value)) {
      warn(`device "${name}" was skipped: "${key}" is not valid`)
      return null
    }
    Object.assign(device, { [key]: value })
  }
  return device
}

export function parseTerminalConfig(
  raw: unknown,
  warn: (message: string) => void = (message) => console.warn(`[terminal] config: ${message}`),
): TerminalConfig {
  if (raw === undefined || raw === null) return { ...DEFAULT_TERMINAL_CONFIG }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    warn('"terminal" must be an object; using the defaults')
    return { ...DEFAULT_TERMINAL_CONFIG }
  }
  const section = raw as Record<string, unknown>
  const devices = Array.isArray(section.devices) ? section.devices : []
  const hidden = Array.isArray(section.hidden) ? section.hidden : []

  let claudePermissionMode = DEFAULT_TERMINAL_CONFIG.claudePermissionMode
  if (section.claudePermissionMode !== undefined) {
    const mode = PERMISSION_MODES.find((known) => known === section.claudePermissionMode)
    if (mode) claudePermissionMode = mode
    else warn('"claudePermissionMode" is not valid; using "default"')
  }

  return {
    tailscale: section.tailscale !== false,
    devices: devices.flatMap((entry) => parseDevice(entry, warn) ?? []),
    hidden: hidden.filter((name): name is string => typeof name === 'string'),
    claudePermissionMode,
    resizeWindows: section.resizeWindows !== false,
  }
}
