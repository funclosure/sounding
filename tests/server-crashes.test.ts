// Nothing one page sends, and no disk that will not write, may take the live
// server down with everyone else's sounding. The server runs as its own
// process here, because what is being tested is whether it is still there.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import WebSocket from 'ws'
import { readLog } from '../src/core/saved-log'
import { LIVE_SOCKET_PATH } from '../src/live/socket-path'

const root = process.cwd()
const tsx = join(root, 'node_modules/.bin/tsx')
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
type Msg = { type: string; state?: string; message?: string; prompt?: string }

/** A server in a folder of its own, given a moment to listen. */
async function serverIn(script: string, args: string[], port: number, { path = '', unwritable = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sounding-crash-'))
  mkdirSync(join(dir, 'dist'))
  writeFileSync(join(dir, 'dist', 'index.html'), 'x')
  // folders where the settings files should be: every save of one fails, as on a full disk
  if (unwritable) for (const f of ['lang.txt', 'wrap-prompt.txt']) mkdirSync(join(dir, 'soundings', f, 'x'), { recursive: true })
  const child = spawn(tsx, [join(root, script), '--port', String(port), '-i', 'recurrence', ...args], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'], detached: true })
  let stderr = ''
  child.stderr!.on('data', (d) => { stderr += d })
  const open = () => new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { origin: 'http://localhost' })
    ws.once('open', () => resolve(ws)); ws.once('error', reject)
  })
  for (let i = 0; ; i++) { try { (await open()).close(); break } catch (e) { if (i > 150) throw new Error(`never listened: ${stderr || e}`); await wait(50) } }
  return { dir, child, open, stderr: () => stderr }
}
const kill = (c: ChildProcess) => { try { process.kill(-c.pid!, 'SIGKILL') } catch { /* gone */ } }
const heard = (ws: WebSocket) => { const seen: Msg[] = []; ws.on('message', (d) => seen.push(JSON.parse(String(d)))); return seen }
async function until<T>(f: () => T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 200; i++) { const v = f(); if (v) return v; await wait(25) }
  throw new Error(`never happened: ${what}`)
}
const rawFrame = (ws: WebSocket) => (ws as unknown as { _socket: { write(b: Buffer): void } })._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]))

describe('the live server stays up', () => {
  let s: Awaited<ReturnType<typeof serverIn>>
  beforeAll(async () => { s = await serverIn('src/live/server.ts', ['--fixture', 'circling', '--fake-transcriber'], 18_790, { unwritable: true }) }, 20_000)
  afterAll(() => kill(s.child))
  /** Still the same process, still answering. */
  const alive = async (srv = s) => { const ws = await srv.open(); const seen = heard(ws); ws.send('{"type":"earlier"}'); await until(() => seen.find((m) => m.type === 'live.earlier'), `an answer; stderr: ${srv.stderr()}`); ws.close(); expect(srv.child.exitCode).toBeNull() }

  it('when a setting cannot be saved, and tells the page', async () => {
    const ws = await s.open(); const seen = heard(ws)
    ws.send('{"type":"lang","lang":"ja"}')
    expect((await until(() => seen.find((m) => m.state === 'warning'), 'a warning')).message).toMatch(/EISDIR/)
    ws.close()
    await alive()
  })
  it('when the wrap instructions cannot be saved, and does not leave the page waiting for a wrap', async () => {
    const ws = await s.open(); const seen = heard(ws)
    ws.send('{"type":"wrap-prompt","text":"Say it in one line."}')
    expect(await until(() => seen.find((m) => m.type === 'live.wrap'), 'a failed wrap')).toMatchObject({ state: 'failed', prompt: 'Say it in one line.' })
    ws.close()
    await alive()
  })
  it('when a message is not one at all', async () => {
    const ws = await s.open()
    for (const m of ['null', '7', '"start"', '[]', '{', '']) ws.send(m)
    await wait(100)
    ws.close()
    await alive()
  })
  it('when a frame is malformed: only that page is let go, and what it had said is saved as an ended sounding', async () => {
    const s2 = await serverIn('src/live/server.ts', ['--fixture', 'circling', '--fake-transcriber'], 18_792)
    try {
      const ws = await s2.open(); const seen = heard(ws)
      const closed = new Promise((r) => ws.once('close', r))
      ws.on('error', () => {})
      ws.send('{"type":"start"}')
      await until(() => seen.find((m) => m.type === 'segment.pending'), 'something said')
      rawFrame(ws)
      await closed
      await alive(s2)
      const log = () => { const f = readdirSync(join(s2.dir, 'soundings')).find((n) => n.endsWith('.jsonl')); return f ? readLog(readFileSync(join(s2.dir, 'soundings', f), 'utf8')) : [] }
      await until(() => log().at(-1)?.type === 'sounding.surfaced', 'the sounding, ended')
      expect(log().some((e) => e.type === 'segment.pending')).toBe(true)
    } finally { kill(s2.child) }
  }, 20_000)
})

describe('the always-on server stays up', () => {
  it('when a page it turns away hangs up first', async () => {
    const s = await serverIn('src/serve/server.ts', [], 18_791, { path: LIVE_SOCKET_PATH })
    try {
      for (let i = 0; i < 40; i++) await new Promise<void>((resolve) => {
        const c = connect(18_791, '127.0.0.1', () => {
          c.write(`GET ${LIVE_SOCKET_PATH} HTTP/1.1\r\nHost: x\r\nOrigin: https://elsewhere.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`, () => { c.resetAndDestroy(); resolve() })
        })
        c.on('error', () => {})
      })
      await wait(200)
      ;(await s.open()).close()
      expect(s.child.exitCode, s.stderr()).toBeNull()
    } finally { kill(s.child) }
  }, 20_000)
})
