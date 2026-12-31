// Keep in lock-step with backend/src/terminal/{hub,tmux,screen,viewer,routes}.ts.

export type SessionStatus = 'waiting' | 'working' | 'idle' | 'running' | 'ended'

export interface TerminalSession {
  id: string
  kind: 'claude' | 'other'
  name: string
  detail: string
  status: SessionStatus
  lastActivity: number
}

export interface Device {
  id: string
  name: string
  isLocal: boolean
  state: 'connecting' | 'online' | 'offline' | 'unreachable'
  message: string
  sessions: TerminalSession[]
}

export interface HubView {
  devices: Device[]
  tailscale: 'on' | 'off' | 'unavailable'
}

// [column, text, foreground, background, style flags]
export type Run = [col: number, text: string, fg: number, bg: number, flags: number]

export const DEFAULT_COLOR = -1

export const STYLE = {
  bold: 1,
  dim: 2,
  italic: 4,
  underline: 8,
  inverse: 16,
  strike: 32,
  // The run is one character that takes two cells.
  wide: 64,
} as const

export interface Frame {
  cols: number
  rows: number
  cursor: { x: number; y: number; visible: boolean }
  alternate: boolean
  history: number
  title: string
  asking: boolean
  status: SessionStatus
  lines: Run[][]
}

export type ScreenEvent =
  | ({ kind: 'screen'; full: boolean; lines: { y: number; runs: Run[] }[] } & Omit<Frame, 'lines'>)
  | { kind: 'end'; reason: string; gone: boolean }

export type KeyName =
  | 'enter' | 'escape' | 'tab' | 'shift-tab' | 'up' | 'down' | 'page-up' | 'page-down' | 'ctrl-c'
