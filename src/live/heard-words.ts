// The words just heard, in the form they were spoken: content words only.
// Uses the engine's single tokenizer so "what counts as a word" agrees with
// the fast loop.
import { contentWords, hasUnspaced, newWords, type Said } from '../core/text'

/** `said` matters for Chinese and Japanese, where `delta` repeats the whole phrase each time it grows (see `Segmenter`). */
export function heardWords(delta: string, said: Said = { before: '', now: delta }): string[] {
  return hasUnspaced(delta) ? newWords(said) : contentWords(delta).map((w) => w.raw)
}
