// Turns Transcribe Live's interim/final stream into the engine's two loops.
// Interims are cumulative per utterance and revise earlier words; finals only
// arrive on pauses, so continuous talk is cut on a clock as well.
import { countWords, hasUnspaced, textAfter, type Said } from '../core/text'
import type { Ms } from '../core/types'

export interface LiveSegment { segmentId: string; transcript: string; startT: Ms; endT: Ms }
export interface SegmenterOptions { maxSegmentMs?: number; minSegmentWords?: number }

const words = (s: string) => s.trim().split(/\s+/).filter((w) => w.length > 0)

export class Segmenter {
  private readonly maxSegmentMs: number
  private readonly minSegmentWords: number
  private lastInterim = ''
  private committedPrefix = ''  // words of the current utterance already committed
  private lastCommitT: Ms = 0
  private seq = 0

  constructor(opts: SegmenterOptions = {}) {
    this.maxSegmentMs = opts.maxSegmentMs ?? 8000
    this.minSegmentWords = opts.minSegmentWords ?? 4
  }

  /** `pendingDelta` goes by spaces, so an unspaced phrase (Chinese, Japanese) is all in it whenever it grows; `said` tells what is new. */
  onInterim(t: Ms, text: string): { pendingDelta: string; said: Said; commit: LiveSegment | null } {
    const said = { before: this.lastInterim, now: text }
    const prev = words(this.lastInterim)
    const next = words(text)
    let i = 0
    while (i < prev.length && i < next.length && prev[i] === next[i]) i++
    const pendingDelta = next.slice(i).join(' ')
    this.lastInterim = text
    return { pendingDelta, said, commit: this.maybeCut(t) }
  }

  onIdle(t: Ms): { commit: LiveSegment | null } {
    return { commit: this.maybeCut(t) }
  }

  onFinal(t: Ms, text: string): { commit: LiveSegment | null } {
    const remainder = this.tailAfterCommitted(text)
    let commit: LiveSegment | null = null
    if (remainder) commit = this.emit(t, remainder)
    this.lastInterim = ''
    this.committedPrefix = ''
    this.lastCommitT = t
    return { commit }
  }

  private maybeCut(t: Ms): LiveSegment | null {
    if (t - this.lastCommitT < this.maxSegmentMs) return null
    const tail = this.tailAfterCommitted(this.lastInterim)
    if (countWords(tail) < this.minSegmentWords) return null
    const seg = this.emit(t, tail)
    this.committedPrefix = this.lastInterim
    return seg
  }

  /** What `text` has after the committed prefix: by word count, since finals may re-punctuate, or by likeness where words have no spaces. */
  private tailAfterCommitted(text: string): string {
    if (this.committedPrefix && (hasUnspaced(text) || hasUnspaced(this.committedPrefix))) return textAfter(this.committedPrefix, text)
    const n = words(this.committedPrefix).length
    return words(text).slice(n).join(' ')
  }

  private emit(t: Ms, transcript: string): LiveSegment {
    this.seq += 1
    const seg = { segmentId: `live-${this.seq}`, transcript, startT: this.lastCommitT, endT: t }
    this.lastCommitT = t
    return seg
  }
}
