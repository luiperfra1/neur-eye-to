/**
 * Sound-alike matching of closed answers, for people whose articulation the recognizer mishears («tre» for «tres»,
 * «lune» for «lunes», «sinco» for «cinco»). Only words of the current question's own vocabulary are ever produced,
 * and only when one of them is clearly meant: an articulation error is not an answer error.
 */

/** Spanish phonetic key: spelling variants that sound alike merge, and a weak final -s or -d is dropped. */
export function phoneticKey(word: string): string {
  let w = word
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-zñ]/g, '');
  w = w
    .replace(/ch/g, '#')
    .replace(/qu/g, 'k')
    .replace(/gu(?=[ei])/g, 'g')
    .replace(/g(?=[ei])/g, 'j')
    .replace(/c(?=[ei])/g, 's')
    .replace(/c/g, 'k')
    .replace(/z/g, 's')
    .replace(/[vw]/g, 'b')
    .replace(/ll/g, 'y')
    .replace(/h/g, '')
    .replace(/x/g, 'ks')
    .replace(/ñ/g, 'n')
    .replace(/(.)\1+/g, '$1')
    .replace(/#/g, 'ch');
  return w.length > 2 ? w.replace(/[sd]$/, '') : w;
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const keep = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = keep;
    }
  }
  return row[b.length]!;
}

/** Whether a heard token can only be this vocabulary word: same sound, one slip in a long word, or a clipped end. */
function soundsLike(heard: string, target: string): boolean {
  if (!heard) return false;
  if (heard === target) return true;
  if (heard.length >= 5 && target.length >= 5 && distance(heard, target) <= 1) return true;
  return heard.length >= 3 && target.startsWith(heard) && heard.length / target.length >= 0.75;
}

/**
 * The text with each token that clearly sounds like exactly one word of `vocabulary` replaced by that word.
 * Tokens that already are a vocabulary word, digits and ambiguous tokens are left as they were.
 */
export function resolveSoundAlikes(text: string, vocabulary: readonly string[]): string {
  const plain = (w: string) => w.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
  const words = [...new Set(vocabulary)].map((w) => ({ word: w, key: phoneticKey(w), plain: plain(w) }));
  return text.replace(/\p{L}+/gu, (token) => {
    if (words.some((w) => w.plain === plain(token))) return token;
    const key = phoneticKey(token);
    const hits = words.filter((w) => soundsLike(key, w.key));
    return hits.length === 1 ? hits[0]!.word : token;
  });
}
