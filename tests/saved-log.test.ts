// The saved form of a sounding: only what caused the board is written, and
// reading it back gives the same board, tick for tick.
import { describe, it, expect } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { encodeEvents, encodeLog, readLog } from '../src/core/saved-log'
import type { SoundingEvent } from '../src/core/events'
import { SoundingSession } from '../src/core/session'
import { ReadingDynamics } from '../src/salience/dynamics'
import { DEFAULT_SALIENCE_CONFIG } from '../src/salience/config'
import { TokenIdentityResolver, type IdentityResolver } from '../src/salience/identity'
import type { Interpreter } from '../src/interpret/port'
import { createReplay } from '../src/replay/runner'
import { FIXTURES } from '../src/replay/fixtures/index'
import { fileKeeper, isBeingWritten } from '../src/live/file-keeper'
import { listEarlier, removeEarlier } from '../src/live/earlier'
import { memoryBacking, storeKeeper, storeOver } from '../src/own/store'

const config = { ...DEFAULT_SALIENCE_CONFIG }
const dropped: SoundingEvent = { type: 'sounding.dropped', t: 0, soundingId: 's' }
const said = (t: number, transcript: string): SoundingEvent => ({ type: 'segment.committed', t, segmentId: `s${t}`, transcript, startT: 0, endT: t })
const pending = (t: number, text: string): SoundingEvent => ({ type: 'segment.pending', t, text })

/** A small seeded generator, so a failure can be run again. */
function rng(seed: number) {
  let s = seed
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32 }
}

describe('reading a saved sounding back', () => {
  it.each(FIXTURES.map((f) => [f.name, f] as const))('gives the %s fixture its readings again, exactly', async (_n, f) => {
    const { session, runner } = createReplay(f)
    await runner.runToEnd()
    const text = encodeLog({ ...DEFAULT_SALIENCE_CONFIG, ...f.configOverrides }, session.log.all())
    expect(text).not.toContain('reading.changed')
    expect(readLog(text)).toEqual(session.log.all())
  })

  it('does so through dismissals, restores, renames, merges, crowding and late answers', async () => {
    const words = ['sister', 'offer', 'harbor', 'salary', 'commute', 'garden', 'piano', 'visa', 'winter', 'dentist', '薪水', '騎車', 'boat house']
    const kinds = new Set<string>()
    for (let seed = 1; seed <= 25; seed++) {
      const r = rng(seed)
      const pick = () => words[Math.floor(r() * words.length)]
      const interpreter: Interpreter = {
        id: 'random', input: 'transcript',
        interpret: async (input) => {
          for (let i = Math.floor(r() * 4); i > 0; i--) await Promise.resolve()
          return { candidates: Array.from({ length: Math.floor(r() * 6) }, () => ({ label: pick(), strength: r(), confidence: r(), source: 'random', segmentId: input.segmentId })), costUsd: 0.001, latencyMs: 5 }
        },
      }
      const s = new SoundingSession(interpreter, new ReadingDynamics(new TokenIdentityResolver(), config), config, `seed-${seed}`)
      s.drop()
      const waiting: Promise<unknown>[] = []
      let t = 0
      for (let i = 0; i < 150; i++) {
        t += Math.floor(r() * 900)
        const id = `c${1 + Math.floor(r() * 12)}`
        const what = r()
        if (what < 0.4) waiting.push(s.feedPending(t, `${pick()} ${pick()}`))
        else if (what < 0.7) waiting.push(s.feedCommitted(t, { segmentId: `s${i}`, transcript: pick(), startT: 0, endT: t }))
        else if (what < 0.78) waiting.push(s.dismissMark(t, id))
        else if (what < 0.84) waiting.push(s.restoreMark(t, id))
        else if (what < 0.95) waiting.push(s.renameMark(t, id, r() < 0.5 ? pick() : `new ${i}`))
        else waiting.push(s.setFollow(t, id, 'x'))
        if (r() < 0.5) await Promise.all(waiting.splice(0))
      }
      await Promise.all(waiting)
      await s.surface(t + 7000)
      for (const e of s.log.all()) if (e.type === 'reading.changed') for (const tr of e.transitions) kinds.add(tr.kind)
      expect(readLog(encodeLog(config, s.log.all())), `seed ${seed}`).toEqual(s.log.all())
    }
    expect([...kinds].sort()).toEqual(['appeared', 'dismissed', 'displaced', 'merged', 'nudged', 'renamed', 'restored'])
  })

  it('uses the settings the sounding ran with, not today\'s', async () => {
    const small = { ...config, capacity: 1 }
    const candidates = ['sister', 'offer'].map((label) => ({ label, strength: 1, confidence: 1, source: 'x', segmentId: 's' }))
    const events: SoundingEvent[] = [dropped, { type: 'candidates.emitted', t: 100, segmentId: 's', source: 'x', candidates, conceptIds: ['c1', 'c2'], costUsd: 0, latencyMs: 0 }, { type: 'sounding.surfaced', t: 300 }]
    const marks = (c: typeof config) => { const last = readLog(encodeLog(c, events)).filter((e) => e.type === 'reading.changed').at(-1); return last?.type === 'reading.changed' ? last.reading.marks.length : -1 }
    expect([marks(small), marks(config)]).toEqual([1, 2])
  })

  it('keeps what the model answered when it could not be matched, and applies none of it', async () => {
    let calls = 0
    const breaks: IdentityResolver = { resolve: async () => { if (++calls === 2) throw new Error('no embeddings'); return null } }
    const interpreter: Interpreter = { id: 'x', input: 'transcript', interpret: async () => ({ candidates: ['a', 'b'].map((label) => ({ label, strength: 1, confidence: 1, source: 'x', segmentId: 's' })), costUsd: 0, latencyMs: 0 }) }
    const s = new SoundingSession(interpreter, new ReadingDynamics(breaks, config), config, 'x')
    s.drop()
    await expect(s.feedCommitted(1000, { segmentId: 's', transcript: 'a b', startT: 0, endT: 1000 })).rejects.toThrow('no embeddings')
    await s.surface(2000)
    expect(s.log.all().find((e) => e.type === 'candidates.emitted')).not.toHaveProperty('conceptIds')
    expect(readLog(encodeLog(config, s.log.all()))).toEqual(s.log.all())
  })

  it('reads logs from before, which hold their readings, as they are', () => {
    const old: SoundingEvent[] = [dropped, { type: 'reading.changed', t: 100, transitions: [], reading: { t: 100, slack: false, marks: [{ conceptId: 'c1', label: 'sister', prominence: 1, weight: 0.5 }] } }, { type: 'sounding.surfaced', t: 200 }]
    expect(readLog(old.map((e) => JSON.stringify(e)).join('\n'))).toEqual(old)
  })

  it('drops a last line cut off mid-write, but not a broken one in the middle', () => {
    const text = encodeLog(config, [dropped, said(50, 'the offer')])
    expect(readLog(text + '{"type":"segment.pen').map((e) => e.type)).toEqual(['sounding.dropped', 'segment.committed'])
    expect(() => readLog(text + 'broken\n' + encodeEvents([said(90, 'more')]))).toThrow(/line 4: invalid JSON/)
  })

  it('says so when the format or its settings are not ones it knows, and does not mind settings added later', () => {
    const head = (h: object) => JSON.stringify({ type: 'log.format', ...h }) + '\n' + encodeEvents([dropped])
    expect(() => readLog(head({ v: 3, config }))).toThrow(/log format 3/)
    expect(() => readLog(head({ v: 2, config: { ...config, tickMs: 0 } }))).toThrow(/tickMs/)
    expect(() => readLog(head({ v: 2, config: { ...config, halfLifeMs: undefined } }))).toThrow(/halfLifeMs/)
    const { similarityThreshold: _gone, ...fewer } = config
    expect(readLog(head({ v: 2, config: fewer }))).toEqual([dropped])
  })
})

describe('keeping a sounding on disk as it goes', () => {
  const NAME = 'live-20261222-101500.recurrence'
  const file = `${NAME}.jsonl`

  it('has every line on disk at once, is not an earlier sounding until it ends, and ends as the whole log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sounding-keep-'))
    const k = fileKeeper(NAME, dir)
    const events = [dropped, said(4000, 'the offer')]
    k.append(events, () => encodeLog(config, events))
    k.append([pending(5000, 'my sister')], () => { throw new Error('only the first write needs it all') })
    expect(readLog(readFileSync(join(dir, file), 'utf8')).filter((e) => e.type !== 'reading.changed')).toHaveLength(3)
    expect([isBeingWritten(file), listEarlier(dir), removeEarlier(file, dir, join(dir, 'trash'))]).toEqual([true, [], false])
    const all = encodeLog(config, [...events, pending(5000, 'my sister')])
    expect(k.finish(all)).toBe(join(dir, file))
    expect(readFileSync(join(dir, file), 'utf8')).toBe(all)
    expect(listEarlier(dir).map((i) => i.name)).toEqual([file])
  })

  it('still keeps the whole log at the end when it could not be written on the way', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sounding-keep-'))
    writeFileSync(join(dir, file), 'something else')
    const k = fileKeeper(NAME, dir)
    expect(() => k.append([dropped], () => 'x')).toThrow(/EEXIST/)
    expect(readFileSync(join(dir, file), 'utf8')).toBe('something else')
    k.append([dropped], () => 'x') // given up on until the end, quietly
    k.finish(encodeLog(config, [dropped]))
    expect(readLog(readFileSync(join(dir, file), 'utf8'))).toEqual([dropped])
  })

  it('survives the server being killed mid-sounding', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sounding-kill-'))
    const root = process.cwd()
    const child = spawn(join(root, 'node_modules/.bin/tsx'), [join(root, 'src/live/server.ts'), '--fixture', 'circling', '--fake-transcriber', '--speed', '1', '-i', 'recurrence', '--headless'], { cwd: dir, stdio: 'ignore', detached: true })
    try {
      const { readdirSync } = await import('node:fs')
      const path = () => { const d = join(dir, 'soundings'); const n = existsSync(d) ? readdirSync(d).find((f) => f.endsWith('.jsonl')) : undefined; return n && join(d, n) }
      const lines = () => { const p = path(); return p ? readFileSync(p, 'utf8').split('\n').length : 0 }
      for (let i = 0; i < 200 && lines() < 6; i++) await new Promise((r) => setTimeout(r, 50))
      process.kill(-child.pid!, 'SIGKILL')
      const events = readLog(readFileSync(path()!, 'utf8'))
      expect(events[0].type).toBe('sounding.dropped')
      expect(events.some((e) => e.type === 'segment.pending')).toBe(true)
      expect(events.some((e) => e.type === 'reading.changed')).toBe(true)
      expect(events.at(-1)!.type).not.toBe('sounding.surfaced')
    } finally { try { process.kill(-child.pid!, 'SIGKILL') } catch { /* already gone */ } }
  }, 20_000)
})

describe('keeping a sounding in the browser as it goes', () => {
  const id = 'live-20261222-101500.claude'
  it('writes the log so far whenever something settles, and the whole of it at the end, in order', async () => {
    const back = memoryBacking()
    const slow = { ...back, write: async (k: Parameters<typeof back.write>[0]) => { await new Promise((r) => setTimeout(r, k.jsonl.includes('surfaced') ? 0 : 20)); await back.write(k) } }
    const store = storeOver(slow)
    const k = storeKeeper(store, id)
    await k.append([pending(100, 'my')], () => 'not yet')
    expect(await store.list()).toEqual([])
    await k.append([said(4000, 'my sister')], () => encodeLog(config, [dropped, said(4000, 'my sister')]))
    expect((await store.list())[0]).toMatchObject({ name: `${id}.jsonl`, said: true })
    void k.append([said(8000, 'again')], () => encodeLog(config, [dropped, said(8000, 'again')]))
    expect(await k.finish(encodeLog(config, [dropped, said(8000, 'again'), { type: 'sounding.surfaced', t: 9000 }]))).toBe(`${id}.jsonl`)
    expect((await store.get(`${id}.jsonl`))!.events.at(-1)!.type).toBe('sounding.surfaced')
  })
})
