// Which mark a candidate belongs to: the interpreter says, having been shown the marks; the labels alone decide only where it did not or could not.
import { describe, it, expect } from 'vitest'
import { SoundingSession } from '../src/core/session'
import { encodeLog, readLog } from '../src/core/saved-log'
import type { ConceptCandidate } from '../src/core/types'
import type { InterpretationResult, Interpreter, InterpreterInput } from '../src/interpret/port'
import { DEFAULT_SALIENCE_CONFIG } from '../src/salience/config'
import { ReadingDynamics } from '../src/salience/dynamics'
import { TokenIdentityResolver } from '../src/salience/identity'

const cand = (label: string, mark?: string, strength = 1): ConceptCandidate => ({ label, strength, confidence: 1, source: 'test', segmentId: 's', ...(mark === undefined ? {} : { mark }) })
const fresh = () => new ReadingDynamics(new TokenIdentityResolver(), DEFAULT_SALIENCE_CONFIG)
async function having(...labels: string[]) {
  const d = fresh()
  d.applyPlaced(0, labels.map((l) => cand(l)), labels.map((_, i) => `c${i + 1}`))
  return d
}

describe('placing candidates by what the interpreter said', () => {
  it('a label inside another is a different thing when it says so, and the same when it says so', async () => {
    const zh = await having('圖書館咖啡')
    expect(await zh.place([cand('圖書館', '')], zh.shown())).toEqual(['c2'])
    expect(await zh.place([cand('圖書館', '圖書館咖啡')], zh.shown())).toEqual(['c1'])
    expect(await zh.place([cand('那間咖啡店', '圖書館咖啡')], zh.shown())).toEqual(['c1'])
  })
  it('without its word, or with a mark that was never shown, the labels decide as before', async () => {
    const d = await having('看展覽')
    expect(await d.place([cand('展覽')], d.shown())).toEqual(['c1'])
    expect(await d.place([cand('展覽', '不存在的')], d.shown())).toEqual(['c1'])
  })
  it('the very same label is the same mark, even if called new', async () => {
    const d = await having('Harbor Wall')
    expect(await d.place([cand('harbor wall', '')], d.shown())).toEqual(['c1'])
  })
  it('two new things in one answer stay two, however alike', async () => {
    const d = fresh()
    expect(await d.place([cand('圖書館', ''), cand('圖書館咖啡', '')], d.shown())).toEqual(['c1', 'c2'])
  })
  it('a mark made while it was answering is compared by label, since it was never shown', async () => {
    const d = await having('騎車')
    const shown = d.shown()
    d.applyPlaced(100, [cand('看展覽')], ['c2'])
    expect(await d.place([cand('展覽', '')], shown)).toEqual(['c2'])
    expect(await d.place([cand('展覽', '')], d.shown())).toEqual(['c3'])
  })
  it('a mark renamed, merged or dismissed while it was answering is still found', async () => {
    const d = await having('sorting board', 'sister', 'tide')
    const shown = d.shown()
    d.rename(100, 'c1', 'sounding board')
    d.rename(100, 'c2', 'tide')
    d.dismiss(100, 'c3')
    expect(await d.place([cand('the board', 'sorting board'), cand('sister', 'sister')], shown)).toEqual(['c1', 'c3'])
  })
  it('shows the strongest marks first, without the dismissed ones', async () => {
    const d = fresh()
    d.applyPlaced(0, [cand('a', undefined, 0.2), cand('b', undefined, 0.9), cand('c')], ['c1', 'c2', 'c3'])
    d.dismiss(0, 'c3')
    expect(d.shown().marks.map((m) => m.label)).toEqual(['b', 'a'])
  })
})

describe('the end of a sounding', () => {
  class Scripted implements Interpreter {
    readonly id = 'scripted'; readonly input = 'transcript' as const
    constructor(private readonly answers: ConceptCandidate[][]) {}
    async interpret(_: InterpreterInput): Promise<InterpretationResult> { return { candidates: this.answers.shift() ?? [], costUsd: 0, latencyMs: 0 } }
  }
  const run = async (answers: ConceptCandidate[][]) => {
    const s = new SoundingSession(new Scripted(answers), fresh(), DEFAULT_SALIENCE_CONFIG, 'end')
    s.drop()
    for (let i = 0, n = answers.length; i < n; i++) await s.feedCommitted((i + 1) * 5000, { segmentId: `s${i}`, transcript: 'x', startT: i * 5000, endT: (i + 1) * 5000 })
    await s.surface(answers.length * 5000)
    return s.log.all()
  }
  const board = (log: readonly { type: string }[]) => { const r = log.filter((e) => e.type === 'reading.changed').at(-1) as unknown as { reading: { marks: { label: string }[] } }; return r.reading.marks.map((m) => m.label) }
  const seven = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((l) => cand(`${l}${l}`, '', 0.5))

  it('what was said last can still take a place on a full board', async () => {
    expect(board(await run([seven, [cand('last words', '', 1)]]))).toContain('last words')
  })
  it('but not when it is too weak to', async () => {
    expect(board(await run([seven, [cand('in passing', '', 0.3)]]))).not.toContain('in passing')
  })
  it('reads back from its saved log exactly as it was', async () => {
    const log = await run([seven, [cand('last words', '', 1)]])
    expect(readLog(encodeLog(DEFAULT_SALIENCE_CONFIG, log))).toEqual(log)
  })
})
