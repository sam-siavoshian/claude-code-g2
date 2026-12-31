import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import type { Device } from './devices.ts'
import { isHostName, isPort, isUserName, shQuote } from './shell.ts'

// Everything runs through a /bin/sh on the device: a local child process, or
// the same thing at the far end of the system `ssh`. The login shell on the
// remote side only ever sees the fixed words "exec /bin/sh", so its quoting
// rules never matter.

const CONNECT_TIMEOUT_S = 8
const KILL_GRACE_MS = 1_500
const MAX_LINE_CHARS = 1024 * 1024
const MAX_COMMAND_OUTPUT_CHARS = 4 * 1024 * 1024
const MAX_QUEUED_COMMANDS = 32
const STDERR_LINES_KEPT = 6

export interface Command {
  file: string
  args: string[]
}

export function shellCommand(device: Device): Command {
  if (!device.ssh) return { file: '/bin/sh', args: [] }
  const { host, user, port } = device.ssh
  if (!isHostName(host)) throw new Error('invalid host name')
  if (user !== undefined && !isUserName(user)) throw new Error('invalid user name')
  if (port !== undefined && !isPort(port)) throw new Error('invalid port')
  const options = [
    'BatchMode=yes', // keys only: never prompts for a password or passphrase
    `ConnectTimeout=${CONNECT_TIMEOUT_S}`,
    'ServerAliveInterval=5',
    'ServerAliveCountMax=3',
    'ClearAllForwardings=yes',
    'ForwardAgent=no',
    'ForwardX11=no',
    'PermitLocalCommand=no',
    'ControlPath=none', // so that ending our child ends the connection
  ]
  return {
    file: 'ssh',
    args: [
      '-T',
      ...options.flatMap((option) => ['-o', option]),
      ...(port !== undefined ? ['-p', String(port)] : []),
      ...(user !== undefined ? ['-l', user] : []),
      '--',
      host,
      'exec /bin/sh',
    ],
  }
}

// What to type once on this computer when ssh does not know the device yet.
export function sshHint(device: Device): string {
  if (!device.ssh) return ''
  const { host, user, port } = device.ssh
  return `ssh ${port ? `-p ${port} ` : ''}${user ? `${user}@` : ''}${host}`
}

export function explainSshError(stderr: string, device: Device): string {
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)) {
    return 'its ssh host key changed. Check it before you connect'
  }
  if (/Host key verification failed/i.test(stderr)) {
    return `not trusted yet. Run once: ${sshHint(device)}`
  }
  if (/Permission denied|Too many authentication failures/i.test(stderr)) {
    return 'ssh key not accepted'
  }
  if (/timed out|not responding/i.test(stderr)) return 'no answer'
  if (/Connection refused/i.test(stderr)) return 'ssh is not turned on there'
  if (/Could not resolve|No route to host|unreachable/i.test(stderr)) return 'not found on the network'
  return ''
}

// Children must not think they run inside tmux, and must not hand the
// backend's secrets to a tmux server they may start.
function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const name of ['TMUX', 'TMUX_PANE', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) delete env[name]
  return env
}

// A child process read line by line, that is certain to go away on close().
export class LineProcess {
  onLine: (line: string) => void = () => {}
  onClose: (stderr: string) => void = () => {}
  private child: ChildProcessWithoutNullStreams
  private partial = ''
  private stderr: string[] = []
  private closed = false

  constructor(command: Command) {
    this.child = spawn(command.file, command.args, {
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const decoder = new StringDecoder('utf8')
    this.child.stdout.on('data', (chunk: Buffer) => this.read(decoder.write(chunk)))
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderr.push(...chunk.toString('utf8').split('\n').filter(Boolean))
      this.stderr = this.stderr.slice(-STDERR_LINES_KEPT)
    })
    // Writing to a child that just died must not take the backend down.
    this.child.stdin.on('error', () => {})
    this.child.on('error', (error) => this.finish(error.message))
    this.child.on('close', () => this.finish())
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  private read(text: string): void {
    const lines = (this.partial + text).split('\n')
    this.partial = lines.pop() ?? ''
    if (this.partial.length > MAX_LINE_CHARS) {
      this.partial = ''
      this.close()
      return
    }
    for (const line of lines) {
      if (this.closed) return
      this.onLine(line.endsWith('\r') ? line.slice(0, -1) : line)
    }
  }

  private finish(error = ''): void {
    if (this.closed) return
    this.closed = true
    this.onClose([error, ...this.stderr].filter(Boolean).join('\n'))
  }

  write(text: string): void {
    if (!this.closed && this.child.stdin.writable) this.child.stdin.write(text)
  }

  // Ends the child without calling onClose. `farewell` is sent first.
  close(farewell = ''): void {
    if (!this.closed && farewell) this.write(farewell)
    this.closed = true
    this.child.stdin.end()
    const timer = setTimeout(() => this.child.kill('SIGKILL'), KILL_GRACE_MS)
    this.child.once('close', () => clearTimeout(timer))
    if (!farewell) this.child.kill('SIGTERM')
  }
}

export interface CommandResult {
  status: number
  lines: string[]
}

interface QueuedCommand {
  id: number
  script: string
  timeoutMs: number
  resolve(result: CommandResult): void
  reject(error: Error): void
}

// One long-lived /bin/sh that runs scripts one after the other. Each script's
// output is framed by lines carrying a random word, so greetings printed by
// login files and stray output can never be taken for a reply.
export class HostShell {
  onClose: (error: Error) => void = () => {}
  private process: LineProcess
  private queue: QueuedCommand[] = []
  private running: QueuedCommand | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private lines: string[] | null = null
  private size = 0
  private nextId = 1
  private closed = false
  private readonly word = `ccg2-${randomBytes(9).toString('hex')}`

  constructor(private readonly device: Device) {
    this.process = new LineProcess(shellCommand(device))
    this.process.onLine = (line) => this.handleLine(line)
    this.process.onClose = (stderr) => this.fail(stderr)
  }

  get pid(): number | undefined {
    return this.process.pid
  }

  run(script: string, timeoutMs = 10_000): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('not connected'))
      if (this.queue.length >= MAX_QUEUED_COMMANDS) return reject(new Error('too many requests'))
      this.queue.push({ id: this.nextId++, script, timeoutMs, resolve, reject })
      this.runNext()
    })
  }

  private runNext(): void {
    const command = this.running ? null : this.queue.shift()
    if (!command) return
    this.running = command
    this.lines = null
    this.size = 0
    this.timer = setTimeout(() => this.fail('no answer (timed out)'), command.timeoutMs)
    const begin = shQuote(`${this.word} begin ${command.id}`)
    const end = shQuote(`${this.word} end ${command.id}`)
    // The script gets its own stdin, or it would eat the commands after it.
    this.process.write(
      `printf '%s\\n' ${begin}\n(\n${command.script}\n) </dev/null 2>&1\nprintf '\\n%s %s\\n' ${end} "$?"\n`,
    )
  }

  private handleLine(line: string): void {
    const command = this.running
    if (!command) return
    if (this.lines === null) {
      if (line === `${this.word} begin ${command.id}`) this.lines = []
      return
    }
    const end = `${this.word} end ${command.id} `
    if (line.startsWith(end)) {
      const lines = this.lines
      if (lines.at(-1) === '') lines.pop() // from the newline printed before the end line
      this.settle()
      command.resolve({ status: Number(line.slice(end.length)), lines })
      this.runNext()
      return
    }
    this.size += line.length + 1
    if (this.size > MAX_COMMAND_OUTPUT_CHARS) this.fail('too much output')
    else this.lines.push(line)
  }

  private settle(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.running = null
    this.lines = null
  }

  private fail(stderr: string): void {
    if (this.closed) return
    const lastLine = stderr.split('\n').filter(Boolean).at(-1)
    const error = new Error(explainSshError(stderr, this.device) || lastLine || 'connection closed')
    this.end(error)
    this.onClose(error)
  }

  private end(error: Error): void {
    this.closed = true
    const waiting = this.running ? [this.running, ...this.queue] : this.queue
    this.queue = []
    this.settle()
    this.process.close()
    for (const command of waiting) command.reject(error)
  }

  close(): void {
    if (!this.closed) this.end(new Error('closed'))
  }
}
