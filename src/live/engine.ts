// One live sounding. Owns the session, the transcriber, the ring buffer and
// the segmenter; forwards every log event to `send`; hands the log to its
// `keeper` as it grows. No disk and no provider here: the server (live-sounding.ts) and the
// page (src/own) each bring their interpreter, their identity resolver and
// their way of keeping the log.
import { SoundingSession } from '../core/session'
import type { SoundingEvent } from '../core/events'
import { encodeLog } from '../core/saved-log'
import type { Ms } from '../core/types'
import { ReadingDynamics } from '../salience/dynamics'
import { DEFAULT_SALIENCE_CONFIG, type SalienceConfig } from '../salience/config'
import { summarizeCounters } from '../replay/counters'
import type { Interpreter } from '../interpret/port'
import { Segmenter } from './segmenter'
import { PcmRing, toWav } from './pcm-ring'
import { heardWords } from './heard-words'
import type { Transcriber } from './transcriber'
import type { Clock } from './clock'
import type { EarlierItem } from './earlier-core'
import type { Setup } from './setup'
import type { IdentityResolver } from '../salience/identity'

export type LiveMessage =
  | SoundingEvent
  | { type: 'live.heard'; t: Ms; words: string[]; /** the utterance so far, as the transcriber has it now */ text: string; /** counts utterances: a new number starts a new line */ line: number }
  | { type: 'live.status'; state: string; message?: string }
  // The wrap after a sounding ends. `writing` is sent before the `stopped` status, so the page knows to keep
  // the socket open for it; `done` carries the instructions it was written from, for the page's editor.
  | { type: 'live.wrap'; state: 'writing' }
  | { type: 'live.wrap'; state: 'done'; text: string; prompt: string; isDefaultPrompt: boolean }
  | { type: 'live.wrap'; state: 'failed'; message: string; prompt: string; isDefaultPrompt: boolean }
  // Earlier soundings: the list, one opened again (its wrap follows as a `live.wrap`), and the answer to a removal.
  | { type: 'live.earlier'; items: EarlierItem[] }
  | { type: 'live.opened'; name: string; events: SoundingEvent[]; said: boolean }
  | { type: 'live.removed'; name: string; ok: boolean }
  // What the server is set up with, when the page asks.
  | { type: 'live.setup'; setup: Setup }

/** Keeps one sounding's log, as it grows and when it ends. */
export interface LogKeeper {
  /**
   * What was just added, from the first thing said onwards (a sounding where
   * nothing was said is only kept if it is ended properly). `soFar` is the
   * whole log up to here, as saved text. A failure loses nothing yet: `finish`
   * still gets everything.
   */
  append(added: readonly SoundingEvent[], soFar: () => string): void | Promise<void>
  /** The whole log, ended. Resolves to where it was kept (a path, or its name). */
  finish(all: string): string | Promise<string>
}

export interface EngineOptions {
  interpreter: Interpreter
  /** Decides whether a candidate is a concept already on the board. */
  identity: IdentityResolver
  keeper: LogKeeper
  transcriber: Transcriber
  clock: Clock
  send: (m: LiveMessage) => void
  soundingId: string
  /** Context text brought before talking, applied right after drop, before the first commit. */
  context?: string
}

export class SoundingEngine {
  private readonly session: SoundingSession
  private readonly ring = new PcmRing()
  private readonly segmenter: Segmenter
  private readonly config: SalienceConfig = { ...DEFAULT_SALIENCE_CONFIG }
  private sent = 0
  /** Something was said, so the log is worth keeping from here on even if the sounding never ends properly. */
  private heard = false
  private keepFailed = false
  private stopClock: (() => void) | null = null
  private stopIdle: (() => void) | null = null
  /** The utterance being heard, counted from 0; a final closes it. */
  private line = 0
  private stopped = false
  /**
   * Separate from `stopped`: onInterim/onFinal must keep running through
   * `transcriber.end()`'s drain window (up to 3s), because that's exactly
   * when the transcriber delivers the owed trailing final. Only set once
   * `end()` has resolved and there is nothing left to arrive.
   */
  private callbacksClosed = false
  private stopPromise: Promise<{ logPath: string; summary: string }> | null = null
  /** conceptId -> label, kept current from every reading.changed forwarded by flush(); backs follow(). */
  private readonly labels = new Map<string, string>()

  constructor(private readonly opts: EngineOptions) {
    // Rough interim text is only for show: the clock never cuts a segment out of it, and the transcriber's own finals do all the cutting.
    this.segmenter = new Segmenter(opts.transcriber.roughInterims ? { maxSegmentMs: Infinity } : {})
    const interpreter = opts.interpreter
    const config = this.config
    const dynamics = new ReadingDynamics(opts.identity, config)
    // This slice runs behind the session's op queue, not at commit time: op A
    // is no longer stuck behind a prior interpreter call, but it can still
    // wait behind a prior op B's applyCandidates (the embedding call), and
    // wall-clock time (and the ring's write head) moves on while it waits its
    // turn. The ring only holds a 30s window, so the queue delay from
    // segment.endT to when this actually executes must stay under ~22s (30s
    // window minus ~8s max segment length) or the requested window has
    // partly or fully rolled off and slice() returns a truncated (or empty)
    // clip.
    const audioSource = interpreter.input === 'audio'
      ? async (seg: { segmentId: string; startT: Ms; endT: Ms }) => ({
          kind: 'audio' as const, segmentId: seg.segmentId, mimeType: 'audio/wav',
          data: toWav(this.ring.slice(seg.endT - 30_000, seg.endT)), startT: seg.startT, endT: seg.endT,
        })
      : undefined
    this.session = new SoundingSession(interpreter, dynamics, config, opts.soundingId, audioSource)
  }

  async start(): Promise<void> {
    const { clock, transcriber, context } = this.opts
    clock.start()
    this.session.drop()
    // Right after drop, before connecting: so context.brought is the first
    // event after sounding.dropped, and the context hint is in place before
    // any audio (and thus any commit) can reach the interpreter.
    if (context) await this.run(() => this.session.setContext(clock.now(), context))
    this.flush()
    await transcriber.connect({
      onInterim: (text) => void this.onInterim(text),
      onFinal: (text) => void this.onFinal(text),
      onStatus: (state, message) => this.opts.send({ type: 'live.status', state, message }),
    })
    // stop() may have raced us and already fired while connect() was in
    // flight; don't register timers or leave the transcriber connected.
    if (this.stopped) {
      try { await transcriber.end() } catch { /* already stopping; nothing to report to */ }
      return
    }
    this.stopClock = clock.every(100, () => void this.run(() => this.session.advanceTo(clock.now())))
    this.stopIdle = clock.every(1000, () => void this.onIdle())
  }

  pushAudio(pcm: Int16Array): void {
    if (this.stopped) return
    this.ring.push(pcm, this.opts.clock.now())
    this.opts.transcriber.sendAudio(pcm)
  }

  /** Update the context hint mid-session. Ignored once callbacks are closed (nothing left to hint). */
  async setContext(text: string): Promise<void> {
    if (this.callbacksClosed) return
    await this.run(() => this.session.setContext(this.opts.clock.now(), text))
  }

  /**
   * Follow a concept by id (or let go with null). Looks the id up in the
   * labels this sounding has seen; an id that isn't known (or null) resolves
   * to letting go — the caller can tell an explicit let-go (conceptId was
   * already null) apart from an unknown id (conceptId was non-null but the
   * label came back null) and warn only for the latter.
   */
  async follow(conceptId: string | null): Promise<{ label: string | null }> {
    if (this.callbacksClosed) return { label: null }
    const label = conceptId ? (this.labels.get(conceptId) ?? null) : null
    const resolvedId = label !== null ? conceptId : null
    await this.run(() => this.session.setFollow(this.opts.clock.now(), resolvedId, label))
    return { label }
  }

  /** The speaker dismisses a mark as wrong. Resolves to its label, or null for an id this sounding doesn't have live. */
  async dismiss(conceptId: string): Promise<string | null> {
    if (this.callbacksClosed) return null
    let label: string | null = null
    await this.run(async () => { label = await this.session.dismissMark(this.opts.clock.now(), conceptId) })
    return label
  }

  /** Undo of dismiss. */
  async restore(conceptId: string): Promise<string | null> {
    if (this.callbacksClosed) return null
    let label: string | null = null
    await this.run(async () => { label = await this.session.restoreMark(this.opts.clock.now(), conceptId) })
    return label
  }

  /** The speaker corrects a mark's label; the corrected spelling also goes to the transcriber when it can take it. */
  async rename(conceptId: string, label: string): Promise<{ from: string; to: string; mergedInto: string | null } | null> {
    if (this.callbacksClosed) return null
    let result: { from: string; to: string; mergedInto: string | null } | null = null
    await this.run(async () => { result = await this.session.renameMark(this.opts.clock.now(), conceptId, label) })
    const r = result as { from: string; to: string; mergedInto: string | null } | null
    if (r) this.opts.transcriber.addVocabulary?.([r.to])
    return r
  }

  /** The sounding's log so far; complete once stop() has resolved. */
  events(): readonly SoundingEvent[] {
    return this.session.log.all()
  }

  /** Idempotent: a second call (e.g. an explicit stop racing ws close) returns the same result. */
  stop(): Promise<{ logPath: string; summary: string }> {
    if (!this.stopPromise) this.stopPromise = this.doStop()
    return this.stopPromise
  }

  private async doStop(): Promise<{ logPath: string; summary: string }> {
    this.stopped = true
    this.stopClock?.(); this.stopIdle?.()
    try {
      // While this is in flight, the transcriber may dispatch the drained
      // trailing final (and further interims) through onInterim/onFinal —
      // those must still run, so callbacksClosed is not set yet.
      await this.opts.transcriber.end()
    } catch (e) {
      // Still persist whatever the session captured even if the transcriber
      // can't be torn down cleanly.
      this.opts.send({ type: 'live.status', state: 'error', message: e instanceof Error ? e.message : String(e) })
    }
    // Nothing more will arrive now: close the callbacks before surfacing.
    // Any commit that onFinal/onInterim triggered above is guaranteed to
    // finish before this surface op runs — not because its op is already
    // ahead of surface's in the queue (the interpreter call it's waiting on
    // runs outside the queue, so at the moment we get here it may not even
    // be enqueued yet), but because session.surface() tracks every in-flight
    // feedCommitted and awaits them all before it enqueues its own op.
    // run()'s flush() after this call then sends every event the drained
    // final produced, in order, before we read the log to write it.
    this.callbacksClosed = true
    await this.run(() => this.session.surface(this.opts.clock.now()))
    const logPath = await this.opts.keeper.finish(encodeLog(this.config, this.session.log.all()))
    const c = summarizeCounters(this.session.log.all())
    const summary = `${c.callCount} interpretation calls · $${c.totalCostUsd.toFixed(4)} · mean ${Math.round(c.meanLatencyMs)}ms · max ${Math.round(c.maxLatencyMs)}ms`
    return { logPath, summary }
  }

  private async onInterim(text: string): Promise<void> {
    if (this.callbacksClosed) return
    const t = this.opts.clock.now()
    const { pendingDelta, said, commit } = this.segmenter.onInterim(t, text)
    // Enqueue every op this callback produces in the same synchronous turn,
    // before awaiting anything: the session queue orders by enqueue time and
    // the log requires monotonic timestamps, so awaiting feedPending before
    // enqueueing feedCommitted lets later-stamped ticks (or the next
    // pending/commit) slip into the queue ahead of this commit's op A — which
    // then throws when it finally lands with an earlier timestamp than what
    // the log already has.
    const ops: Promise<void>[] = []
    if (pendingDelta) {
      this.opts.send({ type: 'live.heard', t, words: heardWords(pendingDelta, said), text: text.trim(), line: this.line })
      ops.push(this.run(() => this.session.feedPending(t, pendingDelta, said)))
    }
    if (commit) ops.push(this.run(() => this.session.feedCommitted(commit.endT, commit)))
    await Promise.all(ops)
  }

  private async onFinal(text: string): Promise<void> {
    if (this.callbacksClosed) return
    const { commit } = this.segmenter.onFinal(this.opts.clock.now(), text)
    this.line++
    if (commit) await this.run(() => this.session.feedCommitted(commit.endT, commit))
  }

  private async onIdle(): Promise<void> {
    if (this.stopped) return
    const { commit } = this.segmenter.onIdle(this.opts.clock.now())
    if (commit) await this.run(() => this.session.feedCommitted(commit.endT, commit))
  }

  /** Run a session op, then forward whatever it appended. Errors go to the client as status, never crash. */
  private async run(op: () => Promise<void>): Promise<void> {
    try { await op() } catch (e) { this.opts.send({ type: 'live.status', state: 'error', message: e instanceof Error ? e.message : String(e) }) }
    this.flush()
  }

  private flush(): void {
    const all = this.session.log.all()
    const added = all.slice(this.sent).filter((e) => e.type !== 'reading.changed')
    while (this.sent < all.length) {
      const e = all[this.sent++]
      if (e.type === 'reading.changed') for (const mark of e.reading.marks) this.labels.set(mark.conceptId, mark.label)
      this.opts.send(e)
    }
    this.heard ||= added.some((e) => e.type === 'segment.pending' || e.type === 'segment.committed')
    if (this.heard && added.length) void this.keep(added)
  }

  /** Keeping as it goes must never end a sounding: a failure is said once, and the whole log is still kept at the end. */
  private async keep(added: readonly SoundingEvent[]): Promise<void> {
    try { await this.opts.keeper.append(added, () => encodeLog(this.config, this.session.log.all())) } catch (e) {
      if (this.keepFailed) return
      this.keepFailed = true
      this.opts.send({ type: 'live.status', state: 'warning', message: `not saved while it runs, only when it ends: ${e instanceof Error ? e.message : String(e)}` })
    }
  }
}
