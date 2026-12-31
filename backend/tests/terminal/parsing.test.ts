import { describe, expect, test } from 'bun:test'
import { asksForChoice, claudeStatus, cleanTitle } from '../../src/terminal/claude.ts'
import { DEFAULT_TERMINAL_CONFIG, parseTerminalConfig } from '../../src/terminal/config.ts'
import { listDevices } from '../../src/terminal/devices.ts'
import { explainSshError, shellCommand } from '../../src/terminal/host.ts'
import { DEFAULT_COLOR, paletteColor, parseCapture, plainText, STYLE } from '../../src/terminal/screen.ts'
import { isHostName, isUserName, shQuote, slug } from '../../src/terminal/shell.ts'
import { parseTailscaleStatus } from '../../src/terminal/tailscale.ts'
import {
  cleanText, describeSession, isKeyName, isSupportedVersion, parseListing, parsePaneRef, parsePaneRow,
  parsePaneState, parseScreens, parseStarted, textScript,
} from '../../src/terminal/tmux.ts'

describe('quoting', () => {
  test('any text survives /bin/sh unchanged', () => {
    const hostile = [`it's`, '$(touch x)', '`id`', '"; rm -rf /; "', 'a\nb', '\\', `'\\''`, '-rf', '$HOME *', 'é 日本 🙂']
    for (const text of hostile) {
      const { stdout } = Bun.spawnSync(['/bin/sh', '-c', `printf %s ${shQuote(text)}`])
      expect(stdout.toString()).toBe(text)
    }
    expect(() => shQuote('a\0b')).toThrow()
  })

  test('host and user names cannot be options or commands', () => {
    for (const good of ['homelab', 'studio-mac.example.ts.net', '192.0.2.7', '2001:db8::1']) expect(isHostName(good)).toBe(true)
    for (const bad of ['-oProxyCommand=x', '', 'a b', 'a;b', 'a$b', 'user@host', 'a\nb', '.', 'host-', null, 5]) {
      expect(isHostName(bad)).toBe(false)
    }
    for (const bad of ['-l', 'a b', 'x@y', '', '$(id)']) expect(isUserName(bad)).toBe(false)
    expect(isUserName('dev_1.x')).toBe(true)
  })

  test('slug', () => {
    expect(slug("Studio Mac's.local")).toBe('studio-mac-s-local')
    expect(slug('../..')).toBe('')
  })
})

describe('ssh command', () => {
  const device = { id: 'homelab', name: 'homelab', ssh: { host: 'homelab.example.ts.net', user: 'dev', port: 2222 }, online: true }

  test('uses keys only and puts the host after --', () => {
    const { file, args } = shellCommand(device)
    expect(file).toBe('ssh')
    expect(args).toContain('BatchMode=yes')
    expect(args).toContain('ForwardAgent=no')
    expect(args.slice(-3)).toEqual(['--', 'homelab.example.ts.net', 'exec /bin/sh'])
    expect(args.join(' ')).not.toContain('StrictHostKeyChecking')
  })

  test('refuses bad names even if they got this far', () => {
    expect(() => shellCommand({ ...device, ssh: { host: '-oProxyCommand=id' } })).toThrow()
    expect(() => shellCommand({ ...device, ssh: { host: 'ok', user: '-x' } })).toThrow()
    expect(() => shellCommand({ ...device, ssh: { host: 'ok', port: 99999 } })).toThrow()
  })

  test('explains what went wrong', () => {
    expect(explainSshError('Host key verification failed.', device)).toBe(
      'not trusted yet. Run once: ssh -p 2222 dev@homelab.example.ts.net',
    )
    expect(explainSshError('dev@x: Permission denied (publickey).', device)).toBe('ssh key not accepted')
    expect(explainSshError('ssh: connect to host x port 22: Operation timed out', device)).toBe('no answer')
    expect(explainSshError('something else', device)).toBe('')
  })
})

const peer = (over: object) => ({
  HostName: 'Homelab', DNSName: 'homelab.example.ts.net.', OS: 'linux', UserID: 7, Online: true,
  TailscaleIPs: ['100.64.0.2'], ...over,
})
const status = (peers: object[], over: object = {}) =>
  JSON.stringify({
    BackendState: 'Running',
    Self: peer({ HostName: 'Studio Mac', DNSName: 'studio-mac.example.ts.net.', OS: 'macOS' }),
    CurrentTailnet: { MagicDNSEnabled: true },
    Peer: Object.fromEntries(peers.map((value, index) => [`key${index}`, value])),
    ...over,
  })

describe('tailscale status', () => {
  test("keeps the user's own computers", () => {
    const tailnet = parseTailscaleStatus(status([
      peer({}),
      peer({ DNSName: 'attic.example.ts.net.', Online: false }),
      peer({ DNSName: 'phone.example.ts.net.', OS: 'iOS' }),
      peer({ DNSName: 'desk.example.ts.net.', OS: 'windows' }),
      peer({ DNSName: 'someone-else.example.ts.net.', UserID: 8 }),
      peer({ DNSName: '-oProxyCommand=id.example.ts.net.' }),
    ]))
    expect(tailnet).toEqual({
      self: 'studio-mac',
      devices: [
        { name: 'attic', host: 'attic.example.ts.net', online: false },
        { name: 'homelab', host: 'homelab.example.ts.net', online: true },
      ],
    })
  })

  test('uses the address when MagicDNS is off', () => {
    const tailnet = parseTailscaleStatus(status([peer({})], { CurrentTailnet: { MagicDNSEnabled: false } }))
    expect(tailnet.devices[0]!.host).toBe('100.64.0.2')
  })

  test('stopped, or with no peers', () => {
    expect(parseTailscaleStatus(status([peer({})], { BackendState: 'Stopped' })).devices).toEqual([])
    expect(parseTailscaleStatus(status([], { Peer: null })).devices).toEqual([])
    expect(() => parseTailscaleStatus('not json')).toThrow()
  })
})

describe('config and device list', () => {
  const quiet = () => {}
  const tailnet = parseTailscaleStatus(status([peer({})]))

  test('defaults: Claude asks for permission in terminal sessions', () => {
    expect(parseTerminalConfig(undefined)).toEqual(DEFAULT_TERMINAL_CONFIG)
    expect(DEFAULT_TERMINAL_CONFIG.claudePermissionMode).toBe('default')
    expect(parseTerminalConfig({ claudePermissionMode: 'yolo' }, quiet).claudePermissionMode).toBe('default')
    expect(parseTerminalConfig({ claudePermissionMode: 'plan' }, quiet).claudePermissionMode).toBe('plan')
  })

  test('drops devices with bad fields and says so', () => {
    const warnings: string[] = []
    const config = parseTerminalConfig({
      devices: [{ name: 'ok' }, { name: 'bad', host: '-oProxyCommand=id' }, { name: 'p', port: '22' }, {}, null],
    }, (message) => warnings.push(message))
    expect(config.devices).toEqual([{ name: 'ok' }])
    expect(warnings).toHaveLength(4)
  })

  test('this computer comes first; config adds, changes and hides', () => {
    const config = parseTerminalConfig({
      devices: [{ name: 'Homelab', user: 'dev' }, { name: 'attic', host: '192.0.2.9' }],
      hidden: ['studio-mac'],
    })
    expect(listDevices(config, tailnet, 'whatever.local')).toEqual([
      { id: 'local', name: 'studio-mac', ssh: null, online: true },
      { id: 'homelab', name: 'Homelab', ssh: { host: 'homelab.example.ts.net', user: 'dev', port: undefined }, tmuxSocket: undefined, online: true },
      { id: 'attic', name: 'attic', ssh: { host: '192.0.2.9', user: undefined, port: undefined }, tmuxSocket: undefined, online: true },
    ])
    expect(listDevices(parseTerminalConfig({ hidden: ['homelab', 'local'] }), tailnet).map((d) => d.id)).toEqual(['local'])
    expect(listDevices(DEFAULT_TERMINAL_CONFIG, null, 'studio-mac.local')).toEqual([
      { id: 'local', name: 'studio-mac', ssh: null, online: true },
    ])
  })
})

describe('tmux output', () => {
  const row = (over: Partial<Record<string, string>> = {}) =>
    [over.id ?? '%12', '4242', over.dead ?? '0', '1700000000', over.mark ?? '', '1', '0', '0', 'work',
      over.command ?? 'claude', '/Users/dev/code/shop', over.title ?? '✳ Fix the login test'].join('\t')

  test('pane rows', () => {
    const parsed = parsePaneRow(row({ title: 'a\tb' }))!
    expect(parsed).toMatchObject({ pane: 12, server: 4242, sessionName: 'work', isClaude: true, title: 'a\tb' })
    expect(parsePaneRow('no server running')).toBeNull()
    expect(parsePaneRow(row({ command: '2.1.94' }))!.isClaude).toBe(true)
    expect(parsePaneRow(row({ command: 'node' }))!.isClaude).toBe(true)
    expect(parsePaneRow(row({ command: 'node', title: 'server' }))!.isClaude).toBe(false)
    expect(parsePaneRow(row({ command: 'zsh', mark: '1' }))!.isClaude).toBe(true)
  })

  test('sessions as the hub shows them', () => {
    expect(describeSession(parsePaneRow(row())!, ['❯ '])).toMatchObject({
      id: '12-4242', kind: 'claude', name: 'Fix the login test', detail: 'shop · work:0', status: 'idle',
    })
    expect(describeSession(parsePaneRow(row({ title: '✳ Claude Code' }))!, []).name).toBe('shop')
    expect(describeSession(parsePaneRow(row({ command: 'zsh', title: 'x' }))!, undefined)).toMatchObject({
      kind: 'other', name: 'zsh · shop', status: 'idle',
    })
    expect(describeSession(parsePaneRow(row({ command: 'htop', title: 'x' }))!, undefined).status).toBe('running')
    expect(describeSession(parsePaneRow(row({ dead: '1' }))!, undefined).status).toBe('ended')
  })

  test('listings', () => {
    expect(parseListing({ status: 1, lines: ['ccg2:version tmux 3.4', 'no server running on /tmp/x'] }).rows).toEqual([])
    expect(parseListing({ status: 0, lines: ['ccg2:version tmux 3.4', row()] }).rows).toHaveLength(1)
    expect(() => parseListing({ status: 127, lines: ['ccg2:no-tmux'] })).toThrow('not installed')
    expect(() => parseListing({ status: 0, lines: ['ccg2:version tmux 3.1c'] })).toThrow('too old')
    expect(() => parseListing({ status: 1, lines: ['ccg2:version tmux 3.4', 'protocol version mismatch'] })).toThrow('mismatch')
    expect([isSupportedVersion('tmux 3.2a'), isSupportedVersion('tmux 2.9'), isSupportedVersion('tmux master')]).toEqual([true, false, true])
  })

  test('screens are split only at the random word', () => {
    const screens = parseScreens(['w1 3', 'hello', 'w2 4', 'w1 5', ''], 'w1')
    expect([...screens]).toEqual([[3, ['hello', 'w2 4']], [5, ['']]])
  })

  test('pane state, with "|" in the title', () => {
    expect(parsePaneState('%3|@2|80|22|5|7|1|0|140|0|a|b')).toEqual({
      window: '@2', cols: 80, rows: 22, cursor: { x: 5, y: 7, visible: true }, alternate: false, history: 140, dead: false, title: 'a|b',
    })
    expect(parsePaneState('')).toBeNull()
  })

  test('session ids', () => {
    expect(parsePaneRef('12-4242')).toEqual({ pane: 12, server: 4242 })
    for (const bad of ['', '12', '%12-1', '1;id-2', '1-2-3', '1 -2', '-1-2']) expect(parsePaneRef(bad)).toBeNull()
    expect(parseStarted({ lines: ['noise', 'ccg2:started %7-99'] })).toEqual({ pane: 7, server: 99 })
    expect(() => parseStarted({ lines: ['ccg2:no-claude'] })).toThrow('not installed')
    expect(() => parseStarted({ lines: ['folder not found'] })).toThrow('folder not found')
  })

  test('spoken text is one line without control characters', () => {
    expect(cleanText(' run\nthe\ttests\x1b[A\x03\x9b ')).toBe('run the tests[A')
    const script = textScript({ pane: 1, server: 2 }, "$(id); 'x' é", true)
    expect(script).toContain('-H 24 28 69 64 29 3b 20 27 78 27 20 c3 a9 ')
    expect(script).not.toContain('$(id); ')
  })

  test('only known keys', () => {
    expect(isKeyName('ctrl-c')).toBe(true)
    for (const bad of ['C-c', 'constructor', '__proto__', 'toString', '', undefined]) expect(isKeyName(bad)).toBe(false)
  })
})

describe('screen', () => {
  test('colours and styles become runs', () => {
    expect(parseCapture(['\x1b[1;31mhi\x1b[0m there', '\x1b[38;5;208mA\x1b[48;2;1;2;3mB\x1b[m'])).toEqual([
      [[0, 'hi', paletteColor(1), DEFAULT_COLOR, STYLE.bold], [2, ' there', DEFAULT_COLOR, DEFAULT_COLOR, 0]],
      [[0, 'A', 0xff8700, DEFAULT_COLOR, 0], [1, 'B', 0xff8700, 0x010203, 0]],
    ])
  })

  test('a style lasts until it is changed, across lines', () => {
    const [, second] = parseCapture(['\x1b[7mone', 'two\x1b[27m'])
    expect(second).toEqual([[0, 'two', DEFAULT_COLOR, DEFAULT_COLOR, STYLE.inverse]])
  })

  test('wide characters take two cells, combining marks none', () => {
    const [line] = parseCapture(['a日b e\u0301x'])
    expect(line).toEqual([
      [0, 'a', -1, -1, 0], [1, '日', -1, -1, STYLE.wide], [3, 'b ex', -1, -1, 0],
    ])
    expect(plainText(line!)).toBe('a日b ex')
  })

  test('trailing blanks go, unless they are coloured', () => {
    expect(parseCapture(['ab   ', '   ', '\x1b[41m  \x1b[0m  '])).toEqual([
      [[0, 'ab', -1, -1, 0]], [], [[0, '  ', -1, paletteColor(1), 0]],
    ])
  })

  test('line drawing letters, links and stray escapes', () => {
    expect(plainText(parseCapture(['\x0elqk\x0f'])[0]!)).toBe('┌─┐')
    expect(plainText(parseCapture(['\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\!'])[0]!)).toBe('link!')
    expect(plainText(parseCapture(['a\x07\x9bb'])[0]!)).toBe('ab')
  })

  test('the palette', () => {
    expect([paletteColor(16), paletteColor(231), paletteColor(232), paletteColor(255)]).toEqual([0, 0xffffff, 0x080808, 0xeeeeee])
  })
})

describe('what Claude is doing', () => {
  const trust = ['Do you trust the files in this folder?', '', '❯ Yes, I trust this folder', '  No, exit', '', 'Enter to confirm · Esc to exit']
  const permission = ['│ Do you want to proceed?   │', '│ ❯ 1. Yes                  │', '│   2. No                   │', '']
  const idle = ['> earlier words', '● Done.', '────', '❯ Try "fix the lint errors"', '────', '  ? for shortcuts']
  const busy = ['✻ Thinking… (12s · esc to interrupt)', '────', '❯ ', '────']

  test('a choice is told from the input box', () => {
    expect(asksForChoice(trust)).toBe(true)
    expect(asksForChoice(permission)).toBe(true)
    expect(asksForChoice(idle)).toBe(false)
    expect(asksForChoice(busy)).toBe(false)
    expect(asksForChoice(['❯ 1. first do this', '● Working on it.'])).toBe(false)
    expect(asksForChoice(['press enter to confirm', '❯ hello'])).toBe(false)
    expect(asksForChoice([])).toBe(false)
  })

  test('status', () => {
    expect(claudeStatus('✳ x', trust)).toBe('waiting')
    expect(claudeStatus('⠐ x', permission)).toBe('waiting')
    expect(claudeStatus('✳ x', busy)).toBe('working')
    expect(claudeStatus('⠐ x', idle)).toBe('working')
    expect(claudeStatus('✳ x', idle)).toBe('idle')
    expect(cleanTitle('⠐ Fix it')).toBe('Fix it')
    expect(cleanTitle('* notes')).toBe('notes')
  })
})
