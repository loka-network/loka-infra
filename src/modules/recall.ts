// Port of loka-platform 996b1ca, services/memory/loka_memory/recall.py.
// Keep term repetitions in documents; each query term votes once.
const STOP = new Set('the and for with that this from are was has have not but you your our its their will'.split(' '));
export const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
function tokens(text: string) {
  const out: string[] = [];
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (CJK.test(word)) {
      for (let i = 0; i < Math.max(1, word.length - 1); i++) out.push(word.slice(i, i + 2));
    } else if (word.length > 1 && !STOP.has(word)) out.push(word);
  }
  return out;
}
export const terms = (s: string) => new Set(tokens(s));
const rank = (scores: Map<string, number>) =>
  [...scores].sort((a, b) => b[1] - a[1]).map(([id]) => id);

export function bm25(query: Set<string>, rows: { id: string; content: string }[]) {
  const df = new Map<string, number>();
  let length = 0;
  const docs = rows.map(({ id, content }) => {
    const words = tokens(content);
    length += words.length;
    const tf = new Map<string, number>();
    for (const w of words) if (query.has(w)) tf.set(w, (tf.get(w) ?? 0) + 1);
    for (const w of tf.keys()) df.set(w, (df.get(w) ?? 0) + 1);
    return { id, size: words.length, tf };
  });
  const avg = length / docs.length || 1;
  const scores = new Map<string, number>();
  for (const { id, size, tf } of docs) {
    let score = 0;
    for (const [word, count] of tf) {
      const freq = df.get(word)!;
      const idf = Math.log(1 + (docs.length - freq + 0.5) / (freq + 0.5));
      score += idf * count * 2.4 / (count + 1.4 * (0.25 + 0.75 * size / avg));
    }
    if (score > 0) scores.set(id, score);
  }
  return rank(scores);
}

export function fuse(limit: number, ...rankings: string[][]) {
  const scores = new Map<string, number>();
  for (const ids of rankings) {
    ids.slice(0, Math.max(24, limit)).forEach((id, i) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (61 + i));
    });
  }
  return rank(scores).slice(0, limit);
}
