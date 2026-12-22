// Shared tokenization. Everything downstream (recurrence counting, token
// identity, fast-loop nudges) must agree on what a "word" is, so this is
// the single definition.

export const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'so', 'of', 'to', 'in',
  'on', 'at', 'for', 'with', 'about', 'as', 'is', 'are', 'was', 'were', 'be',
  'been', 'being', 'am', 'it', 'its', 'this', 'that', 'these', 'those', 'i',
  'im', 'me', 'my', 'we', 'our', 'you', 'your', 'he', 'him', 'his', 'she',
  'her', 'hers', 'they', 'them', 'their', 'what', 'which', 'who', 'when',
  'where', 'why', 'how', 'not', 'no', 'yes', 'do', 'does', 'did', 'have',
  'has', 'had', 'will', 'would', 'can', 'could', 'should', 'just', 'like',
  'really', 'actually', 'maybe', 'know', 'think', 'mean', 'get', 'got',
  'going', 'go', 'thing', 'things', 'lot', 'bit', 'well', 'okay', 'ok',
  'um', 'uh', 'yeah', 'right', 'dont', 'cant', 'thats', 'there', 'here',
  'because', 'from', 'into', 'over', 'again', 'still', 'very', 'too', 'also',
  'all', 'some', 'any', 'more', 'most', 'other', 'than', 'up', 'down', 'out',
  'off', 'now', 'one', 'two', 'time', 'back', 'every',
])

// The same for Chinese (both scripts) and Japanese. Words of one character never count, so none are listed.
const UNSPACED_STOPWORDS = new Set((
  '一個 一些 一點 一下 一樣 這個 這些 這樣 這裡 那個 那些 那樣 那裡 哪些 哪裡 什麼 怎麼 怎麼樣 怎樣 為什麼 是不是 對不對 '
  + '我們 你們 他們 她們 它們 大家 自己 我的 你的 他的 她的 它的 我在 我有 我想 我把 他是 它是 '
  + '可以 可能 應該 需要 想要 覺得 知道 我知道 就是 就會 而是 還是 或是 或者 或者是 不是 但是 可是 只是 像是 的是 也是 '
  + '現在 正在 已經 剛剛 時候 然後 所以 因為 如果 而且 並且 甚至 雖然 還有 也有 也可以 沒有 有點 有些 很多 更多 真的 其實 '
  + '東西 事情 叫做 變成 透過 比如 比如說 出來 起來 '
  + '一个 一点 一样 这个 这些 这样 这里 那个 那样 那里 什么 怎么 怎么样 怎样 为什么 对不对 我们 你们 他们 她们 它们 '
  + '应该 觉得 就会 还是 现在 已经 刚刚 时候 然后 因为 并且 虽然 还有 没有 有点 真的 其实 东西 变成 透过 比如说 出来 起来 '
  + 'です ます でした ました こと もの これ それ あれ この その あの ここ そこ する した して いる ある ない から ので けど '
  + 'でも そして という よう とか って'
).split(' '))

// Scripts written without spaces between words: Chinese characters and kana.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]+/u
const UNSPACED_RUNS = new RegExp(`(${UNSPACED.source})`, 'u')

/** Whether any of it is written without spaces between words. */
export function hasUnspaced(text: string): boolean {
  return UNSPACED.test(text)
}

// Letters and digits of any script are kept: a Chinese word is a word too. (Keeping only a–z left every Chinese
// label empty, so they all looked like one another.)
export function normalizeToken(raw: string): string {
  let t = raw.toLowerCase().replace(/[^\p{L}\p{M}\p{N}']/gu, '').replace(/'/g, '')
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) t = t.slice(0, -1)
  return t
}

// Finds the words in Chinese and Japanese by dictionary. Built into Node and current browsers; an older browser
// without it takes each unbroken stretch as one word.
const byDictionary = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter('zh', { granularity: 'word' }) : null

function unspacedWords(run: string): string[] {
  return byDictionary ? [...byDictionary.segment(run)].map((s) => s.segment) : [run]
}

/** How many words there are, short and common ones too. Chinese and Japanese are counted by the dictionary, everything else by spaces. */
export function countWords(text: string): number {
  let n = 0
  for (const chunk of text.split(/\s+/)) {
    if (!hasUnspaced(chunk)) { if (chunk) n++; continue }
    chunk.split(UNSPACED_RUNS).forEach((part, i) => { n += i % 2 ? unspacedWords(part).length : /[\p{L}\p{N}]/u.test(part) ? 1 : 0 })
  }
  return n
}

const UNSPACED_CHAR = UNSPACED.source.replace(/\+$/, '')
const PIECES = new RegExp(`${UNSPACED_CHAR}|(?:(?!${UNSPACED_CHAR})\\S)+`, 'gu')

/** The text's smallest pieces, with where each starts: one Chinese or Japanese character, or one word of anything else. Punctuation alone is none. */
function pieces(text: string): { key: string; at: number }[] {
  return [...text.matchAll(PIECES)].map((m) => ({ key: normalizeToken(m[0]).replace(/台/g, '臺'), at: m.index })).filter((p) => p.key)
}

/**
 * What `text` says after `said`, for text without spaces to count by. `text` is a later hearing of the same speech, so
 * its beginning may have been revised, even in length: it is divided where its beginning is most like `said`.
 */
export function textAfter(said: string, text: string): string {
  const a = pieces(said), b = pieces(text)
  // edit distance from all of `said` to each beginning of `text`
  let row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1].key === b[j - 1].key ? 0 : 1))
    row = next
  }
  let end = 0
  for (let j = 1; j <= b.length; j++) {
    if (row[j] < row[end] || (row[j] === row[end] && Math.abs(j - a.length) < Math.abs(end - a.length))) end = j
  }
  return end < b.length ? text.slice(b[end].at).trim() : ''
}

/** The words that carry meaning, each as it was written (`raw`) and as it is compared (`norm`). */
export function contentWords(text: string): { raw: string; norm: string }[] {
  const out: { raw: string; norm: string }[] = []
  const add = (written: string) => {
    const raw = written.replace(/^[^\p{L}\p{M}\p{N}']+|[^\p{L}\p{M}\p{N}']+$/gu, '')
    const norm = normalizeToken(written)
    if (norm.length > 1 && !STOPWORDS.has(norm) && !UNSPACED_STOPWORDS.has(norm)) out.push({ raw, norm })
  }
  for (const chunk of text.split(/\s+/)) {
    // splitting on a captured group puts the unspaced stretches at the odd places
    chunk.split(UNSPACED_RUNS).forEach((part, i) => (i % 2 ? unspacedWords(part).forEach(add) : add(part)))
  }
  return out
}

export function tokenize(text: string): string[] {
  return contentWords(text).map((w) => w.norm)
}

/** What a label is recognised by: its content words, or all of it when it has none (我爸 is two words of one character). */
export function labelWords(label: string): string[] {
  const words = tokenize(label)
  if (words.length || !hasUnspaced(label)) return words
  const whole = normalizeToken(label)
  return whole.length > 1 ? [whole] : []
}

function tally(words: readonly string[]): Map<string, number> {
  const n = new Map<string, number>()
  for (const w of words) n.set(w, (n.get(w) ?? 0) + 1)
  return n
}

/**
 * Counts how often a word is said in a text. A Chinese or Japanese word is looked for as characters, not among the
 * text's own words: the dictionary may divide a sentence differently from a label.
 */
export function wordCounter(text: string): (word: string) => number {
  const spaced = tally(tokenize(text))
  const plain = (s: string) => s.toLowerCase().replace(/\s+/g, '').replace(/台/g, '臺')
  const characters = plain(text)
  return (word) => (hasUnspaced(word) ? characters.split(plain(word)).length - 1 : spaced.get(word) ?? 0)
}

/** An utterance as the transcriber had it a moment ago, and as it has it now. */
export interface Said { before: string; now: string }

/** The content words `now` has more of than `before`, as written. */
export function newWords({ before, now }: Said): string[] {
  const had = tally(tokenize(before))
  return contentWords(now).filter(({ norm }) => {
    const left = had.get(norm) ?? 0
    if (left > 0) had.set(norm, left - 1)
    return left === 0
  }).map((w) => w.raw)
}
