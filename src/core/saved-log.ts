// A sounding as it is kept: what caused the board, not the board itself.
//
// The first line names the format and the salience settings; the rest are the
// log's events, without `reading.changed`. Those come ten a second and were
// over 90% of a saved log, and every one of them follows from the other
// events, so they are worked out again when the log is read. What a model or a
// word match decided (which concept a candidate belongs to, which marks a word
// nudged) is written down, never decided again: a later, better matcher must
// not change what an old sounding showed.
//
// Logs from before this (no format line) hold their readings and are read as
// they are. If the arithmetic in ReadingDynamics ever changes, raise
// LOG_VERSION and keep the old arithmetic for the old version.
import { EventLog, type SoundingEvent } from './events'
import { ReadingDynamics } from '../salience/dynamics'
import type { SalienceConfig } from '../salience/config'

export const LOG_VERSION = 2
const FORMAT = 'log.format'
/** The settings the readings are worked out with. Only these are asked for, so a setting added later leaves older logs readable. */
const NEEDED = ['capacity', 'halfLifeMs', 'confidenceFloor', 'hysteresisMargin', 'hysteresisTicks', 'tickMs', 'nudgeFactor', 'slackAfterMs'] as const satisfies ReadonlyArray<keyof SalienceConfig>

/** Events as lines, each ending in a newline, the readings left out. */
export function encodeEvents(events: readonly SoundingEvent[]): string {
  let out = ''
  for (const e of events) if (e.type !== 'reading.changed') out += JSON.stringify(e) + '\n'
  return out
}

export function encodeLog(config: SalienceConfig, events: readonly SoundingEvent[]): string {
  return JSON.stringify({ type: FORMAT, v: LOG_VERSION, config }) + '\n' + encodeEvents(events)
}

/** The format line, or null when the text does not start with one (a log from before there was one). */
function headerOf(line: string): { v: unknown; config: unknown } | null {
  try {
    const h = JSON.parse(line) as { type?: unknown; v?: unknown; config?: unknown } | null
    return h && h.type === FORMAT ? { v: h.v, config: h.config } : null
  } catch { return null }
}

function configOf(v: unknown): SalienceConfig {
  const c = v as Record<string, unknown> | null
  for (const k of NEEDED) {
    if (typeof c?.[k] !== 'number' || !Number.isFinite(c[k])) throw new Error(`line 1: missing or invalid config.${k}`)
  }
  if ((c!.tickMs as number) <= 0) throw new Error('line 1: missing or invalid config.tickMs')
  return c as unknown as SalienceConfig
}

/** Every event of a saved sounding, its readings included, whichever format it was saved in. Throws when it cannot be read. */
export function readLog(text: string): readonly SoundingEvent[] {
  const nl = text.indexOf('\n')
  const header = headerOf(nl < 0 ? text : text.slice(0, nl))
  if (!header) return EventLog.fromJsonl(text).all()
  if (header.v !== LOG_VERSION) throw new Error(`line 1: log format ${JSON.stringify(header.v)} is not one this version reads`)
  // Every whole line ends in a newline: anything after the last one was cut off mid-write. The format line is
  // blanked, not removed, so errors name the right line.
  return withReadings(configOf(header.config), EventLog.fromJsonl(nl < 0 ? '' : text.slice(nl, text.lastIndexOf('\n') + 1)).all())
}

/** Puts back the readings between the causes, exactly as the session made them (see SoundingSession.advanceNow). */
export function withReadings(config: SalienceConfig, causes: readonly SoundingEvent[]): SoundingEvent[] {
  const dynamics = new ReadingDynamics({ resolve: () => { throw new Error('a saved sounding is never matched again') } }, config)
  const out: SoundingEvent[] = []
  let lastTick = 0
  for (const e of causes) {
    if (e.type === 'reading.changed') continue
    while (lastTick + config.tickMs <= e.t) {
      lastTick += config.tickMs
      out.push({ type: 'reading.changed', t: lastTick, ...dynamics.tick(lastTick) })
    }
    out.push(e)
    if (e.type === 'segment.pending') dynamics.nudgeMarks(e.t, e.nudged ?? [])
    else if (e.type === 'candidates.emitted') { if (e.conceptIds) dynamics.applyPlaced(e.t, e.candidates, e.conceptIds) }
    else if (e.type === 'mark.dismissed') dynamics.dismiss(e.t, e.conceptId)
    else if (e.type === 'mark.restored') dynamics.restore(e.t, e.conceptId)
    else if (e.type === 'mark.renamed') dynamics.rename(e.t, e.conceptId, e.to, e.mergedInto)
  }
  return out
}
