// What a Claude Code session is doing, read from its screen and window title.

export type SessionStatus = 'waiting' | 'working' | 'idle' | 'running' | 'ended'

const POINTED_OPTION = /^[\s│┃|]*[❯›]\s*(\d+[.)]\s+)?\S/
const NUMBERED_OPTION = /^[\s│┃|]*\d+[.)]\s+\S/
const CHOICE_KEYS = /\b(?:enter|return) to (?:select|confirm|submit|continue)\b|\besc to (?:cancel|exit|go back)\b/i
// Below a choice there are at most its other options and a line of key hints.
const CHOICE_ROWS = 16
const BUSY = /\besc to interrupt\b/i
const BUSY_ROWS = 12
// While it works, Claude Code puts a turning braille dot before its title.
const BUSY_TITLE = /^[\u2801-\u28ff]\s/
const CLAUDE_TITLE = /^[\u2801-\u28ff✳✻✶✽✢·*]\s+/u

function lastRows(lines: readonly string[], count: number): string[] {
  return lines.filter((line) => line.trim() !== '').slice(-count)
}

// Whether the screen shows a list of choices with one of them highlighted.
// Claude's input box has the same "❯", so a pointer alone is not enough: it
// needs numbered neighbours or, further down, the keys that answer a choice.
export function asksForChoice(lines: readonly string[]): boolean {
  const rows = lastRows(lines, CHOICE_ROWS)
  const at = rows.findLastIndex((row) => POINTED_OPTION.test(row))
  if (at < 0) return false
  const below = rows.slice(at + 1)
  if (below.some((row) => CHOICE_KEYS.test(row))) return true
  const isNumbered = Boolean(POINTED_OPTION.exec(rows[at]!)?.[1])
  return isNumbered && [rows[at - 1], rows[at + 1]].some((row) => row !== undefined && NUMBERED_OPTION.test(row))
}

export function claudeStatus(title: string, lines: readonly string[]): SessionStatus {
  if (asksForChoice(lines)) return 'waiting'
  if (BUSY_TITLE.test(title) || lastRows(lines, BUSY_ROWS).some((row) => BUSY.test(row))) return 'working'
  return 'idle'
}

export function hasClaudeTitle(title: string): boolean {
  return CLAUDE_TITLE.test(title)
}

// "✳ Fix the login test" -> "Fix the login test"
export function cleanTitle(title: string): string {
  return title.replace(CLAUDE_TITLE, '').trim()
}
