import { describe, it, expect } from 'vitest'
import { labelWords, newWords, tokenize } from '../src/core/text'
import { heardWords } from '../src/live/heard-words'
import { Segmenter } from '../src/live/segmenter'
import { ReadingDynamics } from '../src/salience/dynamics'
import { DEFAULT_SALIENCE_CONFIG } from '../src/salience/config'
import { TokenIdentityResolver } from '../src/salience/identity'

async function showing(...labels: string[]): Promise<ReadingDynamics> {
  const d = new ReadingDynamics(new TokenIdentityResolver(), DEFAULT_SALIENCE_CONFIG)
  await d.applyCandidates(0, labels.map((label) => ({ label, strength: 1, confidence: 1, source: 'test', segmentId: 's' })))
  d.tick(100)
  return d
}

/** What each interim nudges, as the live engine feeds them. */
function nudges(d: ReadingDynamics, interims: string[]): string[][] {
  const s = new Segmenter()
  return interims.map((text, i) => {
    const { pendingDelta, said } = s.onInterim(i * 100, text)
    return pendingDelta ? d.matching(pendingDelta, said) : []
  })
}

describe('words in Chinese and Japanese', () => {
  it('finds the words in a phrase without spaces, and leaves out the empty ones', () => {
    expect(tokenize('我們可以去看展覽')).toEqual(['展覽'])
    expect(tokenize('这个技术细节')).toEqual(['技术', '细节'])
    expect(tokenize('東京で音楽を聴く')).toEqual(expect.arrayContaining(['東京', '音楽']))
  })
  it('separates English from the Chinese it touches', () => {
    expect(tokenize('我開發了一個APP上線')).toEqual(['開發', 'app', '上線'])
  })
  it('knows a label with no longer word in it by all of its characters', () => {
    expect(labelWords('我爸')).toEqual(['我爸'])
    expect(labelWords('看展覽')).toEqual(['展覽'])
    expect(labelWords('the')).toEqual([])
  })
  it('new words are the ones there are more of', () => {
    expect(newWords({ before: '我喜歡展覽', now: '我喜歡展覽跟音樂會' })).toEqual(['音樂會'])
    expect(newWords({ before: '展覽', now: '展覽展覽' })).toEqual(['展覽'])
  })
})

describe('the fast loop in Chinese', () => {
  it('a mark is nudged when a word of its label is said', async () => {
    const d = await showing('看展覽', '音樂會')
    expect(nudges(d, ['後來我們去看一些展覽'])).toEqual([['c1']])
  })
  it('once each time it is said, not again as the phrase grows or is revised', async () => {
    const d = await showing('展覽')
    expect(nudges(d, ['我想看展', '我想看展覽', '我想看展覽然後', '我今天想看展覽 然後騎車', '我今天想看展覽 然後騎車再看展覽'])).toEqual([[], ['c1'], [], [], ['c1']])
  })
  it('an English name inside Chinese counts once too', async () => {
    const d = await showing('sounding board')
    expect(nudges(d, ['它叫做sounding', '它叫做sounding board', '它叫做sounding board有點像'])).toEqual([['c1'], ['c1'], []])
  })
  it('a new utterance starts again', async () => {
    const d = await showing('展覽')
    const s = new Segmenter()
    s.onInterim(0, '看展覽')
    s.onFinal(100, '看展覽')
    const { pendingDelta, said } = s.onInterim(200, '展覽很好')
    expect(d.matching(pendingDelta, said)).toEqual(['c1'])
  })
  it('台 and 臺 are one character, and common words nudge nothing', async () => {
    const d = await showing('台灣教育', '一群可以講話的人')
    expect(d.matching('可能給臺灣')).toEqual(['c1'])
    expect(d.matching('我們可以')).toEqual([])
  })
  it('the words sent to the dots are only the new ones', () => {
    expect(heardWords('我想看展覽', { before: '我想看', now: '我想看展覽' })).toEqual(['展覽'])
    expect(heardWords('我想看展覽的', { before: '我想看展覽', now: '我想看展覽的' })).toEqual([])
  })
})
