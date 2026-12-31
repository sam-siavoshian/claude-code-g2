import * as os from 'node:os'
import type { TerminalConfig } from './config.ts'
import type { Tailnet } from './tailscale.ts'
import { isHostName, slug } from './shell.ts'

export interface Device {
  id: string
  name: string
  // null: the computer the backend runs on.
  ssh: { host: string; user?: string; port?: number } | null
  tmuxSocket?: string
  // What Tailscale says; true for devices it does not know.
  online: boolean
}

export const LOCAL_DEVICE_ID = 'local'

// The computers to show: this one first, then the tailnet's, then the ones
// only the config knows. Config entries win over what Tailscale found.
export function listDevices(
  config: TerminalConfig,
  tailnet: Tailnet | null,
  localName = os.hostname(),
): Device[] {
  const selfName = tailnet?.self ?? localName.split('.')[0] ?? localName
  const devices = new Map<string, Device>()
  devices.set(LOCAL_DEVICE_ID, { id: LOCAL_DEVICE_ID, name: selfName, ssh: null, online: true })

  for (const found of tailnet?.devices ?? []) {
    const id = slug(found.name)
    if (!id || devices.has(id)) continue
    devices.set(id, { id, name: found.name, ssh: { host: found.host }, online: found.online })
  }

  for (const entry of config.devices) {
    const isLocal = slug(entry.name) === slug(selfName) || slug(entry.name) === LOCAL_DEVICE_ID
    const id = isLocal ? LOCAL_DEVICE_ID : slug(entry.name)
    const known = devices.get(id)
    if (isLocal) {
      devices.set(id, { ...known!, tmuxSocket: entry.tmuxSocket })
      continue
    }
    const host = entry.host ?? known?.ssh?.host ?? entry.name
    if (!isHostName(host)) continue
    devices.set(id, {
      id,
      name: entry.name,
      ssh: { host, user: entry.user, port: entry.port },
      tmuxSocket: entry.tmuxSocket,
      // An address of its own may work while Tailscale is down there.
      online: entry.host ? true : (known?.online ?? true),
    })
  }

  // This computer is always there.
  for (const name of config.hidden) {
    const id = slug(name)
    if (id !== LOCAL_DEVICE_ID) devices.delete(id)
  }
  return [...devices.values()]
}
