import { useCallback, useEffect, useRef, useState } from 'react'
import { OsEventTypeList, waitForEvenAppBridge, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { mapGlassEvent } from 'even-toolkit/action-map'
import { notifyTextUpdate } from 'even-toolkit/gestures'
import { activateKeepAlive, deactivateKeepAlive } from 'even-toolkit/keep-alive'
import { bindKeyboard } from 'even-toolkit/keyboard'
import type { GlassAction, GlassNavState } from 'even-toolkit/types'
import { GlassesDisplay, type GlassPage } from './display/driver'
import { setClaudeLogo } from './display/icons'
import { loadClaudeLogo } from './logo'
import { gestureOf, isVoicePage, renderPage } from './render'
import { onGlassAction } from './selectors'
import type { AppSnapshot, AppActions } from './shared'
import { terminal } from '../terminal'
import { isRecordingMode, store, useAppState } from '../store'
import {
  bootstrap,
  createSession,
  deleteSession as apiDeleteSession,
  getSession,
  sendTurn,
  SseClient,
  transcribeAudio,
} from '../api'
import type { AppMode, SseEvent, TranscriptFlow } from '../types'
import { startCapture, stopCapture } from '../audio'

function fallbackModeAfterRecording(): AppMode {
  return 'main'
}

// A question from a voice session waits until the terminal is done speaking.
function modeAfterTerminal(): AppMode {
  return store.getState().pendingQuestion ? 'answering' : 'main'
}

// The page can only be set up once per session, and React may mount this
// component twice, so there is one display for the lifetime of the web page.
let glasses: Promise<EvenAppBridge> | null = null
let display: GlassesDisplay | null = null
let latestPage: GlassPage | null = null

// Never resolves in a plain browser, where only the phone page works.
function openGlasses(): Promise<EvenAppBridge> {
  glasses ??= waitForEvenAppBridge().then((bridge) => {
    display = new GlassesDisplay(bridge)
    display.onTextSent = notifyTextUpdate
    display.onMarkShown = terminal.markShown
    display.onImagesFail = () => {
      terminal.setPlainText(true)
      terminal.say('The pictures did not arrive. Showing plain text.')
    }
    if (latestPage) display.show(latestPage)
    return bridge
  })
  return glasses
}

export function AppGlasses() {
  const state = useAppState()
  const [, setTick] = useState(0)
  useEffect(() => {
    const needsTick =
      isRecordingMode(state.mode) ||
      state.mode === 'transcribing' ||
      state.mode === 'confirming-transcript' ||
      state.confirmAction !== null
    if (!needsTick) return
    const iv = setInterval(() => setTick((t) => (t + 1) & 0xff), 250)
    return () => clearInterval(iv)
  }, [state.mode, state.confirmAction])

  // Error toast auto-clear after 4 seconds.
  useEffect(() => {
    if (!state.error) return
    const t = setTimeout(() => store.setError(null), 4000)
    return () => clearTimeout(t)
  }, [state.error])

  // Global SSE stream.
  useEffect(() => {
    if (!state.backendUrl || !state.token) return
    const client = new SseClient('*', (ev: SseEvent) => {
      if (ev.kind === 'global') {
        const g = ev.event
        if (g.kind === 'session_created') {
          store.upsertSession({
            id: g.sessionId, title: g.title, projectName: g.projectName,
            createdAt: g.ts, lastActiveAt: g.ts,
          })
        } else if (g.kind === 'session_updated') {
          const existing = store.getState().sessions.find((s) => s.id === g.sessionId)
          if (existing) {
            store.upsertSession({
              ...existing, title: g.title, lastActiveAt: g.lastActiveAt,
              busy: g.busy ?? existing.busy,
            })
          }
        } else if (g.kind === 'session_deleted') {
          store.deleteSession(g.sessionId)
        }
      } else if (ev.kind === 'transcript') {
        const tevt = ev.event
        if (
          tevt.kind === 'question' ||
          (tevt.kind === 'tool_use' && tevt.name === 'AskUserQuestion')
        ) {
          const isTerminalSpeaking = store.getState().confirmTranscriptFlow === 'terminal'
          if (tevt.kind === 'tool_use') {
            const inp = tevt.input as Record<string, unknown> | undefined
            const questionText = typeof inp?.question === 'string' ? inp.question : String(inp?.question ?? 'Claude has a question')
            const rawOpts = inp?.options
            const options = Array.isArray(rawOpts) ? rawOpts.map(String) : []
            store.setPendingQuestion({ toolUseId: tevt.toolUseId, text: questionText, options })
            if (!isTerminalSpeaking) store.enterMode('answering')
          } else if (tevt.kind === 'question') {
            store.setPendingQuestion({ toolUseId: tevt.toolUseId, text: tevt.questionText, options: tevt.options })
            if (!isTerminalSpeaking) store.enterMode('answering')
          }
        }
        store.pushTranscriptEvent(ev.sessionId, tevt)
      }
    })
    return () => client.close()
  }, [state.backendUrl, state.token])

  useEffect(() => {
    if (!state.backendUrl || !state.token) return
    void bootstrap()
    terminal.connect()
    return () => terminal.disconnect()
  }, [state.backendUrl, state.token])

  const snapshot: AppSnapshot = {
    mode: state.mode,
    sessions: state.sessions,
    activeSessionId: state.activeSessionId,
    transcript: state.activeTranscript,
    activeBusy:
      state.activeTranscript.length > 0 &&
      state.activeTranscript[state.activeTranscript.length - 1]!.kind !== 'result',
    recordStartedAt: state.recordStartedAt,
    pendingTranscript: state.pendingTranscript,
    projects: state.projects,
    sessionScrollOffset: state.sessionScrollOffset,
    error: state.error,
    connection: state.connection,
    confirmAction: state.confirmAction,
    lastActivityAt: state.lastActivityAt,
    confirmTranscriptFlow: state.confirmTranscriptFlow,
    pendingQuestion: state.pendingQuestion,
    scrollingTranscript: state.scrollingTranscript,
    sidebarVisible: state.sidebarVisible,
  }
  const snapshotRef = useRef(snapshot)
  snapshotRef.current = snapshot
  const getSnapshot = useCallback(() => snapshotRef.current, [])

  async function beginRecording(mode: 'recording-new' | 'recording-turn' | 'recording-terminal') {
    store.setConfirmTranscriptFlow(mode === 'recording-terminal' ? 'terminal' : null)
    store.enterMode(mode)
    try {
      await startCapture()
    } catch (err) {
      console.error('[glass] startCapture failed:', err)
      store.setError('Mic open failed')
      if (mode === 'recording-terminal') terminal.say('! Mic open failed')
      store.setConfirmTranscriptFlow(null)
      store.enterMode(fallbackModeAfterRecording())
    }
  }

  async function finishRecordingToText(): Promise<string | null> {
    const pcm = await stopCapture()
    if (!pcm || pcm.length === 0) {
      store.setError("Didn't catch that")
      return null
    }
    store.enterMode('transcribing')
    const text = await transcribeAudio(pcm)
    if (!text || text.length < 2) {
      store.setError("Didn't catch that")
      return null
    }
    return text
  }

  // Execute confirmed transcript — either create new session or send follow-up.
  async function executeTranscriptFlow(flow: TranscriptFlow) {
    store.setConfirmTranscriptFlow(null)
    if (flow === 'terminal') {
      terminal.sendText(store.getState().pendingTranscript ?? '')
      store.setPendingTranscript(null)
      store.enterMode(modeAfterTerminal())
      return
    }
    if (flow === 'new') {
      const text = store.getState().pendingTranscript
      if (!text) { store.enterMode('main'); return }
      // Use default project — no picker. If no default and >1 project, fall back to picker.
      const { defaultProjectName, projects } = store.getState()
      const projectName = defaultProjectName ?? projects[0]
      if (!projectName) {
        // Edge case: no projects configured at all
        store.setError('No project configured')
        store.enterMode('main')
        return
      }
      if (!defaultProjectName && projects.length > 1) {
        // Multiple projects, no default — show picker as fallback
        store.enterMode('picking-project')
        return
      }
      try {
        const summary = await createSession(projectName, text)
        store.upsertSession(summary)
        store.openSession(summary.id, [{ kind: 'user', text, ts: Date.now() }])
        store.setPendingTranscript(null)
        store.setSidebarVisible(false)
      } catch (err) {
        console.error('[glass] createSession failed:', err)
        store.setError('Create session failed')
        store.enterMode('main')
      }
    } else {
      const sid = store.getState().activeSessionId
      const text = store.getState().pendingTranscript
      if (!sid || !text) { store.enterMode('main'); return }
      try {
        await sendTurn(sid, text)
        store.setPendingTranscript(null)
        store.enterMode('main')
      } catch (err) {
        console.error('[glass] follow-up turn failed:', err)
        store.setError('Turn failed')
        store.enterMode('main')
      }
    }
  }

  const actions = useRef<AppActions>({
    startNewRecording() {
      void beginRecording('recording-new')
    },
    startTurnRecording() {
      void beginRecording('recording-turn')
    },
    cancelRecording() {
      void stopCapture().catch(() => {})
      store.setPendingTranscript(null)
      store.setConfirmTranscriptFlow(null)
      store.enterMode(fallbackModeAfterRecording())
    },
    async stopTerminalRecordingAndTranscribe() {
      let problem = "Didn't catch that"
      try {
        const text = await finishRecordingToText()
        // Cancelled while Whisper was busy.
        if (store.getState().confirmTranscriptFlow !== 'terminal') return
        if (text != null) {
          store.setPendingTranscript(text)
          store.enterMode('confirming-transcript')
          return
        }
      } catch (err) {
        console.error('[glass] transcribe failed:', err)
        problem = 'Transcription failed'
      }
      store.setConfirmTranscriptFlow(null)
      store.enterMode(modeAfterTerminal())
      terminal.say(`! ${problem}`)
    },
    leaveVoiceSessions() {
      terminal.goHome()
    },
    async stopNewRecordingAndTranscribe() {
      try {
        const text = await finishRecordingToText()
        if (text == null) { store.enterMode('main'); return }
        store.setPendingTranscript(text)
        store.setConfirmTranscriptFlow('new')
        store.enterMode('confirming-transcript')
        // No auto-send timer. User must explicitly tap to confirm.
      } catch (err) {
        console.error('[glass] transcribe failed:', err)
        store.setError('Transcription failed')
        store.enterMode('main')
      }
    },
    async stopTurnRecordingAndSend() {
      const sid = store.getState().activeSessionId
      if (!sid) { store.enterMode('main'); return }
      try {
        const text = await finishRecordingToText()
        if (text == null) { store.enterMode('main'); return }
        store.setPendingTranscript(text)
        store.setConfirmTranscriptFlow('turn')
        store.enterMode('confirming-transcript')
      } catch (err) {
        console.error('[glass] follow-up turn failed:', err)
        store.setError('Turn failed')
        store.enterMode('main')
      }
    },
    async pickProject(projectName: string) {
      const prompt = store.getState().pendingTranscript
      if (!prompt) { store.enterMode('main'); return }
      try {
        const summary = await createSession(projectName, prompt)
        store.upsertSession(summary)
        store.openSession(summary.id, [{ kind: 'user', text: prompt, ts: Date.now() }])
        store.setPendingTranscript(null)
      } catch (err) {
        console.error('[glass] createSession failed:', err)
        store.setError('Create session failed')
        store.enterMode('main')
      }
    },
    async deleteSessionById(id: string) {
      store.deleteSession(id)
      try { await apiDeleteSession(id) } catch (err) {
        console.error('[glass] deleteSession failed:', err)
        store.setError('Delete failed')
      }
    },
    async openSessionById(id: string) {
      const cached = store.getCachedTranscript(id)
      if (cached) store.openSession(id, cached)
      try {
        const session = await getSession(id)
        store.openSession(id, session.transcript)
        store.setSidebarVisible(false)
      } catch (err) {
        console.error('[glass] getSession failed:', err)
        store.setError('Load session failed')
      }
    },
    closeSession() {
      store.closeSession()
    },
    scrollTranscript(delta) {
      const cur = store.getState().sessionScrollOffset
      store.setSessionScrollOffset(cur + delta)
    },
    showSidebar() {
      store.setSidebarVisible(true)
    },
    hideSidebar() {
      store.setSidebarVisible(false)
    },

    requestDeleteConfirmation(sessionId: string, title: string) {
      store.setConfirmAction({ kind: 'delete', sessionId, title, expiresAt: Date.now() + 5000 })
    },
    confirmPendingAction() {
      const ca = store.getState().confirmAction
      if (!ca) return
      if (ca.kind === 'delete') {
        store.setConfirmAction(null)
        void actions.current.deleteSessionById(ca.sessionId)
      }
    },
    cancelPendingAction() {
      store.setConfirmAction(null)
    },

    confirmTranscript() {
      const flow = store.getState().confirmTranscriptFlow
      if (flow) void executeTranscriptFlow(flow)
    },
    cancelTranscript() {
      const isTerminal = store.getState().confirmTranscriptFlow === 'terminal'
      store.setPendingTranscript(null)
      store.setConfirmTranscriptFlow(null)
      store.enterMode(isTerminal ? modeAfterTerminal() : 'main')
    },

    async answerQuestion(answer: string) {
      const sid = store.getState().activeSessionId
      store.setPendingQuestion(null)
      store.enterMode('main')
      if (!sid) return
      try { await sendTurn(sid, answer) } catch (err) {
        console.error('[glass] answerQuestion failed:', err)
        store.setError('Answer failed')
      }
    },
  })

  // ---- glasses ------------------------------------------------------------------

  const nav = useRef<GlassNavState>({ highlightedIndex: 0, screen: '' })

  const draw = useCallback(() => {
    const { mode } = snapshotRef.current
    if (nav.current.screen !== mode) nav.current = { highlightedIndex: 0, screen: mode }
    latestPage = renderPage(snapshotRef.current, nav.current, terminal)
    display?.show(latestPage)
  }, [])

  const handleAction = useCallback((action: GlassAction) => {
    const gesture = gestureOf(action)
    if (isVoicePage(snapshotRef.current.mode, terminal)) {
      nav.current = onGlassAction(action, nav.current, snapshotRef.current, actions.current)
    } else if (gesture && snapshotRef.current.mode !== 'unconfigured') {
      terminal.handle(gesture)
    }
    draw()
  }, [draw])

  // React draws after every change of the app's state, the terminal by itself.
  useEffect(draw)
  useEffect(() => terminal.subscribe(draw), [draw])

  useEffect(() => {
    terminal.hooks = {
      startVoice: () => void beginRecording('recording-terminal'),
      exit: () => void openGlasses().then((bridge) => bridge.shutDownPageContainer(0)),
      voiceSessionCount: () => store.getState().sessions.length,
    }
    void loadClaudeLogo().then((logo) => {
      if (logo) setClaudeLogo(logo)
      draw()
    })

    let isGone = false
    let unsubscribe = () => {}
    void openGlasses().then((bridge) => {
      if (isGone) return
      unsubscribe = bridge.onEvenHubEvent((event) => {
        const type = event.sysEvent?.eventType
        if (type === OsEventTypeList.FOREGROUND_ENTER_EVENT) {
          display?.redraw()
          terminal.resume()
        } else if (type === OsEventTypeList.FOREGROUND_EXIT_EVENT || type === OsEventTypeList.SYSTEM_EXIT_EVENT) {
          terminal.suspend()
        }
        const action = mapGlassEvent(event)
        if (action) handleAction(action)
      })
    })
    const unbindKeyboard = bindKeyboard(handleAction)
    activateKeepAlive('claude_code_g2_keep_alive')
    return () => {
      isGone = true
      unsubscribe()
      unbindKeyboard()
      deactivateKeepAlive()
    }
  }, [draw, handleAction])

  return null
}
