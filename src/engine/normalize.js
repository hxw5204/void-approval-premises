// Deterministic normalization for evidence anchors — the document version of
// Gerrit's NO_CODE_CHANGE. Formatting-only edits (HTML wrappers, markdown
// emphasis, whitespace, macro metadata, smart quotes, and number formats
// like $1,000 vs 1000 USD vs $1k vs one thousand dollars) must hash
// identically; any change to words or to the numeric value must not.
//
// Normalization alone cannot make a typo silent — a typo is a word change.
// Typo silence comes from extract-threshold anchors (see predicates.js),
// which bind the premise to a number inside the text, not to the text.
//
// Number canonicalization is deliberately conservative where a format is
// genuinely ambiguous: "1.000" reads as the European grouped thousand
// (the fail-closed direction for a cap; write "1.00" for a decimal one),
// and a bare "2m" is not expanded (meters vs millions) unless a currency
// marker makes it money. Guessing wrong in either direction manufactures
// a void or hides one.

import { sha256Hex } from './sha256.js';

// --- digit alphabets -------------------------------------------------------
// Fullwidth and Arabic-Indic digits are the same numbers typed on another
// keyboard; a reformat to them must not void (or hide) anything.
function asciiDigits(s) {
  return s.replace(/[０-９٠-٩۰-۹]/g, (c) => {
    const code = c.codePointAt(0);
    if (code >= 0xff10) return String(code - 0xff10);
    if (code >= 0x6f0) return String(code - 0x6f0);
    return String(code - 0x660);
  });
}

// --- spelled-out numbers ---------------------------------------------------
const ONES = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13,
  fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19 };
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60,
  seventy: 70, eighty: 80, ninety: 90 };
const SCALES = { hundred: 100, thousand: 1e3, million: 1e6, billion: 1e9 };
const NUM_WORD = `(?:${[...Object.keys(ONES), ...Object.keys(TENS),
  ...Object.keys(SCALES)].join('|')})`;
// A maximal run of number words ("five hundred", "twenty-four",
// "one thousand and fifty"). Converted only when it carries a scale word
// or a unit/currency follows — "one approver" is prose, not a premise.
const SPELLED_RE = new RegExp(
  `\\b(${NUM_WORD}(?:[ -](?:and[ -])?${NUM_WORD})*)\\b` +
  `(\\s*(?:dollars?|usd|euros?|eur|pounds?|gbp|rupees?|inr|pesos?|baht|percent|(?:business\\s+|calendar\\s+)?days?|hours?|users?|seats?|orders?|items?))?`,
  'g');

export function parseSpelledNumber(phrase) {
  const words = String(phrase).toLowerCase().split(/[ -]+/)
    .filter((w) => w && w !== 'and');
  if (!words.length) return null;
  let total = 0; let current = 0; let seen = false; let lastScale = 1;
  for (const w of words) {
    if (w in ONES) { current += ONES[w]; seen = true; }
    else if (w in TENS) { current += TENS[w]; seen = true; }
    else if (w === 'hundred') { current = (current || 1) * 100; seen = true; }
    else if (w in SCALES) {
      if (SCALES[w] <= lastScale && total > 0) return null; // "thousand million"
      total += (current || 1) * SCALES[w];
      current = 0; lastScale = SCALES[w]; seen = true;
    } else return null;
  }
  return seen ? total + current : null;
}

// Currency is identity, not formatting (CG-59): $500 and €500 are
// different facts, so a currency unit canonicalizes to a code suffix on
// the number ("500usd", "500eur") instead of being dropped. Unmarked
// numbers stay unmarked — a marker that was never written is not
// invented, and a dropped marker is a change a hash anchor can see.
// The currency contract (closeout A4, narrowed by the A4 fix;
// stated in README and JUDGES): fully supported = USD / EUR / GBP
// (symbol, code, or English word). Recognized but unsupported
// markers still NAME their currency and canonicalize to its code —
// ¥500 or "500 CAD" is a claim in another currency, never an
// unmarked number and never the signed currency.
// The full enumerated set of currency spellings and compound
// formats the engine reads:
//   symbols            $ € £ ¥ ￥ ₹ ₽ ₩
//   symbol-before      C$ CA$ A$ NZ$ HK$ S$ R$ US$   (before a number)
//   code-before        AUD$ CAD$ NZD$ HKD$ SGD$ USD$ (before a number;
//                      canonicalizeNumbers owns these — CODE_BEFORE_DOLLAR)
//   bare ISO codes     the word-code branches of currencyCode below,
//                      before or after the number ("AUD 500", "500 CAD")
//   English words      dollars, euros, pounds, yen, yuan, rupees, baht
// Anything else that is still an explicit unit marker — an
// unenumerated or conflicting code-before-$ ("XYZ$500", "EUR$500"),
// an ambiguous word ("pesos" — several countries), an unrecognized
// currency symbol (the U+20A0–20CF block) — is 'xcur': marked,
// foreign, indeterminate. It can falsify, never pass, and never
// defaults to USD or to an unmarked number.
// Compound dollar symbols are read BEFORE the bare-$ branch:
// "C$500" is Canadian, and the old order silently made it USD.
const CODE_BEFORE_DOLLAR = { aud: 'aud', cad: 'cad', nzd: 'nzd',
  hkd: 'hkd', sgd: 'sgd', usd: 'usd' };
export function currencyCode(s) {
  const t = String(s ?? '');
  if (/€|\beur\b|euros?\b/i.test(t)) return 'eur';
  if (/£|\bgbp\b|pounds?\b/i.test(t)) return 'gbp';
  if (/(?:^|[^a-z])(?:ca\$|c\$)/i.test(t)) return 'cad';
  if (/(?:^|[^a-z])a\$/i.test(t)) return 'aud';
  if (/(?:^|[^a-z])nz\$/i.test(t)) return 'nzd';
  if (/(?:^|[^a-z])hk\$/i.test(t)) return 'hkd';
  if (/(?:^|[^a-z])s\$/i.test(t)) return 'sgd';
  if (/(?:^|[^a-z])r\$/i.test(t)) return 'brl';
  if (/₹|\binr\b|rupees?\b/i.test(t)) return 'inr';
  if (/¥|￥|\bjpy\b|\byen\b/i.test(t)) return 'jpy';
  if (/\bcad\b/i.test(t)) return 'cad';
  if (/\bcny\b|\brmb\b|\byuan\b/i.test(t)) return 'cny';
  if (/\baud\b/i.test(t)) return 'aud';
  if (/\bnzd\b/i.test(t)) return 'nzd';
  if (/\bchf\b/i.test(t)) return 'chf';
  if (/\bhkd\b/i.test(t)) return 'hkd';
  if (/\bsgd\b/i.test(t)) return 'sgd';
  if (/₽|\brub\b/i.test(t)) return 'rub';
  if (/₩|\bkrw\b/i.test(t)) return 'krw';
  if (/\bbrl\b/i.test(t)) return 'brl';
  if (/\bmxn\b/i.test(t)) return 'mxn';
  if (/\bzar\b/i.test(t)) return 'zar';
  if (/\bsek\b/i.test(t)) return 'sek';
  if (/\bnok\b/i.test(t)) return 'nok';
  if (/\bdkk\b/i.test(t)) return 'dkk';
  if (/\bpln\b/i.test(t)) return 'pln';
  if (/\btwd\b/i.test(t)) return 'twd';
  if (/\bthb\b|baht\b/i.test(t)) return 'thb';
  if (/\bpesos?\b/i.test(t)) return 'xcur';
  // The bare-$ fallback comes last: a fragment naming a word code
  // ("500 CAD") is that code, even if a $ appears elsewhere in it.
  if (/\$|\busd\b|dollars?\b/i.test(t)) return 'usd';
  return '';
}

function canonicalSpelled(text) {
  return text.replace(SPELLED_RE, (whole, phrase, unit, offset, full) => {
    // "1 thousand" is a digit with a scale suffix, handled later; the
    // bare scale word must not also convert on its own ("1 1000").
    if (/[0-9]\s$/.test(full.slice(0, offset))) return whole;
    const hasScale = /\b(?:hundred|thousand|million|billion)\b/.test(phrase);
    if (!hasScale && !unit) return whole;
    const value = parseSpelledNumber(phrase);
    if (value === null) return whole;
    // Currency units become the code suffix (CG-59); other units are
    // substance and stay ("24 hours" != "24 days").
    const code = unit ? currencyCode(unit) : '';
    if (code) return `${value}${code}`;
    const keep = unit ? unit.replace(/percent/, '%') : '';
    return `${value}${keep}`;
  });
}

// --- numeric tokens --------------------------------------------------------
// One token, every format a spec author plausibly writes for the same
// value. decimalOf returns the EXACT authored decimal as a plain
// string ("-1234.5"), or null for anything that is not unambiguously
// a number; parseNumberToken is its numeric face. The string is kept
// because the precision contract needs it: two different authored
// decimals can land on the same IEEE-754 double, and only the string
// still knows they differed (A4 narrow fix).
function shiftDecimal(s, exp) {
  if (exp === 0) return s;
  const [int, frac = ''] = s.split('.');
  const digits = int + frac;
  const point = int.length + exp;
  if (point >= digits.length) return digits + '0'.repeat(point - digits.length);
  return `${digits.slice(0, point)}.${digits.slice(point)}`;
}

function decimalOf(token) {
  if (token === null || token === undefined) return null;
  let s = asciiDigits(String(token)).toLowerCase().trim()
    .replace(/[\u00a0\u202f\u2009]/g, ' ');
  const spelled = parseSpelledNumber(
    s.replace(/\s*(?:dollars?|usd|euros?|eur|pounds?|gbp|rupees?|inr|pesos?)$/, ''));
  if (spelled !== null && !/[0-9]/.test(s)) return expandDecimal(String(spelled));

  let sign = 1;
  const paren = /^(?:[$€£¥￥₹₽₩]\s*)?\(\s*(.+?)\s*\)$/.exec(s); // accounting negative
  if (paren) { sign = -1; s = paren[1]; }
  // Compound dollar symbols (C$, A$, US$, …) parse as their number;
  // WHICH currency they name is currencyCode's job, decided by the
  // caller from the original text — here they only mark "currency".
  s = s.replace(/\b(?:ca|nz|hk|us|c|a|s|r)\$/gi, '$');
  const hadCurrency = /[$€£¥￥₹₽₩]|\b(?:usd|eur|gbp|dollars?|euros?|pounds?|cad|jpy|cny|rmb|aud|nzd|chf|hkd|sgd|yen|yuan|inr|brl|krw|mxn|zar|sek|nok|dkk|pln|twd|thb|rub|rupees?|baht|pesos?)\b/.test(s);
  s = s.replace(/[$€£¥￥₹₽₩]/g, ' ')
    .replace(/\b(?:usd|eur|gbp|dollars?|euros?|pounds?|cad|jpy|cny|rmb|aud|nzd|chf|hkd|sgd|yen|yuan|inr|brl|krw|mxn|zar|sek|nok|dkk|pln|twd|thb|rub|rupees?|baht|pesos?)\b/g, ' ')
    .trim();
  if (/^-/.test(s)) { sign = -sign; s = s.slice(1).trim(); }
  s = s.replace(/^\+/, '');

  let multiplier = 1;
  const suffix = /\s*(bn|billion|million|thousand|k|m|b)$/.exec(s);
  if (suffix) {
    const word = suffix[1];
    // Bare m/b need a currency marker ("2m" of cable is not $2,000,000);
    // k and the spelled scales are unambiguous in a threshold context.
    if ((word === 'm' || word === 'b') && !hadCurrency) return null;
    multiplier = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6,
      b: 1e9, bn: 1e9, billion: 1e9 }[word];
    s = s.slice(0, suffix.index).trim();
  }

  // Grouping / decimal separators. A scale suffix changes the
  // contract (Phoenix ruling, 39-batch): with k/m/b (or a spelled
  // scale) present, the point is a decimal point and the European
  // dot-grouping reading yields — "6.001m" is 6001000, not the
  // grouped 6001 scaled to 6001000000. The suffix-less contract is
  // unchanged: a bare "1.000" still reads as a grouped integer.
  // Comma grouping is untouched either way ("1,234k" stays 1234000).
  // A dual-separator scaled form ("6.001,5m") then matches no
  // reading and returns null rather than resurrecting the grouping.
  if (!suffix && /^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(s)) {
    s = s.replace(/\./g, '').replace(',', '.');        // 1.000,00 (European)
  } else if (/^\d{1,3}(?:[ ']\d{3})+(?:[.,]\d+)?$/.test(s)) {
    s = s.replace(/[ ']/g, '').replace(',', '.');      // 1 000 / 1'000 (SI/Swiss)
  } else if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(s)) {
    s = s.replace(/,/g, '');                            // 1,000.50
  } else if (/^\d+,\d{1,2}$/.test(s)) {
    s = s.replace(',', '.');                            // 1,5 (decimal comma)
  }
  if (!/^\d+(?:\.\d+)?$/.test(s)) return null;
  // Sign and scale applied to the STRING (point shift), not by float
  // multiplication: "$1.1k" is exactly 1100 here, not 1100.0000000000002.
  const shifted = shiftDecimal(s, { 1: 0, 1e3: 3, 1e6: 6, 1e9: 9 }[multiplier]);
  return (sign < 0 ? '-' : '') + shifted;
}

export function parseNumberToken(token) {
  const d = decimalOf(token);
  if (d === null) return null;
  const n = Number(d);
  return Number.isFinite(n) ? n : null;
}

// The precision contract (closeout A4, narrowed by the A4 fix) —
// ONE normalization rule: a value renders as its exact decimal
// expansion, with a single exception: float noise from scale
// arithmetic is absorbed when the 1e-12 grid point is within 2 ulp
// of the parsed value. Precision an author actually wrote is never
// rounded away: 1.5e-12 stays 1.5e-12 (the grid alone made it
// 2e-12), 1.0000000000005 stays itself, and 4e-13 stays 4e-13 rather
// than 0 (CG-59 / Dot R2 A4).
// What the implementation can actually promise (the docs say exactly
// this): 20 fractional digits is the INPUT FORMAT bound — a value
// needing more (1e-21) renders as an "indeterminate:" marker. And a
// comparison is exact only where the authored value is exactly the
// double it parses to: when the caller passes the authored decimal
// and it differs from the double's own rendering (an 18-digit
// magnitude with decimals, an integer past 2^53), the value is not
// representable and also renders "indeterminate:". Extraction
// refuses the marker (see extractValue); no path renders such a
// value as 0 or as a rounded neighbour.
const expandDecimal = (str) => {
  if (!/[eE]/.test(str)) return str;
  const [mant, expS] = str.split(/[eE]/);
  const exp = parseInt(expS, 10);
  const neg = mant.startsWith('-');
  const digits = (neg ? mant.slice(1) : mant).replace('.', '');
  const point = (neg ? mant.slice(1) : mant).split('.')[0].length + exp;
  let out;
  if (point <= 0) out = `0.${'0'.repeat(-point)}${digits}`;
  else if (point >= digits.length) out = digits + '0'.repeat(point - digits.length);
  else out = `${digits.slice(0, point)}.${digits.slice(point)}`;
  return (neg ? '-' : '') + out;
};
// Decimal-string equality, insensitive to trailing zeros and
// leading zeros: "1000.50" and "1000.5" are the same authored value.
const plainDecimal = (str) => {
  let t = String(str);
  const neg = t.startsWith('-');
  if (neg) t = t.slice(1);
  let [int, frac = ''] = t.split('.');
  int = int.replace(/^0+(?=\d)/, '');
  frac = frac.replace(/0+$/, '');
  const out = frac ? `${int}.${frac}` : int;
  return (neg && out !== '0' ? '-' : '') + out;
};
const fmtCanonical = (n, authored) => {
  // Representability guard (A4 narrow fix): the authored decimal is
  // the fact; the double is only its carrier. When they disagree,
  // the value cannot be compared exactly — indeterminate.
  if (authored != null
      && plainDecimal(authored) !== plainDecimal(expandDecimal(String(n)))) {
    return `indeterminate:${authored}`;
  }
  if (n === 0) return '0';
  const grid = Math.round(n * 1e12) / 1e12;
  let chosen = n;
  if (grid === n) chosen = n;
  else if (Math.abs(grid - n) <= 2 * Number.EPSILON * Math.abs(n)) {
    chosen = grid;                       // scale-arithmetic float noise
  }
  const s = expandDecimal(String(chosen));
  const frac = s.includes('.') ? s.split('.')[1].length : 0;
  if (frac > 20) return `indeterminate:${s}`;
  return s;
};

// Rewrite every unambiguous numeric expression in already-normalized text
// to plain canonical digits: "$1,000.00" / "USD 1,000" / "$1k" /
// "one thousand dollars" / "1 000" all become "1000" — with the currency
// code kept as a suffix when one was written ("1000usd", "1000eur";
// CG-59). Applied inside normalizeText, so hash anchors get the same
// format-silence as extract-threshold anchors. Versions ("1.2.3"),
// dates, and issue keys are not money-shaped and pass through untouched.
// True when the text right after a matched number shows the match
// was only a prefix of a longer scaled writing: a digit continuing
// after a separator ("$6.001,5" out of "$6.001,5m", "$1.234" out of
// "$1.234.567m"), or the scale suffix itself. The suffixed pass runs
// first and leaves such a token whole when its reading is refused;
// the plainer passes below must not eat the prefix and invent a
// suffix-less value for it (39-batch, same ruling as decimalOf).
const scaledContinuation = (rest) =>
  /^,\d/.test(rest) || /^\.\d/.test(rest)
  || /^\s*(?:bn|billion|million|thousand|[kmb])\b/i.test(rest);

export function canonicalizeNumbers(text) {
  let s = asciiDigits(String(text ?? ''))
    .replace(/[\u200b\u200c\u200d\ufeff]/g, '')        // zero-width
    .replace(/[\u00a0\u202f\u2009]/g, ' ');          // NBSP / narrow / thin space
  s = canonicalSpelled(s);
  // Compound dollar symbols first (closeout A4): "C$500" is CAD, and
  // every later pass would otherwise see a bare "$500" and call it
  // USD. The code comes from currencyCode, never from the $ branch.
  s = s.replace(/(?<![a-z])(ca\$|c\$|a\$|nz\$|hk\$|s\$|r\$|us\$)\s*(-?[0-9][0-9,. ']*[0-9]|-?[0-9])/gi,
    (whole, sym, num, off, str) => {
      if (scaledContinuation(str.slice(off + whole.length))) return whole;
      const v = parseNumberToken(num);
      return v === null ? whole : fmtCanonical(v, decimalOf(num)) + currencyCode(sym); });
  // Code-before compounds (A4 narrow fix): "AUD$500" names Australian
  // dollars — the ISO code precedes the symbol. The enumerated codes
  // canonicalize to their own code, treated exactly like the
  // symbol-before forms above; any OTHER three-letter code in front
  // of a $ amount is still an explicit marker — unenumerated or
  // conflicting — and goes 'xcur', never USD and never unmarked.
  // Without this pass the bare-$ pass below rewrote the "$500"
  // inside "AUD$500" as "500usd" and the code was ignored downstream,
  // so a foreign amount passed as USD.
  s = s.replace(/(?<![a-z])([a-z]{3})\$\s*(-?[0-9][0-9,. ']*[0-9]|-?[0-9])/gi,
    (whole, code, num, off, str) => {
      if (scaledContinuation(str.slice(off + whole.length))) return whole;
      const v = parseNumberToken(num);
      if (v === null) return whole;
      const c = CODE_BEFORE_DOLLAR[code.toLowerCase()];
      return fmtCanonical(v, decimalOf(num)) + (c ?? 'xcur'); });
  // Accounting negative and signed currency: "($500)", "-$500", "$-500"
  // all become "-$500" — sign normalized, currency marker kept (CG-59).
  s = s.replace(/\(\s*([$€£¥￥₹₽₩])\s*([0-9][0-9,. ']*?)\s*\)|([$€£¥￥₹₽₩])\s*\(\s*([0-9][0-9,. ']*?)\s*\)/g,
    (_, a, b, c, d) => `-${a ?? c}${(b ?? d).trim()}`);
  // The marker must be captured to be re-emitted: this replace once
  // referenced $1 with no group in the pattern, which turned "$-500"
  // into the literal "-$1500" (Dot R2 A4).
  s = s.replace(/([$€£¥￥₹₽₩])\s*-\s*/g, '-$1').replace(/-\s*([$€£¥￥₹₽₩])\s*/g, '-$1');
  // Suffixed magnitudes: 1.5k, $2m, 3 thousand (currency-gated inside
  // parseNumberToken for bare m/b; the token regex keeps the marker).
  s = s.replace(/([$€£¥￥₹₽₩]\s*)?(-?[0-9][0-9,.']*)\s*(bn|billion|million|thousand|k|m|b)\b/g,
    (whole, cur, num, suf) => {
      const tok = `${cur ?? ''}${num}${suf}`;
      const v = parseNumberToken(tok);
      return v === null ? whole : fmtCanonical(v, decimalOf(tok)) + currencyCode(cur ?? '');
    });
  // Currency-adjacent plain numbers, then grouped/decimal numbers anywhere.
  s = s.replace(/(-?[$€£¥￥₹₽₩]\s*[0-9][0-9,. ']*[0-9]|-?[$€£¥￥₹₽₩]\s*[0-9])/g,
    (whole, _g, off, str) => {
      if (scaledContinuation(str.slice(off + whole.length))) return whole;
      const v = parseNumberToken(whole);
      return v === null ? whole : fmtCanonical(v, decimalOf(whole)) + currencyCode(whole); });
  s = s.replace(/\b(-?[0-9][0-9,. ']*[0-9]|-?[0-9])\s*(usd|eur|gbp|dollars?|euros?|pounds?|cad|jpy|cny|rmb|aud|nzd|chf|hkd|sgd|yen|yuan|inr|brl|krw|mxn|zar|sek|nok|dkk|pln|twd|thb|rub|rupees?|baht|pesos?)\b/g,
    (_, n, u, off, str) => {
      if (scaledContinuation(str.slice(off + _.length))) return _;
      const v = parseNumberToken(n);
      return v === null ? n : fmtCanonical(v, decimalOf(n)) + currencyCode(u); });
  s = s.replace(/\b(usd|eur|gbp|cad|jpy|cny|aud|nzd|chf|hkd|sgd|inr|brl|krw|mxn|zar|sek|nok|dkk|pln|twd|thb|rub)\s+(-?[0-9][0-9,. ']*[0-9]|-?[0-9])/g,
    (_, u, n, off, str) => {
      if (scaledContinuation(str.slice(off + _.length))) return _;
      const v = parseNumberToken(n);
      return v === null ? n : fmtCanonical(v, decimalOf(n)) + currencyCode(u); });
  // A currency symbol outside the recognized table (closeout A4) is
  // still a marker: it canonicalizes to 'xcur', so the number can
  // never pass as unmarked or as a supported currency. Recognized
  // block symbols (₩ € ₹ ₽) are owned by the passes above.
  s = s.replace(/(-?[₠-⃏]\s*[0-9][0-9,. ']*[0-9]|-?[₠-⃏]\s*[0-9])/g,
    (whole) => {
      const sym = /[₠-⃏]/.exec(whole)[0];
      if ('₩€₹₽'.includes(sym)) return whole;
      const v = parseNumberToken(whole.replace(/[₠-⃏]/g, ''));
      return v === null ? whole : fmtCanonical(v, decimalOf(whole.replace(/[₠-⃏]/g, ''))) + 'xcur';
    });
  // Bare grouped / decimal forms: 1,000 / 1.000,00 / 1 000 / 1000.00 / 1,5.
  // The lookarounds keep versions (1.2.3), dates (2026-12-19), and
  // key-like tokens (pay-142) out: a separator must be grouping-shaped.
  s = s.replace(/(?<![0-9a-z.\/-])(-?\d{1,3}(?:[.,' ]\d{3})+(?:[.,]\d+)?|-?\d+[.,]\d+)(?![0-9a-z.\/-])/g,
    (whole, _g, off, str) => {
      if (scaledContinuation(str.slice(off + whole.length))) return whole;
      const v = parseNumberToken(whole);
      return v === null ? whole : fmtCanonical(v, decimalOf(whole)); });
  s = s.replace(/([0-9])\s+percent\b/g, '$1%');
  return s;
}

export function normalizeText(text) {
  const base = String(text ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')              // HTML comments
    .replace(/<ac:[^>]*>[\s\S]*?<\/ac:[^>]*>/gi, ' ') // Confluence macro bodies w/ params
    .replace(/<[^>]+>/g, ' ')                       // remaining tags
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/[*_`#>]/g, ' ')                       // markdown emphasis/headers/quotes
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return canonicalizeNumbers(base).replace(/\s+/g, ' ').trim();
}

export function anchorHash(text) {
  return sha256Hex(normalizeText(text));
}

// Extract the value a pattern binds, from canonicalized text: the
// number plus the currency code written with it, if any (CG-59). The
// stored pattern may predate canonicalization (legacy bindings capture
// "([0-9][0-9,]*)" after a literal \$), so extraction never trusts the
// capture's width: it re-reads the full canonical token at the capture
// site, honours an immediately-preceding minus, and — when the pattern
// no longer matches at all — falls back to the first number after the
// pattern's literal label within the same sentence. Returns null when
// nothing defensible is found: callers treat that as fail-closed,
// never as "premise still holds".
export function extractValue(text, pattern) {
  const canon = normalizeText(text);
  // A value beyond the declared precision bound anywhere in the
  // section makes extraction indeterminate (closeout A4): the section
  // states something VOID cannot represent exactly, so it extracts
  // nothing rather than a rounded neighbour.
  if (canon.includes('indeterminate:')) return null;
  let hit = matchValue(canon, pattern);
  if (hit === undefined) hit = fallbackValue(canon, pattern);
  if (!hit) return null;
  // CG-28 reopened (Round 2 A1): the located value is only the answer
  // if the whole section agrees with it. The same label stated again
  // anywhere in the section — another clause, another sentence — with
  // a different value or currency makes the section ambiguous, and an
  // ambiguous section has no extractable value.
  const label = labelOf(pattern);
  if (label && !sectionAgrees(canon, label, hit)) return null;
  return hit;
}

export function extractNumber(text, pattern) {
  const hit = extractValue(text, pattern);
  return hit ? hit.value : null;
}

// The literal label a pattern binds ("refund cap" from
// "refund cap[^0-9$]{0,24}..."), or null when it has none worth using.
function labelOf(pattern) {
  const label = String(pattern).split(/[[\\(]/)[0].trim().toLowerCase();
  return label.length >= 3 ? label : null;
}

// Currency code suffixed to the canonical token ending at `end`
// ("500usd" -> 'usd'), or null when the value was written unmarked.
function currencySuffixAt(canon, end) {
  // Every code canonicalizeNumbers can suffix — including the
  // explicit foreign markers (Dot R2 A4) and the indeterminate
  // 'xcur' (closeout A4), which must stay visible here or they would
  // read as unmarked numbers downstream.
  const m = /^(?:xcur|usd|eur|gbp|jpy|cad|cny|aud|nzd|chf|hkd|sgd|inr|brl|krw|mxn|zar|sek|nok|dkk|pln|twd|thb|rub)/
    .exec(canon.slice(end, end + 4));
  return m ? m[0] : null;
}

// A token ending at `end` is only the PREFIX of a longer writing
// when the text continues it as more number: ".5" / ",5" (a further
// separator group or a decimal tail the reader did not consume), or
// a letter that does not start a currency code ("500usd" is a whole
// value with its code; "500x" is a fragment of something else).
// Reading the prefix as the value fabricates a number the author
// never wrote: canonicalizeNumbers already passes such forms through
// unrewritten (CG-76), so every extraction scan must refuse them
// too — "$2.500.000k" is not 2.5 (CG-77).
function partialContinuation(canon, end) {
  const rest = canon.slice(end, end + 5);
  if (/^[.,][0-9]/.test(rest)) return true;
  if (/^[a-z]/.test(rest) && !currencySuffixAt(canon, end)) return true;
  return false;
}

// Pattern-match path. Returns a hit, null when a located candidate
// fails its guard (final — the fallback would only find the same
// number again), or undefined when the pattern does not locate a
// candidate at all and the fallback gets its turn.
function matchValue(canon, pattern) {
  let m = null;
  try { m = canon.match(new RegExp(pattern, 'id')); } catch { m = null; }
  // A match whose gap crosses a sentence boundary ("refund cap policy
  // reviewed. In 2026...") bound an unrelated number; reject it and let
  // the same-sentence fallback decide (fail-closed if it finds none).
  if (m && m.indices?.[1]
      && /\.\s+[a-z]/.test(canon.slice(m.indices[0][0], m.indices[1][0]))) {
    m = null;
  }
  if (m && m[1] !== undefined && m.indices?.[1]) {
    const start = m.indices[1][0];
    const token = /^-?[0-9]+(?:\.[0-9]+)?/.exec(canon.slice(start));
    if (token) {
      let value = Number(token[0]);
      if (value > 0 && canon[start - 1] === '-') value = -value;
      if (!Number.isFinite(value)) return null;
      // The token regex stops at the first separator it cannot
      // consume; if the writing continues past it, this candidate is
      // a prefix, not the value — refuse, never partially read.
      if (partialContinuation(canon, start + token[0].length)) return null;
      return guardCandidate(canon, m.indices[0][0], start + token[0].length)
        ? { value, currency: currencySuffixAt(canon, start + token[0].length) }
        : null;
    }
    const parsed = parseNumberToken(m[1]);
    if (parsed !== null) {
      if (partialContinuation(canon, m.indices[1][1])) return null;
      return guardCandidate(canon, m.indices[0][0], m.indices[1][1])
        ? { value: parsed, currency: currencySuffixAt(canon, m.indices[1][1]) }
        : null;
    }
  }
  return undefined;
}

// Fallback: first defensible number after the pattern's literal label
// inside the label's clause, guarded the same way as a pattern match.
// The token scan shares firstValueToken's judgement about fragments
// and date roles (closeout A1): "the refund cap in 2027 is $500"
// binds 500 — the year dates the clause, it is not the cap.
function fallbackValue(canon, pattern) {
  const label = labelOf(pattern);
  if (!label) return null;
  const at = canon.indexOf(label);
  if (at < 0) return null;
  const { end } = clauseAround(canon, at, at + label.length);
  const after = at + label.length;
  const slice = canon.slice(after, end);
  let num = null;
  for (const t of slice.matchAll(NUMBER_TOKEN())) {
    const tStart = after + t.index;
    const tEnd = tStart + t[0].length;
    if (isFragment(canon, tStart, tEnd)) continue;
    if (isDateFragment(canon, tStart, tEnd)) continue;
    if (partialContinuation(canon, tEnd)) continue;
    if (isYearToken(t[0]) && !currencySuffixAt(canon, tEnd)
        && inYearRole(canon, tStart, tEnd)) continue;
    num = t;
    break;
  }
  if (!num) return null;
  const tokenEnd = after + num.index + num[0].length;
  return guardCandidate(canon, at, tokenEnd)
    ? { value: Number(num[0]), currency: currencySuffixAt(canon, tokenEnd) }
    : null;
}

// CG-28: fail closed when the clause that carries the bound number
// negates it ("no refund cap (was $500)", "unlimited (previously $500)")
// or offers a competing value for the same label ("$500, or $50,000 for
// enterprise"). A clause ends at ';', a newline, or a '.' that is not a
// decimal point (so "1.5" inside a number never splits a clause).
const CLAUSE_SEP = /[;\n]|\.(?![0-9])/g;
const NUMBER_TOKEN = () => /-?[0-9]+(?:\.[0-9]+)?/g;
// Negation splits by position (Duet R2, kept by Dot R2). Generic
// negations (no / not / never / none) count only BEFORE the value:
// after a stated value they are ordinary prose ("$500 per order, no
// exceptions", "$500, not negotiable") and must not erase it. Words
// that negate the bound itself count on both sides ("no refund cap
// (was $500)", "$500 is no longer in effect", "$500, now unlimited").
const NEGATION_GENERIC = /\b(no|not|never|none)\b/;
const NEGATION_BOUND = /\b(removed|removal|unlimited|uncapped|waived|lifted|abolished|dropped|eliminated|rescinded|no longer)\b/;
const UNIT_AFTER = /^\s*(?:%|(?:(?:business|calendar)\s+)?(?:days?|hours?|weeks?|months?|years?|percent|users?|seats?|orders?|items?|people|customers?)\b)/;

function clauseAround(canon, labelAt, tokenEnd) {
  let start = 0;
  for (const sep of canon.slice(0, labelAt).matchAll(CLAUSE_SEP)) {
    start = sep.index + sep[0].length;
  }
  const rest = canon.slice(tokenEnd);
  const next = rest.search(/[;\n]|\.(?![0-9])/);
  const end = next < 0 ? canon.length : tokenEnd + next;
  return { start, end };
}

// Tokens that look numeric but are not values competing with the bound
// number: a bare year ("cap $500 in 2027" — the year dates the
// sentence, it does not restate the cap) and the fragments of a date
// or version ("2027-01-01", "1.2.3"), which canonicalization
// deliberately leaves untouched.
const isYearToken = (tok) => /^(?:19|20)\d{2}$/.test(tok);
// Shape alone does not make a token a year (closeout A1): "the limit
// is 2027 items" states a threshold, and a section that restates a cap
// with a different four-digit number disagrees with it — skipping the
// token by shape alone extracted the first value silently. A bare
// year-shaped token is a year only in a DATE ROLE: governed by a date
// preposition ("in 2027", "by 2027", "during 2027"), or adjacent to a
// month name ("December 2027", "2027 January"). Everywhere else — in
// particular in a bound label's value position — it is a value.
const MONTH_NAME = '(?:january|february|march|april|may|june|july|'
  + 'august|september|october|november|december)';
// Date governance (final fix, Duet N2): the original vocabulary
// (in/by/during/since/until/from, month adjacency) missed the other
// forms a spec author plausibly writes next to a value — "as of
// 2027", "through 2027", "starting 2027", "before 2028", "for
// fiscal year 2027" — and the year was then read as a competing
// value, voiding an unchanged bound. The preposition may govern the
// year through a "the / fiscal / calendar / fy / year" chain ("in
// the year 2027", "for fiscal year 2027"); a bare "fiscal year" /
// "calendar year" / "fy" directly before the year is a date role on
// its own, as are a month-day date ("January 1, 2027") and a
// quarter/half marker ("from Q1 2027"). Canonical text preserves
// case, so these are case-insensitive.
const DATE_PREP_BEFORE = new RegExp(
  '\\b(?:in|by|during|since|until|from|through|thru|till|starting|'
  + 'beginning|commencing|before|after|for|on|effective|as\\s+of)'
  + '\\s+(?:the\\s+)?(?:(?:fiscal|calendar)\\s+)?(?:fy\\s*)?(?:year\\s+)?$',
  'i');
const FISCAL_YEAR_BEFORE = /\b(?:fiscal|calendar)\s+year\s+$|\bfy\s*$/i;
const MONTH_DAY_BEFORE = new RegExp(`\\b${MONTH_NAME}\\s+\\d{1,2},\\s*$`, 'i');
const QUARTER_BEFORE = /(?:^|[\s(])[qh][1-4]\s+(?:of\s+)?$/i;
const QUARTER_WORD_BEFORE = /\b(?:quarter|half)\s+(?:of\s+)?$/i;
const MONTH_BEFORE = new RegExp(`${MONTH_NAME}\\s+$`, 'i');
const MONTH_AFTER = new RegExp(`^\\s+${MONTH_NAME}\\b`, 'i');
function inYearRole(canon, tStart, tEnd) {
  const before = canon.slice(Math.max(0, tStart - 40), tStart);
  if (DATE_PREP_BEFORE.test(before) || FISCAL_YEAR_BEFORE.test(before)
      || MONTH_DAY_BEFORE.test(before) || QUARTER_BEFORE.test(before)
      || QUARTER_WORD_BEFORE.test(before) || MONTH_BEFORE.test(before)) {
    return true;
  }
  if (MONTH_AFTER.test(canon.slice(tEnd, tEnd + 20))) return true;
  // A year inside a parenthetical annotation — "(policy 2026)", or a
  // year-only "(2026)" — annotates the sentence; it does not restate
  // the bound value. The text before the token inside the paren must
  // be a short word-only label, or nothing with the paren closing
  // right after the year: in "($2,000 for enterprise)" the value
  // comes first inside the paren and more text follows it, so that
  // token is not exempted here and still competes.
  const open = before.lastIndexOf('(');
  if (open >= 0 && !before.slice(open).includes(')')) {
    const inner = before.slice(open + 1);
    if (/^[a-zA-Z][a-zA-Z\s-]*$/.test(inner)
        || (inner.trim() === ''
            && /^\s*\)/.test(canon.slice(tEnd, tEnd + 4)))) {
      return true;
    }
  }
  return false;
}
// Numeric fragments of a written-out date — the day in "January 1,
// 2027" or "1 January 2027", and the digit glued to a quarter/half
// letter in "Q1 2027" — are not values competing with the bound
// number (final fix, Duet N2). The year completing such a date is
// inYearRole's business (MONTH_DAY_BEFORE / QUARTER_BEFORE); these
// fragments are not year-shaped, so the year-role test never sees
// them and the token scans must skip them explicitly.
const MONTH_DAY_AFTER = /^\s*,\s*(?:19|20)\d{2}\b/;
const DAY_MONTH_AFTER = new RegExp(
  `^\\s+${MONTH_NAME}\\s+(?:19|20)\\d{2}\\b`, 'i');
function isDateFragment(canon, tStart, tEnd) {
  const tok = canon.slice(tStart, tEnd);
  if (/^\d{1,2}$/.test(tok)) {
    const before = canon.slice(Math.max(0, tStart - 16), tStart);
    const after = canon.slice(tEnd, tEnd + 24);
    if (MONTH_BEFORE.test(before) && MONTH_DAY_AFTER.test(after)) {
      return true;                       // "January 1, 2027"
    }
    if (DAY_MONTH_AFTER.test(after)) return true;  // "1 January 2027"
  }
  if (/^[1-4]$/.test(tok) && /[qh]$/i.test(canon.slice(tStart - 1, tStart))
      && !/[a-z0-9]/i.test(canon[tStart - 2] ?? '')) {
    return true;                         // the "1" in "Q1"
  }
  return false;
}
function isFragment(canon, start, end) {
  const before = canon[start - 1] ?? '';
  const before2 = canon[start - 2] ?? '';
  const after = canon[end] ?? '';
  const after2 = canon[end + 1] ?? '';
  if (/[0-9]/.test(before)) return true;
  if ((before === '-' || before === '/' || before === '.')
      && /[0-9]/.test(before2)) return true;
  if ((after === '-' || after === '/' || after === '.')
      && /[0-9]/.test(after2)) return true;
  return false;
}

// First value-shaped token in canon[from, to): skips years, date /
// version fragments, and unit-qualified counts ("5 business days" is
// a duration, not a competing cap). Returns { value, currency } or null.
function firstValueToken(canon, from, to) {
  const slice = canon.slice(from, to);
  for (const t of slice.matchAll(NUMBER_TOKEN())) {
    const tStart = from + t.index;
    const tEnd = tStart + t[0].length;
    if (isFragment(canon, tStart, tEnd)) continue;
    if (isDateFragment(canon, tStart, tEnd)) continue;
    if (partialContinuation(canon, tEnd)) continue;
    // A currency-marked number is an amount, never a year (Dot R2
    // A1): "$2027" is two thousand dollars, whatever the calendar
    // says. A bare four-digit token is a year only in a date role
    // (closeout A1); in the value position right after the label it
    // IS the stated value, units and all ("the limit is 2027 items").
    if (isYearToken(t[0]) && !currencySuffixAt(canon, tEnd)) {
      if (inYearRole(canon, tStart, tEnd)) continue;
      return { value: Number(t[0]), currency: null, end: tEnd };
    }
    if (UNIT_AFTER.test(slice.slice(t.index + t[0].length))) continue;
    return { value: Number(t[0]), currency: currencySuffixAt(canon, tEnd),
             end: tEnd };
  }
  return null;
}

function guardCandidate(canon, labelAt, tokenEnd) {
  const { start, end } = clauseAround(canon, labelAt, tokenEnd);
  // Before the value, any negation kills the candidate ("no refund
  // cap (was $500)"). After it, only bound-negations do ("$500 is no
  // longer in effect"); generic no/not after a stated value is prose
  // ("$500 per order, no exceptions") and the value stands.
  const before = canon.slice(start, tokenEnd);
  const after = canon.slice(tokenEnd, end);
  if (NEGATION_GENERIC.test(before) || NEGATION_BOUND.test(before)) {
    return false;
  }
  if (NEGATION_BOUND.test(after)) return false;
  const tail = canon.slice(tokenEnd, end);
  for (const t of tail.matchAll(NUMBER_TOKEN())) {
    const tStart = tokenEnd + t.index;
    const tEnd = tStart + t[0].length;
    if (isFragment(canon, tStart, tEnd)) continue;
    if (isDateFragment(canon, tStart, tEnd)) continue;
    if (isYearToken(t[0]) && !currencySuffixAt(canon, tEnd)) {
      // A year in a date role, or a unit-qualified count, is not a
      // competing value; a bare four-digit number with neither is
      // (closeout A1 — shape alone no longer exempts it).
      if (inYearRole(canon, tStart, tEnd)) continue;
      if (UNIT_AFTER.test(tail.slice(t.index + t[0].length))) continue;
      return false;
    }
    const afterToken = tail.slice(t.index + t[0].length);
    if (!UNIT_AFTER.test(afterToken)) return false;   // competing value
  }
  return true;
}

// CG-28 (Round 2 A1): section-wide agreement for one label. Every
// restatement of the label in the section — found by the exact label
// or a one-character-deletion variant, so a typo'd restatement
// ("Refun cap $5,000") still counts — must state the primary's value
// and currency. A restatement under a negation, or with a different
// value, makes the section ambiguous: no extraction. Restatements
// with no value of their own ("the refund cap applies per order")
// state nothing and are ignored — unless they negate the bound
// itself ("refund cap is now unlimited"), which withdraws it.
function sectionAgrees(canon, label, primary) {
  const variants = new Set([label]);
  for (let i = 0; i < label.length; i++) {
    variants.add(label.slice(0, i) + label.slice(i + 1));
  }
  const mine = `${primary.value}|${primary.currency ?? ''}`;
  for (const v of variants) {
    if (v.length < 3) continue;
    let at = canon.indexOf(v);
    while (at >= 0) {
      const { start, end } = clauseAround(canon, at, at + v.length);
      const tok = firstValueToken(canon, at + v.length, end);
      if (tok) {
        // Same positional split as guardCandidate: generic negation
        // before the restated value, bound-negation on either side.
        if (NEGATION_GENERIC.test(canon.slice(start, tok.end))
            || NEGATION_BOUND.test(canon.slice(start, end))) return false;
        if (`${tok.value}|${tok.currency ?? ''}` !== mine) return false;
      } else if (NEGATION_BOUND.test(canon.slice(at + v.length, end))) {
        // A restatement can withdraw the bound without naming a new
        // number ("refund cap is now unlimited") — no token must not
        // mean no check (Dot R2 A1).
        return false;
      }
      at = canon.indexOf(v, at + 1);
    }
  }
  return true;
}

// Pattern fragment for new bindings. Patterns run against canonicalized
// text (no currency symbols, no grouping separators), so the capture is
// a plain signed decimal; extractNumber still re-reads the full token.
export const NUMBER_CAPTURE = '(-?[0-9]+(?:\\.[0-9]+)?)';
export const evidencePattern = (label) =>
  `${label}[^0-9-]{0,24}${NUMBER_CAPTURE}`;
