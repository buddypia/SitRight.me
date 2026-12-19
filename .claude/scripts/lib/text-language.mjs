// The one language detector of the console and the gates (contract C-LANG).
// Pure, deterministic, no I/O. It judges PROSE: urls, ids, paths, code, numbers and ALL-CAPS codes are removed
// first, then the share of Hangul / kana / Latin letters decides. The UI never detects language; it renders the
// badge from the flag these functions produce on the server.

export const HANGUL_RE = /[ㄱ-ㆎ가-힣]/u;
export const KANA_RE = /[぀-ヿㇰ-ㇿ]/u;
const LATIN_WORD_RE = /[A-Za-z][A-Za-z'’-]*/g;

/** Hangul is a "real share" of the letters at or above this; a Korean sentence with English product terms passes. */
export const KOREAN_SHARE = 0.3;
/** English needs Hangul (and kana) to be (almost) absent: below this share of letters. */
export const ENGLISH_MAX_FOREIGN_SHARE = 0.1;
/**
 * English needs this many Latin words left after masking: a phrase of two or more words with no Hangul is English;
 * a lone word, code, id, number, path or url is not. A Title Case run in running text is a product name and is
 * exempt; a heading (opts.heading) is not, because English headings are written in Title Case.
 */
export const MIN_ENGLISH_WORDS = 2;
/** Japanese needs this many kana: a katakana product name is a name, not a quote. */
export const MIN_KANA = 6;

const MASKS = [
  /```[\s\S]*?```/g, // fenced code
  /`[^`\n]*`/g, // code spans
  /(?:https?:\/\/|www\.)\S+/gi, // urls
  // e-mail. Quantifiers are bounded: an unbounded [\w.-]+ rescans a long dotted/dashed token from every
  // word boundary (quadratic, 100k chars took ~18 s). Real local parts and domains fit these limits.
  /\b[\w.-]{1,64}@[\w-]{1,63}\.[\w.-]{1,255}\b/g,
  /(?:^|[\s(])(?:\.{0,2}\/)?[\w.@-]+(?:\/[\w.@-]+)+\/?/g, // file paths with at least one slash
  /\$(?:\.|\[)[\w.[\]'"*-]*/g, // json paths: $.assumptions[2].evidence
  /\$\d[\d.,]*(?:\/\w+)*/g, // prices: $30/user/month
  /\b[\w-]{1,100}\.(?:mjs|cjs|js|ts|tsx|json|jsonl|md|yaml|yml|html|css|png|jpg|svg|pdf|pptx)\b/gi, // file names
  /\b[A-Za-z]{1,6}-\d+(?:\.\d+)?\b/g, // ids: RES-001, ASM-2, R-CM-008 (tail), F-12
  /\b[A-Z]{1,4}(?:-[A-Z0-9]{1,5})+\b/g, // R-CM-008 as a whole
  /\b\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?)?\b/g, // dates
  /\b[a-z0-9]*(?:_[a-z0-9]+)+\b/g, // snake_case keys (also with a leading underscore)
  /\b[0-9a-f]{8,}\b/g, // hex hashes
  /\b[A-Z][A-Z0-9]{1,}\b/g, // ALL-CAPS codes and acronyms (MVP, SSR, ATAM)
  /\b\d[\d.,]*/g, // numbers
];

/** A two-word Title Case heading ('Vibe Coding') is more often a product or domain name than an English sentence. */
const HEADING_MIN_WORDS = 3;
const CODE_TOKEN_RE = /[A-Za-z][.:/\\_][A-Za-z0-9]/;

/** Prose left after the masks. */
export function proseText(text) {
  let s = String(text ?? '');
  for (const re of MASKS) s = s.replace(re, ' ');
  return s;
}

/** Letter counts of a text as the detector sees them (also the one definition of a 'Korean letter'). */
export function letterCounts(text) {
  const prose = proseText(text);
  let hangul = 0;
  let kana = 0;
  for (const ch of prose) {
    if (HANGUL_RE.test(ch)) hangul += 1;
    else if (KANA_RE.test(ch)) kana += 1;
  }
  const words = prose.match(LATIN_WORD_RE) ?? [];
  const latinWords = words.filter((w) => w.replace(/[^A-Za-z]/g, '').length >= 2);
  const joinedWords = latinWords.filter((w) => w.includes('-')).length;
  const latin = latinWords.reduce((n, w) => n + w.replace(/[^A-Za-z]/g, '').length, 0);
  const titleCase = latinWords.length > 0 && latinWords.filter((w) => w.length > 2).every((w) => /^[A-Z]/.test(w));
  return { hangul, kana, latin, latinWords: latinWords.length, joinedWords, titleCase };
}

// Hangul or kana make up too much of the letters for the text to be called English.
function isForeignHeavy(c, letters, opts) {
  const foreignShare = opts.heading ? KOREAN_SHARE : ENGLISH_MAX_FOREIGN_SHARE;
  return c.hangul + c.kana > 0 && (c.hangul + c.kana) / letters >= foreignShare;
}

// Too few plain English words (or a lone Title Case phrase) to call the text English.
function isTooThinForEnglish(c, text, opts) {
  if (c.latinWords < MIN_ENGLISH_WORDS || (c.titleCase && (!opts.heading || c.latinWords < HEADING_MIN_WORDS))) return true;
  // A two-word phrase is judged on plain words only: it needs no Hangul at all, no hyphen-joined word (a slug or
  // skill name such as stack-selector) and no code-like token in the raw text (stage:intake, Bolt.new, M365).
  return c.latinWords === MIN_ENGLISH_WORDS && (c.hangul + c.kana > 0 || c.joinedWords > 0 || CODE_TOKEN_RE.test(String(text)));
}

/**
 * 'ko' | 'ja' | 'en' | null. null = too little prose, code-like, or a mix that cannot be called one language.
 * A text that is Korean with English product terms is 'ko'; a Hangul share between the English and Korean
 * limits is null (never flagged).
 * `opts.heading` judges a title or heading: Title Case is no exemption, and an English heading that carries a
 * Korean name (Hangul below KOREAN_SHARE of its letters) is still English.
 */
export function textLanguage(text, opts = {}) {
  const c = letterCounts(text);
  const letters = c.hangul + c.kana + c.latin;
  if (letters === 0) return null;
  if (c.kana >= MIN_KANA && c.kana > c.hangul) return 'ja';
  const hangulShare = c.hangul / letters;
  if (c.hangul >= 2 && hangulShare >= KOREAN_SHARE) return 'ko';
  if (isForeignHeavy(c, letters, opts)) return null;
  if (isTooThinForEnglish(c, text, opts)) return null;
  return 'en';
}

/** The flag to put on a text the run wrote: 'en' | 'ja' when it is not in the builder's language, else undefined. */
export function originalLanguageOf(text, builderLocale = 'ko', opts = {}) {
  const lang = textLanguage(text, opts);
  return (lang === 'en' || lang === 'ja') && lang !== builderLocale ? lang : undefined;
}
