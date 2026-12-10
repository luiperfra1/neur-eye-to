import type { TextMeasures } from '../../shared/speech';

/**
 * Counts taken from a Spanish transcript: words, syllables, non-lexical fillers and immediate repetitions.
 * Whisper tends to clean fillers and repetitions out of what it writes, so both counts are lower bounds.
 */

/** «eh», «ehm», «mmm», «ah», «uhm»…: vocalizations without lexical content (lexical fillers like «este» are not counted). */
const FILLER = /^(?:e+h+m*|e+m+|m{2,}|h+m+|m+h+m+|a+h+|u+h+m*|u+m+)$/;
/** Doubled for emphasis in ordinary Spanish («no, no», «sí, sí», «muy muy»): not a disfluency. */
const EMPHATIC = new Set(['si', 'sí', 'no', 'ya', 'vale', 'bien', 'claro', 'muy', 'mucho', 'poco', 'nada', 'nunca', 'siempre', 'venga', 'bueno']);

export function tokens(text: string): string[] {
  return text.normalize('NFC').toLowerCase().match(/[a-záéíóúüñ0-9]+/g) ?? [];
}
export const isFiller = (token: string) => FILLER.test(token);

const STRONG = new Set([...'aeoáéóíú']); // accented í/ú break a diphthong as a strong vowel does
const VOWEL = new Set([...'aeiouáéíóúü']);
const NUMBER_SYLLABLES: Record<string, number> = { '0': 2, '1': 2, '2': 1, '3': 1, '4': 2, '5': 2, '6': 1, '7': 2, '8': 2, '9': 2, '10': 1 };

/** Orthographic syllables of one Spanish word: vowel nuclei, with diphthongs joined and hiatus split. */
export function syllables(word: string): number {
  if (/^\d+$/.test(word)) return NUMBER_SYLLABLES[word] ?? Math.min(6, 2 * word.length);
  const chars = [...word];
  let count = 0;
  let previous = 'none' as 'none' | 'strong' | 'weak';
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    const next = chars[i + 1];
    // «u» is silent in que/qui/gue/gui; «y» is a vowel only when no vowel follows it (hoy, muy, y).
    const silentU = c === 'u' && (chars[i - 1] === 'q' || chars[i - 1] === 'g') && (next === 'e' || next === 'i' || next === 'é' || next === 'í');
    const vowel = !silentU && (VOWEL.has(c) || (c === 'y' && !(next && VOWEL.has(next))));
    if (!vowel) {
      previous = 'none';
      continue;
    }
    const kind = STRONG.has(c) ? 'strong' : 'weak';
    if (previous === 'none' || (previous === 'strong' && kind === 'strong')) count++;
    // Two weak vowels (ui, iu) or a weak and a strong one form one nucleus: only two strong ones split it.
    previous = kind === 'strong' || previous === 'strong' ? 'strong' : 'weak';
  }
  return Math.max(1, count);
}

export function measureText(text: string): TextMeasures {
  const all = tokens(text);
  const fillers = all.filter(isFiller).length;
  const words = all.filter((t) => !isFiller(t));
  let repetitions = 0;
  for (let i = 1; i < words.length; i++) if (words[i] === words[i - 1] && !EMPHATIC.has(words[i]!)) repetitions++;
  return {
    words: words.length,
    syllables: words.reduce((n, w) => n + syllables(w), 0),
    fillers,
    repetitions,
  };
}

/**
 * Moving-average type-token ratio (Covington & McFall 2010), computed as the words arrive: only the last
 * `window` words are held, in memory; what is stored is the sum of the ratios and how many windows it has.
 */
export class LexicalWindow {
  private recent: string[] = [];
  private counts = new Map<string, number>();
  constructor(readonly window: number) {}
  push(word: string): number | null {
    this.recent.push(word);
    this.counts.set(word, (this.counts.get(word) ?? 0) + 1);
    if (this.recent.length > this.window) {
      const old = this.recent.shift()!;
      const n = this.counts.get(old)! - 1;
      if (n) this.counts.set(old, n);
      else this.counts.delete(old);
    }
    return this.recent.length === this.window ? this.counts.size / this.window : null;
  }
}
