/**
 * Built-in Nudi / KaGaPa (KGP) keyboard layout -> Unicode Kannada (UTF-8 NFC).
 *
 * Allows instant in-browser Kannada/English switching without toggling the
 * external Windows Nudi app, and guarantees valid Unicode Kannada for Label.txt.
 *
 * Digits (0-9) and punctuation pass through unchanged for signboard numbers.
 */

const INDEPENDENT_VOWELS = Object.freeze({
  a: '\u0C85', // ಅ
  A: '\u0C86', // ಆ
  i: '\u0C87', // ಇ
  I: '\u0C88', // ಈ
  u: '\u0C89', // ಉ
  U: '\u0C8A', // ಊ
  R: '\u0C8B', // ಋ
  e: '\u0C8E', // ಎ
  E: '\u0C8F', // ಏ
  Y: '\u0C90', // ಐ
  o: '\u0C92', // ಒ
  O: '\u0C93', // ಓ
  V: '\u0C94', // ಔ
});

const VOWEL_SIGNS = Object.freeze({
  a: '',       // Inherent vowel (keeps consonant unchanged)
  A: '\u0CBE', // ಾ
  i: '\u0CBF', // ಿ
  I: '\u0CC0', // ೀ
  u: '\u0CC1', // ು
  U: '\u0CC2', // ೂ
  R: '\u0CC3', // ೃ
  e: '\u0CC6', // ೆ
  E: '\u0CC7', // ೇ
  Y: '\u0CC8', // ೈ
  o: '\u0CCA', // ೊ
  O: '\u0CCB', // ೋ
  V: '\u0CCC', // ೌ
});

const CONSONANTS = Object.freeze({
  // Velars (ಕ-ವರ್ಗ)
  k: '\u0C95', // ಕ
  K: '\u0C96', // ಖ
  g: '\u0C97', // ಗ
  G: '\u0C98', // ಘ
  Z: '\u0C99', // ಙ
  // Palatals (ಚ-ವರ್ಗ)
  c: '\u0C9A', // ಚ
  C: '\u0C9B', // ಛ
  j: '\u0C9C', // ಜ
  J: '\u0C9D', // ಝ
  z: '\u0C9E', // ಞ
  // Retroflexes (ಟ-ವರ್ಗ)
  q: '\u0C9F', // ಟ
  Q: '\u0CA0', // ಠ
  w: '\u0CA1', // ಡ
  W: '\u0CA2', // ಢ
  N: '\u0CA3', // ಣ
  // Dentals (ತ-ವರ್ಗ)
  t: '\u0CA4', // ತ
  T: '\u0CA5', // ಥ
  d: '\u0CA6', // ದ
  D: '\u0CA7', // ಧ
  n: '\u0CA8', // ನ
  // Labials (ಪ-ವರ್ಗ)
  p: '\u0CAA', // ಪ
  P: '\u0CAB', // ಫ
  b: '\u0CAC', // ಬ
  B: '\u0CAD', // ಭ
  m: '\u0CAE', // ಮ
  // Approximants, sibilants & others
  y: '\u0CAF', // ಯ
  r: '\u0CB0', // ರ
  l: '\u0CB2', // ಲ
  v: '\u0CB5', // ವ
  S: '\u0CB6', // ಶ
  x: '\u0CB7', // ಷ
  s: '\u0CB8', // ಸ
  h: '\u0CB9', // ಹ
  L: '\u0CB3', // ಳ
});

const DIRECT_SIGNS = Object.freeze({
  M: '\u0C82', // ಂ Anusvara
  H: '\u0C83', // ಃ Visarga
  f: '\u0CCD', // ್ Halant / Virama (joins ottaksharas)
});

const CONSONANT_CHAR_RE = /[\u0C95-\u0CB9\u0CDE]$/;
const ARKAVATTU_TAIL_RE = /([\u0C95-\u0CB9\u0CDE]\u0CBC?[\u0CBE-\u0CCC\u0CD5\u0CD6]*)$/;

const EXTEND_MAP = Object.freeze({
  '\u0C8B': '\u0CE0', // ಋ -> ೠ
  '\u0CC3': '\u0CC4', // ೃ -> ೄ
  '\u0CB0': '\u0CB1', // ರ -> ಱ
  '\u0CB2': '\u0CDE', // ಲ -> ೞ
  '\u0CB3': '\u0CDE', // ಳ -> ೞ
});

const NUKTA_TARGETS = new Set(['\u0C9C', '\u0CAA', '\u0CAB']); // ಜ, ಪ, ಫ

const HALANT = '\u0CCD';
const ZWNJ = '\u200C';
const NUKTA = '\u0CBC';
const REPH = '\u0CB0\u0CCD'; // ರ್

/**
 * Check whether a keyboard event key is mapped by the Nudi/KaGaPa layout.
 * @param {string} key
 */
export function isNudiMappedKey(key) {
  return (
    Object.prototype.hasOwnProperty.call(CONSONANTS, key) ||
    Object.prototype.hasOwnProperty.call(INDEPENDENT_VOWELS, key) ||
    Object.prototype.hasOwnProperty.call(DIRECT_SIGNS, key) ||
    key === 'F' ||
    key === 'X'
  );
}

/**
 * Compute the text replacement for a single Nudi/KaGaPa keystroke.
 * Returns `{ deleteCount, insert }` or `null` if the key is not mapped.
 *
 * @param {string} beforeText Text immediately before the cursor/selection start
 * @param {string} key Single character key
 * @returns {{ deleteCount: number, insert: string } | null}
 */
export function applyNudiKey(beforeText, key) {
  if (Object.prototype.hasOwnProperty.call(CONSONANTS, key)) {
    return { deleteCount: 0, insert: CONSONANTS[key] };
  }

  if (Object.prototype.hasOwnProperty.call(DIRECT_SIGNS, key)) {
    return { deleteCount: 0, insert: DIRECT_SIGNS[key] };
  }

  if (Object.prototype.hasOwnProperty.call(INDEPENDENT_VOWELS, key)) {
    if (CONSONANT_CHAR_RE.test(beforeText)) {
      return { deleteCount: 0, insert: VOWEL_SIGNS[key] };
    }
    return { deleteCount: 0, insert: INDEPENDENT_VOWELS[key] };
  }

  // Arkavattu (F): inserts ರ್ before the preceding consonant (e.g. ಕ -> ರ್ಕ, ಕಾ -> ರ್ಕಾ)
  if (key === 'F') {
    const match = beforeText.match(ARKAVATTU_TAIL_RE);
    if (match) {
      return { deleteCount: match[1].length, insert: REPH + match[1] };
    }
    return { deleteCount: 0, insert: REPH };
  }

  // Extended / variant modifier (X): ಱ, ೞ, ೠ, ೄ, nukta (ಜ಼/ಫ಼), or ZWNJ after halant
  if (key === 'X') {
    const prev = beforeText.slice(-1);
    if (Object.prototype.hasOwnProperty.call(EXTEND_MAP, prev)) {
      return { deleteCount: 1, insert: EXTEND_MAP[prev] };
    }
    if (NUKTA_TARGETS.has(prev)) {
      return { deleteCount: 0, insert: NUKTA };
    }
    if (prev === HALANT) {
      return { deleteCount: 0, insert: ZWNJ };
    }
    return { deleteCount: 0, insert: '' };
  }

  return null;
}

/**
 * Apply a Nudi/KaGaPa keystroke directly to an HTMLInputElement at its cursor.
 * Returns `true` if the key was handled (caller should preventDefault).
 *
 * @param {HTMLInputElement} input
 * @param {string} key
 * @returns {boolean}
 */
export function handleNudiKeydown(input, key) {
  if (!isNudiMappedKey(key)) return false;

  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  const before = input.value.slice(0, start);
  const res = applyNudiKey(before, key);
  if (!res) return false;

  const replaceStart = Math.max(0, start - res.deleteCount);
  input.setRangeText(res.insert, replaceStart, end, 'end');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}
