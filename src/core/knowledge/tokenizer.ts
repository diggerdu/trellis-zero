/**
 * Lexical tokenizer tuned for mixed code identifiers, English prose, and CJK text.
 * Zero embeddings, zero external dependencies.
 */

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "have",
  "will",
  "are",
  "was",
  "were",
  "been",
  "into",
  "only",
  "when",
  "what",
  "where",
  "which",
  "about",
]);

export function normalizeQueryText(raw: string): string {
  // Convert fullwidth ASCII (！..～) and ideographic space to standard ASCII
  let out = "";
  for (const ch of raw) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0x3000) {
      out += " ";
    } else if (cp >= 0xff01 && cp <= 0xff5e) {
      out += String.fromCodePoint(cp - 0xfee0);
    } else {
      out += ch;
    }
  }
  return out;
}

export interface TokenizedText {
  terms: string[];
  identifiers: Set<string>;
}

const IDENTIFIER_RE =
  /\b(?:t-[0-9a-f]{6}|[A-Za-z]{1,8}[0-9]+(?:-[0-9A-Za-z]+)+|[A-Za-z]+_[A-Za-z0-9_]+|[A-Za-z0-9-]+(?:\/[A-Za-z0-9._-]+)+)\b/g;

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0xf900 && cp <= 0xfaff)
  );
}

export function tokenizeText(raw: string, options: { keepStopwords?: boolean } = {}): TokenizedText {
  const norm = normalizeQueryText(raw);
  const terms: string[] = [];
  const identifiers = new Set<string>();

  // 1. Preserve exact code / business identifiers (e.g. P0-3, t-a3f8c1, snake_case, paths)
  for (const m of norm.matchAll(IDENTIFIER_RE)) {
    const id = m[0].toLowerCase();
    identifiers.add(id);
    terms.push(id);
  }

  // 2. Latin/alphanumeric words (preserve meaningful short tokens like "p0", "v2", "csv", "2")
  const latinMatches = norm.matchAll(/[A-Za-z0-9][A-Za-z0-9._-]*/g);
  for (const m of latinMatches) {
    const rawWord = m[0].replace(/^[._-]+|[._-]+$/g, "").toLowerCase();
    if (!rawWord) continue;
    if (rawWord.length >= 2 || /^[0-9]$/.test(rawWord)) {
      if (options.keepStopwords || !STOPWORDS.has(rawWord)) {
        terms.push(rawWord);
      }
    }
    // Also split sub-parts of snake_case / kebab-case / dotted identifiers for partial recall
    if (/[._-]/.test(rawWord)) {
      for (const part of rawWord.split(/[._-]+/)) {
        if (part.length >= 2 && (options.keepStopwords || !STOPWORDS.has(part))) {
          terms.push(part);
        }
      }
    }
  }

  // 3. CJK runs -> unigrams + bigrams so unspaced Chinese queries match accurately
  let cjkRun: string[] = [];
  const flushCjk = (): void => {
    if (cjkRun.length === 0) return;
    for (let i = 0; i < cjkRun.length; i++) {
      terms.push(cjkRun[i]!);
      if (i + 1 < cjkRun.length) {
        terms.push(`${cjkRun[i]!}${cjkRun[i + 1]!}`);
      }
    }
    cjkRun = [];
  };

  for (const ch of norm) {
    const cp = ch.codePointAt(0)!;
    if (isCjkCodePoint(cp)) {
      cjkRun.push(ch);
    } else {
      flushCjk();
    }
  }
  flushCjk();

  return { terms, identifiers };
}
