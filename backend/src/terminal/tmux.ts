import { randomBytes } from 'node:crypto'
import type { ClaudePermissionMode } from './config.ts'
import { claudeStatus, cleanTitle, hasClaudeTitle, type SessionStatus } from './claude.ts'
import { isSocketName, shQuote } from './shell.ts'

// The scripts this app runs on a device (always under /bin/sh, see host.ts)
// and the parsing of what tmux prints.

const MIN_VERSION = [3, 2] as const

export const NO_TMUX = 'ccg2:no-tmux'
export const NO_CLAUDE = 'ccg2:no-claude'
export const GONE = 'ccg2:gone'

// Names one pane for good. tmux never reuses a pane id, but counts from zero
// again after a restart; its own process id keeps an old name from hitting a
// new pane.
export interface PaneRef {
  pane: number
  server: number
}

export function parsePaneRef(id: string): PaneRef | null {
  const match = /^(\d{1,9})-(\d{1,10})$/.exec(id)
  return match ? { pane: Number(match[1]), server: Number(match[2]) } : null
}

export const paneRefId = (ref: PaneRef) => `${ref.pane}-${ref.server}`

// Defines `tm`, tmux with this device's options. A shell started by ssh often
// has a short PATH, so the usual places are tried before the login shell's.
function findTmux(socket?: string): string {
  if (socket !== undefined && !isSocketName(socket)) throw new Error('invalid tmux socket name')
  return `
T=$(command -v tmux 2>/dev/null)
for c in /opt/homebrew/bin/tmux /usr/local/bin/tmux /usr/bin/tmux "$HOME/.local/bin/tmux" /home/linuxbrew/.linuxbrew/bin/tmux /run/current-system/sw/bin/tmux; do
  [ -n "$T" ] && break
  [ -x "$c" ] && T=$c
done
[ -n "$T" ] || T=$("\${SHELL:-/bin/sh}" -lc 'command -v tmux' 2>/dev/null | tail -n 1)
[ -x "$T" ] || { echo ${NO_TMUX}; exit 127; }
tm() { "$T" -u ${socket ? `-L ${shQuote(socket)} ` : ''}"$@"; }`
}

// Stops the script unless this very pane still exists.
function requirePane(ref: PaneRef): string {
  return `[ "$(tm display-message -p -t %${ref.pane} '#{pid}' 2>/dev/null)" = ${ref.server} ] || { echo ${GONE}; exit 3; }`
}

// ---- listing ----------------------------------------------------------------

// Free text comes last: a title may contain anything, tabs included.
const LIST_FIELDS = [
  'pane_id', 'pid', 'pane_dead', 'window_activity', '@ccg2_claude', 'window_panes', 'window_index',
  'pane_index', 'session_name', 'pane_current_command', 'pane_current_path', 'pane_title',
]

export interface PaneRow extends PaneRef {
  dead: boolean
  lastActivity: number
  windowPanes: number
  windowIndex: string
  paneIndex: string
  sessionName: string
  command: string
  path: string
  title: string
  isClaude: boolean
}

export function listScript(socket?: string): string {
  const format = LIST_FIELDS.map((field) => `#{${field}}`).join('\t')
  return `${findTmux(socket)}
echo "ccg2:version $("$T" -V)"
tm list-panes -a -F ${shQuote(format)}`
}

export function parsePaneRow(line: string): PaneRow | null {
  const fields = line.split('\t')
  if (fields.length < LIST_FIELDS.length || !/^%\d+$/.test(fields[0]!)) return null
  const [id, server, dead, activity, marked, panes, window, pane, session, command, path] = fields as [
    string, string, string, string, string, string, string, string, string, string, string,
  ]
  const title = fields.slice(LIST_FIELDS.length - 1).join('\t')
  return {
    pane: Number(id.slice(1)),
    server: Number(server) || 0,
    dead: dead === '1',
    lastActivity: Number(activity) || 0,
    windowPanes: Number(panes) || 1,
    windowIndex: window,
    paneIndex: pane,
    sessionName: session,
    command,
    path,
    title,
    // The installed binary is named after its version, so that is what tmux
    // may report as the running command.
    isClaude:
      marked === '1' || command === 'claude' || /^\d+\.\d+\.\d+$/.test(command) ||
      (command === 'node' && hasClaudeTitle(title)),
  }
}

export interface Listing {
  version: string
  rows: PaneRow[]
}

export function parseListing(result: { status: number; lines: string[] }): Listing {
  if (result.lines.includes(NO_TMUX)) throw new Error('tmux is not installed there')
  const version = result.lines.find((line) => line.startsWith('ccg2:version '))?.slice(13) ?? ''
  if (!isSupportedVersion(version)) {
    throw new Error(`${version} is too old, ${MIN_VERSION.join('.')} or newer is needed`)
  }
  const rows = result.lines.flatMap((line) => parsePaneRow(line) ?? [])
  if (result.status !== 0 && rows.length === 0) {
    const message = result.lines.at(-1) ?? ''
    // No tmux server simply means that nothing is running yet.
    if (!/no server running|error connecting to|no sessions/i.test(message)) {
      throw new Error(message.slice(0, 200) || 'tmux failed')
    }
  }
  return { version, rows }
}

export function isSupportedVersion(text: string): boolean {
  const match = /(\d+)\.(\d+)/.exec(text)
  // Builds from git call themselves "tmux master".
  if (!match) return true
  const [major, minor] = [Number(match[1]), Number(match[2])]
  return major > MIN_VERSION[0] || (major === MIN_VERSION[0] && minor >= MIN_VERSION[1])
}

// `word` is random per call, so nothing on a screen can pass for a separator.
export function screensScript(panes: readonly PaneRef[], word: string, socket?: string): string {
  const captures = panes.map(({ pane }) => `echo ${shQuote(`${word} ${pane}`)}\ntm capture-pane -p -t %${pane} 2>/dev/null`)
  return `${findTmux(socket)}\n${captures.join('\n')}\ntrue`
}

export function parseScreens(lines: readonly string[], word: string): Map<number, string[]> {
  const screens = new Map<number, string[]>()
  let current: string[] | null = null
  for (const line of lines) {
    if (line.startsWith(`${word} `)) {
      current = []
      screens.set(Number(line.slice(word.length + 1)), current)
    } else {
      current?.push(line)
    }
  }
  return screens
}

export interface TerminalSession {
  id: string
  kind: 'claude' | 'other'
  name: string
  detail: string
  status: SessionStatus
  lastActivity: number
}

const SHELL = /^-?(?:ba|z|fi|da|k|c|tc|nu)?sh$/
const GENERIC_TITLES = new Set(['', 'claude', 'claude code'])
const MAX_NAME = 80

export function describeSession(row: PaneRow, screen: readonly string[] | undefined): TerminalSession {
  const folder = row.path.split('/').filter(Boolean).at(-1) ?? '/'
  const where =
    `${row.sessionName}:${row.windowIndex}` + (row.windowPanes > 1 ? `.${row.paneIndex}` : '')
  const title = cleanTitle(row.title)
  const base = { id: paneRefId(row), lastActivity: row.lastActivity }
  if (row.isClaude) {
    return {
      ...base,
      kind: 'claude',
      name: (GENERIC_TITLES.has(title.toLowerCase()) ? folder : title).slice(0, MAX_NAME),
      detail: `${folder} · ${where}`.slice(0, MAX_NAME),
      status: row.dead ? 'ended' : claudeStatus(row.title, screen ?? []),
    }
  }
  return {
    ...base,
    kind: 'other',
    name: `${row.command} · ${folder}`.slice(0, MAX_NAME),
    detail: where.slice(0, MAX_NAME),
    status: row.dead ? 'ended' : SHELL.test(row.command) ? 'idle' : 'running',
  }
}

// ---- starting and ending ------------------------------------------------------

export interface StartOptions {
  kind: 'claude' | 'shell'
  // null: the home folder.
  folder: string | null
  // A path or a command name.
  claudeBinary: string
  permissionMode: ClaudePermissionMode
  socket?: string
}

const STARTED = 'ccg2:started '

export function startScript(options: StartOptions): string {
  const { kind, folder, claudeBinary, permissionMode, socket } = options
  const newSession = 'tm new-session -d -P -F \'#{pane_id}-#{pid}\' -x 80 -y 24 -c "$D"'
  return `${findTmux(socket)}
D=${folder === null ? '"$HOME"' : shQuote(folder)}
[ -d "$D" ] || { echo "folder not found"; exit 1; }
if [ -z "$LC_ALL$LC_CTYPE$LANG" ]; then
  case $(uname) in Darwin) LANG=en_US.UTF-8 ;; *) LANG=C.UTF-8 ;; esac
  export LANG
fi
${kind === 'claude' ? startClaude(newSession, claudeBinary, permissionMode) : `R=$(${newSession}) || { echo "$R"; exit 1; }`}
echo "${STARTED}$R"`
}

// Claude is started directly, with no shell in between, but with the PATH an
// interactive login shell has, since its hooks and tools rely on it. If it
// fails, the pane stays so that the reason can be read. The options are set by
// name in the same tmux call, before even a program that fails at once is gone.
// tmux's own "Pane is dead" line would push the reason off the screen (-q:
// tmux 3.2 cannot turn it off).
function startClaude(newSession: string, binary: string, permissionMode: ClaudePermissionMode): string {
  const name = `claude-${randomBytes(3).toString('hex')}`
  const option = (setting: string) => `\\; set-option -pq -t ${shQuote(`=${name}:`)} ${setting}`
  return `
P=$("\${SHELL:-/bin/sh}" -lic 'printf "\\nccg2:path %s\\n" "$PATH"' 2>/dev/null | sed -n 's/^ccg2:path //p' | tail -n 1)
P=\${P:-$PATH}
C=$(PATH="$P"; command -v ${shQuote(binary)} 2>/dev/null)
for c in "$HOME/.local/bin/claude" "$HOME/.claude/local/claude" /opt/homebrew/bin/claude /usr/local/bin/claude; do
  [ -n "$C" ] && break
  [ -x "$c" ] && C=$c
done
[ -x "$C" ] || { echo ${NO_CLAUDE}; exit 127; }
R=$(${newSession} -s ${name} -n claude -e "PATH=$P" "$C" --permission-mode ${shQuote(permissionMode)} ${option('@ccg2_claude 1')} ${option('remain-on-exit failed')} ${option("remain-on-exit-format ''")}) || { echo "$R"; exit 1; }`
}

export function parseStarted(result: { lines: string[] }): PaneRef {
  if (result.lines.includes(NO_TMUX)) throw new Error('tmux is not installed there')
  if (result.lines.includes(NO_CLAUDE)) throw new Error('Claude Code is not installed there')
  const line = result.lines.find((candidate) => candidate.startsWith(STARTED))
  const ref = line ? parsePaneRef(line.slice(STARTED.length).replace(/^%/, '')) : null
  if (!ref) throw new Error(result.lines.at(-1)?.slice(0, 200) || 'could not start the session')
  return ref
}

export function endScript(ref: PaneRef, socket?: string): string {
  return `${findTmux(socket)}\n${requirePane(ref)}\ntm kill-pane -t %${ref.pane}`
}

// ---- input --------------------------------------------------------------------

// The only keys a phone can send, by tmux's own names, so that tmux encodes
// them the way the running program asked for.
export const KEYS = {
  enter: 'Enter',
  escape: 'Escape',
  tab: 'Tab',
  'shift-tab': 'BTab',
  up: 'Up',
  down: 'Down',
  'page-up': 'PPage',
  'page-down': 'NPage',
  'ctrl-c': 'C-c',
} as const

export type KeyName = keyof typeof KEYS

export function isKeyName(value: unknown): value is KeyName {
  return typeof value === 'string' && Object.hasOwn(KEYS, value)
}

// Someone may have left the pane in copy mode, which would swallow the input.
const leaveCopyMode = (pane: number) =>
  `[ "$(tm display-message -p -t %${pane} '#{pane_in_mode}')" = 0 ] || tm send-keys -t %${pane} -X cancel`

export function keyScript(ref: PaneRef, key: KeyName, socket?: string): string {
  return `${findTmux(socket)}\n${requirePane(ref)}\n${leaveCopyMode(ref.pane)}\ntm send-keys -t %${ref.pane} ${KEYS[key]}`
}

const HEX_BYTES_PER_COMMAND = 512
// Claude Code takes an Enter that follows at once for a pasted line break.
const ENTER_DELAY_S = 0.2

// Speech becomes one line. Control characters could act as keys, so none pass.
export function cleanText(text: string): string {
  return text
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .trim()
}

// Sent as bytes: tmux then reads neither key names nor a ";" into it.
export function textScript(ref: PaneRef, text: string, submit: boolean, socket?: string): string {
  const bytes = [...Buffer.from(cleanText(text), 'utf8')].map((byte) => byte.toString(16).padStart(2, '0'))
  const commands: string[] = []
  for (let i = 0; i < bytes.length; i += HEX_BYTES_PER_COMMAND) {
    commands.push(`tm send-keys -t %${ref.pane} -H ${bytes.slice(i, i + HEX_BYTES_PER_COMMAND).join(' ')} || exit 1`)
  }
  if (submit) commands.push(`sleep ${ENTER_DELAY_S}`, `tm send-keys -t %${ref.pane} Enter`)
  return `${findTmux(socket)}\n${requirePane(ref)}\n${leaveCopyMode(ref.pane)}\n${commands.join('\n')}`
}

// ---- screen and scrollback ------------------------------------------------------

const STATE_FIELDS = [
  'pane_id', 'window_id', 'pane_width', 'pane_height', 'cursor_x', 'cursor_y', 'cursor_flag',
  'alternate_on', 'history_size', 'pane_dead', 'pane_title',
]

export interface PaneState {
  window: string
  cols: number
  rows: number
  cursor: { x: number; y: number; visible: boolean }
  alternate: boolean
  history: number
  dead: boolean
  title: string
}

export const STATE_FORMAT = STATE_FIELDS.map((field) => `#{${field}}`).join('|')

export function parsePaneState(line: string): PaneState | null {
  const fields = line.split('|')
  if (fields.length < STATE_FIELDS.length || !/^%\d+$/.test(fields[0]!) || !/^@\d+$/.test(fields[1]!)) return null
  const number = (index: number) => Number(fields[index]) || 0
  return {
    window: fields[1]!,
    cols: number(2),
    rows: number(3),
    cursor: { x: number(4), y: number(5), visible: fields[6] === '1' },
    alternate: fields[7] === '1',
    history: number(8),
    dead: fields[9] === '1',
    title: fields.slice(STATE_FIELDS.length - 1).join('|'),
  }
}

// Line 0 is the oldest line tmux still has; the live screen follows the history.
export function historyScript(ref: PaneRef, start: number, count: number, socket?: string): string {
  return `${findTmux(socket)}
${requirePane(ref)}
H=$(tm display-message -p -t %${ref.pane} '#{history_size}')
echo "$H"
S=${start}
[ "$S" -lt "$H" ] || exit 0
E=$((S + ${count} - 1))
[ "$E" -lt "$H" ] || E=$((H - 1))
tm capture-pane -p -e -N -t %${ref.pane} -S $((S - H)) -E $((E - H))`
}

// Attaches a control-mode client: tmux then reports output as it happens.
// pause-after keeps a slow connection from building up a backlog.
export function attachScript(ref: PaneRef, socket?: string): string {
  return `${findTmux(socket)}
${requirePane(ref)}
S=$(tm display-message -p -t %${ref.pane} '#{session_id}')
exec "$T" -u ${socket ? `-L ${shQuote(socket)} ` : ''}-C attach-session -f pause-after=1 -t "$S"
`
}
