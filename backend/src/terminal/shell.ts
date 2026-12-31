// Quoting and validation for everything that ends up in a shell script, an
// ssh command line or a tmux target. Scripts here always run under /bin/sh, so
// one quoting rule is enough: wrap in single quotes, escape single quotes.

export function shQuote(value: string): string {
  if (value.includes('\0')) throw new Error('NUL byte in shell argument')
  return `'${value.replaceAll("'", `'\\''`)}'`
}

const HOST_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/
const IPV6 = /^[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}$/
const USER_NAME = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/
const SOCKET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

// A host can never start with "-", so ssh cannot read one as an option.
export function isHostName(value: unknown): value is string {
  return typeof value === 'string' && (HOST_NAME.test(value) || IPV6.test(value))
}

export function isUserName(value: unknown): value is string {
  return typeof value === 'string' && USER_NAME.test(value)
}

export function isSocketName(value: unknown): value is string {
  return typeof value === 'string' && SOCKET_NAME.test(value)
}

export function isPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535
}

// "Studio Mac.local" -> "studio-mac-local". Device ids appear in URLs.
export function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/, '')
}
