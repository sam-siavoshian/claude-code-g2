import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'

// config.ts reads the home folder when it is loaded, so it runs in a process
// of its own with a temporary one.

let home = ''
beforeAll(() => {
  home = mkdtempSync(path.join(tmpdir(), 'ccg2-home-'))
  mkdirSync(path.join(home, '.cc-g2'))
})
afterAll(() => rmSync(home, { recursive: true, force: true }))

test('saving settings from the phone keeps the terminal section', () => {
  const file = path.join(home, '.cc-g2/config.json')
  const terminal = { devices: [{ name: 'homelab', user: 'dev' }], hidden: ['attic'], somethingNew: true }
  writeFileSync(file, JSON.stringify({
    token: 'x'.repeat(32), projects: [{ name: 'home', path: home }], defaultProjectName: 'home',
    claudeBinary: 'claude', permissionMode: 'default', model: 'sonnet', terminal,
  }))
  const code = `
    import { loadConfig, saveSettings } from ${JSON.stringify(path.join(import.meta.dir, '../src/config.ts'))}
    const saved = saveSettings(loadConfig(), { model: 'opus' })
    console.log(JSON.stringify(saved.terminalConfig))`
  const { stdout } = Bun.spawnSync([process.execPath, '-e', code], { env: { ...process.env, HOME: home } })
  expect(JSON.parse(stdout.toString().trim().split('\n').at(-1)!)).toMatchObject({
    devices: [{ name: 'homelab', user: 'dev' }], hidden: ['attic'], claudePermissionMode: 'default',
  })
  expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ model: 'opus', terminal })
})
