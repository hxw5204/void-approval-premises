// A4 narrow fix (37-a4-narrow-fix-report.md). Dot's final review left
// one A4 residual open, reproduced end to end by Phoenix on 2e565fb:
//   extractValue('The refund cap is AUD$500 per order.', pat)
//     -> { value: 500, currency: 'usd' }        (wrong: it is AUD)
// and a USD-signed premise held against that spec (false green).
// Root cause in canonicalizeNumbers: the bare-$ pass rewrote the
// "$500" inside "AUD$500" to "500usd" and the AUD prefix was ignored
// downstream ("aud500usd"). currencyCode('AUD$500') already returned
// 'aud' — the code was right, the normalization layer was not.
// The same batch makes the precision contract true: the docs claimed
// "exact to 20 fractional digits", which IEEE-754 doubles cannot
// promise at every magnitude. 20 fractional digits is the input
// FORMAT bound; a value the double cannot represent exactly (its
// shortest rendering differs from the authored decimal) is
// indeterminate at extraction, never silently rounded to a neighbour.
// Tests were written first and failed on 2e565fb for exactly these
// reasons.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { evidencePattern, extractNumber, extractValue,
         normalizeText } from '../src/engine/normalize.js';
import { evaluatePredicate } from '../src/engine/predicates.js';

const CODE_BEFORE = [
  ['AUD', 'aud'], ['CAD', 'cad'], ['NZD', 'nzd'],
  ['HKD', 'hkd'], ['SGD', 'sgd'],
];

function usdPremise(pat) {
  return { id: 'p1', type: 'evidence-anchor',
    statement: 'refund cap <= 1000 (in spec#x)', capturedValue: 500,
    binding: { anchorId: 'spec#x', mode: 'extract-threshold', pattern: pat,
               op: '<=', value: 1000, label: 'refund cap', currency: 'usd' } };
}
function snapWith(text) {
  return { fields: {}, labels: [], links: [], linkedIssues: [],
    evidence: { 'spec#x': { text, accessible: true } } };
}

test('A4-narrow: code-before compounds extract as their own currency', () => {
  const pat = evidencePattern('refund cap');
  for (const [code, lower] of CODE_BEFORE) {
    assert.deepEqual(
      extractValue(`The refund cap is ${code}$500 per order.`, pat),
      { value: 500, currency: lower },
      `${code}$500 must extract as ${lower}, not usd`);
  }
  // Phoenix's exact reproduction, pinned at the canonical layer too.
  assert.equal(normalizeText('The refund cap is AUD$500 per order.'),
    'the refund cap is 500aud per order.');
});

test('A4-narrow: a code-before cap falsifies a USD binding, never holds', () => {
  const pat = evidencePattern('refund cap');
  for (const [code, lower] of CODE_BEFORE) {
    const r = evaluatePredicate(usdPremise(pat),
      snapWith(`The refund cap is ${code}$500 per order.`));
    assert.equal(r.holds, false, `${code}$500 must not pass as USD 500`);
    assert.deepEqual(r.currencyChange, { from: 'usd', to: lower });
  }
});

test('A4-narrow: USD$ is the enumerated dollar — it extracts and holds as USD', () => {
  const pat = evidencePattern('refund cap');
  assert.deepEqual(extractValue('The refund cap is USD$500 per order.', pat),
    { value: 500, currency: 'usd' });
  const r = evaluatePredicate(usdPremise(pat),
    snapWith('The refund cap is USD$500 per order.'));
  assert.equal(r.holds, true, 'USD$500 is USD 500 and within the cap');
});

test('A4-narrow: symbol-before compounds do not regress', () => {
  const pat = evidencePattern('refund cap');
  assert.deepEqual(extractValue('The refund cap is A$500 per order.', pat),
    { value: 500, currency: 'aud' });
  assert.deepEqual(extractValue('The refund cap is C$500 per order.', pat),
    { value: 500, currency: 'cad' });
});

test('A4-narrow: an unenumerated or conflicting code before $ is indeterminate', () => {
  const pat = evidencePattern('refund cap');
  // A code the table does not enumerate is still an explicit marker:
  // 'xcur', never USD and never unmarked.
  assert.deepEqual(extractValue('The refund cap is XYZ$500 per order.', pat),
    { value: 500, currency: 'xcur' });
  // EUR code with a dollar symbol is a conflicting marker, not USD.
  assert.deepEqual(extractValue('The refund cap is EUR$500 per order.', pat),
    { value: 500, currency: 'xcur' });
});

test('A4-narrow: precision — a large-magnitude value with many decimals is indeterminate', () => {
  const pat = evidencePattern('refund cap');
  // 18 integer digits plus decimals: no IEEE-754 double holds this
  // exactly, and the two authored neighbours below collapse to the
  // same double — extracting either would let the pair compare equal.
  assert.equal(
    extractValue('The refund cap is $123456789012345678.90 per order.', pat),
    null);
  assert.equal(
    extractValue('The refund cap is $123456789012345678.91 per order.', pat),
    null);
  // Past the 2^53 integer boundary the authored integer itself moves.
  assert.equal(extractNumber('The fee is $9007199254740993 per item.', 'fee'),
    null);
  assert.equal(extractNumber('The fee is $9007199254740992 per item.', 'fee'),
    9007199254740992);
  // Exactly representable values at large magnitude still extract.
  assert.deepEqual(extractValue('The refund cap is $123456789.5 per order.', pat),
    { value: 123456789.5, currency: 'usd' });
});
