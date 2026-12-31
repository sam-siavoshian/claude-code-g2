// Finds the question on a screen for which the backend says that Claude asks
// for a choice. Keep POINTED in lock-step with backend/src/terminal/claude.ts.

export interface Question {
  // Its text and options, without which one is highlighted.
  key: string
  // Rows of the screen it covers, both included.
  top: number
  bottom: number
  // Row with the highlighted option.
  pointer: number
  // The highlighted option and how many there are; NaN if they are not numbered.
  option: number
  options: number
}

const POINTED = /^[\s│┃|]*[❯›]\s*\S/
const OPTION = /^[\s│┃|]*(?:[❯›]\s*)?(\d+)[.)]\s+\S/
const RULE = /^[\s╭┌╰└]*[─━]{10,}[\s╮┐╯┘]*$/
const SPINNER = /^\s*[·*✢✳✶✻✽✺\u2801-\u28ff]\s.*…|\besc to interrupt\b/i
const CLOCK = /\((?:\d+m ?)?\d+s\b/g
// A dialog names what it is about above its options. A rule with less text
// below it is one inside the dialog.
const MIN_TEXT_ROWS = 2

// Without the pointer, the blinking dot before a running tool, and clocks.
const normalize = (row: string) =>
  row.replace(/[❯›]/, ' ').replace(/^\s*[●⏺○]/, ' ').replace(CLOCK, '(').replace(/\s+/g, ' ').trim()

const numberOf = (row: string | undefined) => Number(OPTION.exec(row ?? '')?.[1] ?? NaN)

export function findQuestion(rows: readonly string[]): Question {
  let pointer = rows.length - 1
  while (pointer > 0 && !POINTED.test(rows[pointer]!)) pointer--

  let top = 0
  let textRows = 0
  for (let y = pointer - 1; y >= 0; y--) {
    const row = rows[y]!
    if (RULE.test(row)) {
      if (textRows < MIN_TEXT_ROWS) continue
      top = y + 1
      break
    }
    if (row.trim() && !OPTION.test(row) && !SPINNER.test(row)) textRows++
  }

  let bottom = pointer
  for (let y = pointer + 1; y < rows.length; y++) if (OPTION.test(rows[y]!)) bottom = y
  const options = numberOf(rows[bottom])
  // An option may go on over several rows. Key hints follow after a blank one.
  while (rows[bottom + 1]?.trim() && !RULE.test(rows[bottom + 1]!)) bottom++

  const key = rows
    .slice(top, bottom + 1)
    .filter((row) => !RULE.test(row) && !SPINNER.test(row))
    .map(normalize)
    .filter(Boolean)
    .join('\n')
  return { key, top, bottom, pointer, option: numberOf(rows[pointer]), options }
}
