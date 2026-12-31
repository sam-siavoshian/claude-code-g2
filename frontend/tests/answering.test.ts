import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlassesDisplay } from '../src/glass/display/driver'
import { toGlassPage } from '../src/glass/render'
import { TerminalController } from '../src/terminal/controller'
import { findQuestion } from '../src/terminal/question'
import { device, FakeApi, session } from './fakeApi'
import { FakeHost } from './fakeHost'

// Answers must only reach questions that were on the glasses long enough. The
// real controller and display driver run here, on a clock moved by the tests.

const RULE = '─'.repeat(80)
const OPTIONS = ['Yes', 'Yes, and do not ask again', 'No']

interface Ask {
  chosen?: number
  above?: string[]
}

const asking = (command: string, { chosen = 1, above = [] }: Ask = {}) => [
  ...above, RULE, ' Bash command', '', `   ${command}`, '', ' Do you want to proceed?',
  ...OPTIONS.map((option, i) => ` ${i + 1 === chosen ? '❯' : ' '} ${i + 1}. ${option}`),
  '', ' Esc to cancel · Tab to amend',
]

const STEP_MS = 10

async function wait(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= STEP_MS) {
    jest.advanceTimersByTime(Math.min(STEP_MS, left))
    for (let i = 0; i < 30; i++) await Promise.resolve()
  }
}

beforeEach(() => void jest.useFakeTimers())
afterEach(() => void jest.useRealTimers())

async function open({ isPlainText = false } = {}) {
  const api = new FakeApi()
  const controller = new TerminalController(api)
  const events: string[] = []
  controller.hooks = { startVoice: () => events.push('voice'), exit() {}, voiceSessionCount: () => 0 }
  const host = new FakeHost()
  const display = new GlassesDisplay(host)
  display.onMarkShown = controller.markShown
  controller.subscribe(() => display.show(toGlassPage(controller.page())))
  controller.connect()
  api.hub.onEvent({ devices: [device('homelab', { sessions: [session('1')] })], tailscale: 'on' })
  if (isPlainText) controller.setPlainText(true)
  controller.openSession({ device: 'homelab', session: '1' }, 'Task 1')
  const show = (lines: string[]) =>
    api.frame(lines, { asking: lines.some((line) => line.includes('❯')), status: 'waiting' })
  const sent = () => api.calls.flatMap(([name, what]) => (name === 'key' || name === 'text' ? [what] : []))
  const tap = async () => {
    controller.handle('tap')
    await wait(0)
  }
  const menu = (label: string) => {
    controller.handle('double-tap')
    expect(controller.screen.name).toBe('menu')
    return () => {
      for (let i = 0; i < 20; i++) {
        const page = controller.page()
        if (page.kind === 'text' && page.rows.some(({ text }) => text === `▶ ${label}`)) break
        controller.handle('down')
      }
      controller.handle('tap')
    }
  }
  show(['ready'])
  await wait(100)
  return { api, controller, events, host, show, sent, tap, menu }
}

describe.each([['pictures', false], ['plain text', true]])('two questions in a row, %s', (_, isPlainText) => {
  test.each([50, 300, 900])('a second tap %d ms after the first answers nothing', async (gap) => {
    const { api, events, show, sent, tap } = await open({ isPlainText })
    show(asking('bun test'))
    await wait(1_500)
    api.onKey = () => setTimeout(() => show(asking('rm -rf build')), 20)
    await tap()
    expect(sent()).toEqual(['enter'])
    await wait(gap)
    await tap()
    expect(sent()).toEqual(['enter'])
    expect(events).toEqual([])
    // Once it could be read, the second one is answered as usual.
    await wait(1_500)
    await tap()
    expect(sent()).toEqual(['enter', 'enter'])
  })

  test('an identical second question waits as well', async () => {
    const { events, show, sent, tap } = await open({ isPlainText })
    show(asking('bun test'))
    await wait(1_500)
    await tap()
    show(['running'])
    await wait(200)
    // Meant for the question, so it does not open the microphone.
    await tap()
    expect(events).toEqual([])
    show(asking('bun test'))
    await wait(900)
    await tap()
    expect(sent()).toEqual(['enter'])
    await wait(300)
    await tap()
    expect(sent()).toEqual(['enter', 'enter'])
  })
})

test('an answered question that does not go away is not answered again for a while', async () => {
  const { show, sent, tap } = await open()
  show(asking('bun test'))
  await wait(1_500)
  await tap()
  for (const _ of [1, 2]) {
    await wait(1_400)
    // Something else on the screen changes, the question stays.
    show(asking('bun test', { above: ['more output'] }))
    await tap()
  }
  expect(sent()).toEqual(['enter'])
  await wait(300)
  await tap()
  expect(sent()).toEqual(['enter', 'enter'])
})

describe('a slow display', () => {
  test('the second starts when the last picture of the question has arrived', async () => {
    const { host, show, sent, tap } = await open()
    host.delays.image = 700
    show(asking('bun test'))
    // The upper two tiles hold the question; the lower two do not change.
    await wait(2 * 700 + 990)
    await tap()
    expect(sent()).toEqual([])
    await wait(30)
    await tap()
    expect(sent()).toEqual(['enter'])
  })

  test('a spinner that keeps moving does not block', async () => {
    const { host, show, sent, tap } = await open()
    host.delays.image = 700
    for (let i = 0; i < 35; i++) {
      show(asking('bun test', { above: ['●', `${'·✢✳✶✻✽'[i % 6]} Baking… (${i}s · esc to interrupt)`, ''] }))
      await wait(100)
    }
    await tap()
    expect(sent()).toEqual(['enter'])
  })
})

describe('swipes', () => {
  test('go out one after the other, and the choice waits until the glasses show it', async () => {
    const { api, controller, host, show, sent, tap } = await open()
    show(asking('bun test'))
    await wait(1_500)
    host.delays.image = 300
    api.keyDelay = 200
    controller.handle('down')
    controller.handle('down')
    await tap()
    expect(sent()).toEqual(['down'])
    await wait(210)
    show(asking('bun test', { chosen: 2 }))
    await tap()
    expect(sent()).toEqual(['down', 'down'])
    // Both have arrived, but the glasses and this phone show the first only.
    await wait(400)
    await tap()
    expect(sent()).toEqual(['down', 'down'])
    show(asking('bun test', { chosen: 3 }))
    await wait(250)
    await tap()
    expect(sent()).toEqual(['down', 'down'])
    // Not another whole second: the question itself has been there all along.
    await wait(400)
    await tap()
    expect(sent()).toEqual(['down', 'down', 'enter'])
  })

  test('past the end of the list only delay the answer', async () => {
    const { controller, show, sent, tap } = await open()
    show(asking('bun test'))
    await wait(1_500)
    controller.handle('up')
    controller.handle('down')
    await wait(500)
    await tap()
    expect(sent()).toEqual(['up', 'down'])
    await wait(600)
    await tap()
    expect(sent()).toEqual(['up', 'down', 'enter'])
  })
})

describe('the menu and speech', () => {
  test.each([['Enter', 'enter'], ['Shift + Tab', 'shift-tab']])('%s answers the question that was read', async (label, key) => {
    const { controller, show, sent, menu } = await open()
    show(asking('bun test'))
    await wait(1_500)
    const choose = menu(label)
    await wait(500)
    choose()
    expect(sent()).toEqual([key])
    expect(controller.screen.name).toBe('terminal')
  })

  test.each(['Enter', 'Tab', 'Shift + Tab', 'Speak'])('%s shows the terminal first if the question changed', async (label) => {
    const { controller, events, show, sent, menu } = await open()
    show(asking('bun test'))
    await wait(1_500)
    const choose = menu(label)
    show(asking('rm -rf build'))
    await wait(2_000)
    choose()
    expect([sent(), events]).toEqual([[], []])
    expect(controller.screen.name).toBe('terminal')
  })

  test('Enter does not answer a question that came up, moved, or was not read yet', async () => {
    const { show, sent, menu } = await open()
    let choose = menu('Enter')
    show(asking('bun test'))
    await wait(2_000)
    choose()
    await wait(500)
    choose = menu('Enter')
    await wait(2_000)
    choose()
    await wait(1_500)
    choose = menu('Enter')
    show(asking('bun test', { chosen: 2 }))
    await wait(100)
    choose()
    expect(sent()).toEqual([])
  })

  test('the glasses must show the question again after the menu', async () => {
    const { controller, show, sent, tap } = await open()
    show(asking('bun test'))
    await wait(1_500)
    controller.handle('double-tap')
    await wait(500)
    controller.handle('double-tap')
    await wait(500)
    await tap()
    expect(sent()).toEqual([])
    await wait(600)
    await tap()
    expect(sent()).toEqual(['enter'])
  })

  test('spoken text does not go to a question that came up meanwhile', async () => {
    const { controller, events, show, sent, tap } = await open()
    await tap()
    expect(events).toEqual(['voice'])
    show(asking('rm -rf build'))
    await wait(2_000)
    controller.sendText('and add a test')
    expect(sent()).toEqual([])
    expect(controller.notice).toContain('Not sent')
    show(['ready'])
    controller.sendText('and add a test')
    expect(sent()).toEqual(['and add a test'])
  })
})

test('a tap speaks again a second after the question has gone', async () => {
  const { events, show, sent, tap } = await open()
  show(asking('bun test'))
  await wait(1_500)
  await tap()
  show(['done'])
  await wait(990)
  await tap()
  expect(events).toEqual([])
  await wait(20)
  await tap()
  expect([sent(), events]).toEqual([['enter'], ['voice']])
})

test('after a lost connection the question has to arrive again', async () => {
  const { api, show, sent, tap } = await open()
  show(asking('bun test'))
  await wait(1_500)
  api.screen.onState('connection lost')
  await wait(2_000)
  await tap()
  api.screen.onState(null)
  show(asking('bun test'))
  await wait(900)
  await tap()
  expect(sent()).toEqual([])
  await wait(300)
  await tap()
  expect(sent()).toEqual(['enter'])
})

test('scrolled back, a tap only returns to the question', async () => {
  const { api, controller, events, show, sent, tap } = await open()
  api.past = ['old']
  show(['ready'])
  controller.handle('up')
  show(asking('rm -rf build'))
  await wait(2_000)
  expect(controller.view!.isScrolled).toBe(true)
  await tap()
  expect(controller.view!.isScrolled).toBe(false)
  await wait(900)
  await tap()
  expect([sent(), events]).toEqual([[], []])
})

describe('finding the question', () => {
  test('is the dialog below its rule, whatever is highlighted or moves around it', () => {
    const lines = asking('bun test', { above: ['● Bash(ls)', RULE] })
    const question = findQuestion(lines)
    expect(question).toMatchObject({ top: 3, bottom: 10, pointer: 8, option: 1, options: 3 })
    expect(question.key).toBe('Bash command\nbun test\nDo you want to proceed?\n1. Yes\n2. Yes, and do not ask again\n3. No')
    const moved = findQuestion(asking('bun test', { chosen: 3, above: ['✻ Baking… (3s)', 'x', RULE] }))
    expect(moved).toMatchObject({ key: question.key, option: 3 })
    expect(findQuestion(asking('bun test (5s) x')).key).not.toBe(findQuestion(asking('bun test (5s) y')).key)
  })

  test('takes in what is above a rule inside the dialog', () => {
    const edit = (change: string) => ['● Update(a.ts)', `  12 + ${change}`, RULE, ' Do you want to make this edit?', ' ❯ 1. Yes', '   2. No']
    expect(findQuestion(edit('a')).key).toContain('12 + a')
    const survey = (at: number) => [
      RULE, ' ☐ Colour', '', 'Which one?', '', ...['Red', 'Blue'].map((name, i) => `${at === i + 1 ? '❯' : ' '} ${i + 1}. ${name}`),
      RULE, `${at === 3 ? '❯' : ' '} 3. Chat about this`, '', 'Enter to select · Esc to cancel',
    ]
    expect(findQuestion(survey(3)).key).toBe(findQuestion(survey(1)).key)
    expect(findQuestion(survey(1)).key).toContain('Which one?')
  })

  test('lists without numbers', () => {
    const question = findQuestion(['Trust this folder?', '', '  ❯ Yes', '    No', '', 'Enter to confirm'])
    expect(question).toMatchObject({ key: 'Trust this folder?\nYes\nNo', option: NaN, options: NaN })
  })
})
