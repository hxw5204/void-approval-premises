// Final fix batch (38-final-fix-report.md). Duet's final review of
// head 2e565fb returned three items; Phoenix re-ran Duet's own probe
// script (final-probes.mjs) on the post-A4 head and adjudicated:
//   N2 (this file, ①) — REAL: 8 of the probe's dated-sentence rows
//     failed. CG-69 taught the extractor to distrust a bare four-digit
//     token unless it sits in a date role, but inYearRole's date
//     vocabulary was too narrow (in/by/during/since/until/from, month
//     adjacency). A spec that dates its own sentence in any other
//     common way — "as of 2027", "through 2027", "for fiscal year
//     2027", "(policy 2026)", "effective January 1, 2027",
//     "from Q1 2027" — made the year read as a competing value and
//     the bound value unfindable: a false VOID on an unchanged cap.
//   N3 (②) — copy counts, fixed in the docs themselves (no test).
//   N4 (③) — ALREADY FIXED by CG-73's decimalOf string-shift
//     refactor (probe rows F3.7/F3.8 pass); pinned here so the
//     scaled/grouped equivalence cannot regress silently.
// The guard itself is NOT reverted: the CG-69 controls (a four-digit
// threshold in value position IS a value; a competing restatement
// still kills extraction) are pinned below alongside the date rows.
// Tests were written first; the N2 date rows failed on 9d39a6e for
// exactly the stated reason.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { canonicalizeNumbers, evidencePattern, extractNumber }
  from '../src/engine/normalize.js';
import { evaluatePredicate } from '../src/engine/predicates.js';
import { anchorHash } from '../src/engine/index.js';

const capPremise = {
  id: 'p1', type: 'evidence-anchor',
  statement: 'refund cap <= 1000 (in spec#refund-policy)',
  binding: { anchorId: 'spec#refund-policy', mode: 'extract-threshold',
             pattern: evidencePattern('refund cap'), op: '<=', value: 1000,
             label: 'refund cap' },
};
const verdictOn = (text) => evaluatePredicate(capPremise, {
  fields: {}, linkedIssues: [], labels: [], links: [],
  evidence: { 'spec#refund-policy': { text, accessible: true } },
});

// --- ① N2: a date in the value's own sentence is not a second value --------

const BASE = 'Refund policy. The refund cap is $500 per order';
const DATED = [
  ['in 2027 (was already a date role)', `${BASE} in 2027.`],
  ['as of 2027', `${BASE} as of 2027.`],
  ['through 2027', `${BASE} through 2027.`],
  ['starting 2027', `${BASE} starting 2027.`],
  ['before 2028', `${BASE} before 2028.`],
  ['for fiscal year 2027', `${BASE} for fiscal year 2027.`],
  ['(policy 2026) parenthetical', `${BASE} (policy 2026).`],
  ['effective January 1, 2027', `${BASE}, effective January 1, 2027.`],
  ['from Q1 2027', `${BASE} from Q1 2027.`],
  ['next sentence: "Reviewed 2026."', `${BASE}. Reviewed 2026.`],
  ['next sentence: "Last updated December 2026."',
    `${BASE}. Last updated December 2026.`],
  ['next line: "Effective 2027."', `${BASE}.\nEffective 2027.`],
];
for (const [label, text] of DATED) {
  test(`N2-final: cap still extracts with date phrase — ${label}`, () => {
    const r = verdictOn(text);
    assert.equal(r.holds, true, `expected hold, got ${JSON.stringify(r)}`);
    assert.equal(r.currentValue, 500);
  });
}

test('N2-final: extractNumber agrees on the dated forms', () => {
  assert.equal(extractNumber(`${BASE} as of 2027.`, 'refund cap'), 500);
  assert.equal(extractNumber(`${BASE} through 2027.`, 'refund cap'), 500);
  assert.equal(extractNumber(
    `${BASE}, effective January 1, 2027.`, 'refund cap'), 500);
  assert.equal(extractNumber(`${BASE} from Q1 2027.`, 'refund cap'), 500);
});

// The CG-69 controls the fix must not reopen: guardCandidate stays.
test('N2-final: CG-69 controls still hold (guard not reverted)', () => {
  // A four-digit threshold in value position is a value, not a year.
  const c1 = verdictOn('The refund cap is 2027 items per order.');
  assert.equal(c1.currentValue, 2027);
  assert.equal(c1.holds, false);
  // "$2027" is two thousand dollars.
  const c2 = verdictOn('The refund cap is $2027 per order.');
  assert.equal(c2.currentValue, 2027);
  assert.equal(c2.holds, false);
  // A competing value offered for another segment still kills the
  // extraction, in both spellings Duet named.
  assert.equal(extractNumber(
    'The refund cap is $500 per order, or 2027 for enterprise.',
    'refund cap'), null);
  assert.equal(extractNumber(
    'The refund cap is $500 per order ($2,000 for enterprise).',
    'refund cap'), null);
});

// --- ③ N4 pins: scaled and grouped writings are the same number -----------

test('N4-final: scaled suffix and grouped digits canonicalize identically', () => {
  const pairs = [
    ['$4.1m', '$4,100,000'], ['$1.5k', '$1,500'], ['$2.75m', '$2,750,000'],
    ['$0.5k', '$500'], ['$9.99k', '$9,990'], ['$1.2b', '$1,200,000,000'],
    ['$3.33m', '$3,330,000'], ['$7.07k', '$7,070'], ['$12.5k', '$12,500'],
    ['$6.01m', '$6,010,000'],
  ];
  for (const [a, b] of pairs) {
    assert.equal(canonicalizeNumbers(`cap ${a}`),
                 canonicalizeNumbers(`cap ${b}`), `${a} vs ${b}`);
  }
  // A generated sweep in the probe's shape (compact): every scaled
  // writing whose exact value is an integer must match its grouped
  // writing, so a float-noise regression cannot slip back in.
  for (let i = 1; i <= 99; i++) {
    for (const [suf, mul] of [['k', 1e3], ['m', 1e6], ['b', 1e9]]) {
      for (const d of [1, 2]) {
        const s = (i / 10 ** d).toFixed(d);
        const n = Math.round(Number(s) * 10 ** d) * mul / 10 ** d;
        if (!Number.isInteger(n)) continue;
        assert.equal(canonicalizeNumbers(`cap $${s}${suf}`),
                     canonicalizeNumbers(
                       `cap $${n.toLocaleString('en-US')}`),
                     `${s}${suf}`);
      }
    }
  }
});

test('N4-final: the hash anchor cannot tell the two writings apart', () => {
  assert.equal(anchorHash('cap $1.5k'), anchorHash('cap $1,500'));
  assert.equal(anchorHash('cap $4.1m'), anchorHash('cap $4,100,000'));
});
