import { useState, useSyncExternalStore } from 'react'
import { Button } from 'even-toolkit/web'
import { useAppState } from '../store'
import { terminal } from '../terminal'
import { describeDevice } from '../terminal/controller'
import type { Device, SessionStatus, TerminalSession } from '../terminal/types'

const DOT: Record<SessionStatus, string> = {
  waiting: 'bg-accent-warning',
  working: 'bg-positive',
  running: 'bg-positive',
  idle: 'bg-text-dim/30',
  ended: 'bg-negative',
}

const LABEL: Record<SessionStatus, string> = {
  waiting: 'waiting for you',
  working: 'working…',
  running: 'running',
  idle: 'idle',
  ended: 'ended',
}

// The user's computers and what runs on them: open on the glasses, start, end.
export function Computers() {
  useSyncExternalStore(terminal.subscribe, terminal.getVersion)
  const { connection } = useAppState()
  const [ending, setEnding] = useState<{ device: Device; session: TerminalSession } | null>(null)
  if (connection !== 'ok') return null
  const { hub, hubProblem, notice } = terminal

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-normal-subtitle">Computers</span>
        {hub?.tailscale === 'unavailable' && (
          <span className="text-normal-detail text-text-dim">Tailscale is not running</span>
        )}
      </div>
      {(hubProblem || notice) && (
        <div className="rounded bg-surface px-3 py-2 text-normal-detail break-words">{hubProblem ?? notice}</div>
      )}

      {hub?.devices.map((device) => (
        <div key={device.id} className="rounded bg-surface px-3 py-2 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-normal-body truncate">{device.name}</span>
            <span className="text-normal-detail text-text-dim shrink-0">
              {device.state === 'online' && device.sessions.length > 0 ? '' : describeDevice(device)}
            </span>
          </div>
          {device.message && <div className="text-normal-detail text-text-dim break-words">{device.message}</div>}

          {device.sessions.map((session) => (
            <div key={session.id} className="flex items-center gap-2">
              {session.kind === 'claude'
                ? <img src="/claudecode-color.png" alt="Claude" className="w-4 h-4 shrink-0" />
                : <span className="w-4 text-center text-normal-detail text-text-dim shrink-0">›_</span>}
              <button
                type="button"
                className="min-w-0 flex-1 text-left cursor-pointer"
                onClick={() => terminal.openSession({ device: device.id, session: session.id }, session.name)}
              >
                <div className="truncate text-normal-body">{session.name}</div>
                <div className="text-normal-detail text-text-dim flex items-center gap-1.5">
                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${DOT[session.status]}`} />
                  <span className="truncate">{LABEL[session.status]} · {session.detail}</span>
                </div>
              </button>
              <Button variant="ghost" size="sm" aria-label={`End ${session.name}`} onClick={() => setEnding({ device, session })}>
                ×
              </Button>
            </div>
          ))}

          {device.state === 'online' && (
            <div className="flex gap-2">
              <Button size="sm" onClick={() => void terminal.startSession(device.id, 'claude')}>New Claude session</Button>
              <Button size="sm" variant="ghost" onClick={() => void terminal.startSession(device.id, 'shell')}>New shell</Button>
            </div>
          )}
        </div>
      ))}

      {ending && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-6">
          <div className="rounded-lg bg-surface p-4 space-y-3 max-w-sm w-full shadow-lg">
            <div className="text-normal-title">End session?</div>
            <div className="text-normal-body text-text-dim break-words">
              "{ending.session.name}" on {ending.device.name} is stopped and its window closed.
            </div>
            <div className="flex gap-2 justify-end">
              <Button variant="ghost" onClick={() => setEnding(null)}>Keep it</Button>
              <Button
                onClick={() => {
                  void terminal.endSession({ device: ending.device.id, session: ending.session.id })
                  setEnding(null)
                }}
              >
                End session
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
