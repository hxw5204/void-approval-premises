// Scaled-decimal fix batch (39-scaled-decimal-fix-report.md). The
// 38-batch report flagged an out-of-scope observation and Phoenix
// ruled it MUST be fixed: a scaled writing with >=3 digits after the
// point was stolen by the European grouping reading — decimalOf read
// "6.001" as a grouped integer (6001) BEFORE applying the scale, so
// $6.001m canonicalized to 6001000000 (a 1000x misread on the core
// numeric path) and $1.234k to 1234000.
// Ruling: when a scale suffix (k/m/b, any case, or the spelled
// thousand/million/billion) is present, the grouping reading yields —
// the point is a decimal point. The bare-number contract does NOT
// move: a suffix-less "1.000" keeps the header's European-grouping
// design decision. Comma grouping is untouched either way, with or
// without a suffix ($1,234k stays 1234000, the current caliber).
// Tests were written first; the *-marked rows failed on 2d2fab0 for
// exactly the stated reason.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { canonicalizeNumbers, evidencePattern, extractNumber }
  from '../src/engine/normalize.js';
import { evaluatePredicate } from '../src/engine/predicates.js';

const spec = (value) => `Refund policy. The refund cap is ${value} per order.`;

test('scaled-decimal: >=3 decimal digits with a scale suffix read as decimals', () => {
  // * failed on 2d2fab0 (European grouping stole the token first)
  assert.equal(extractNumber(spec('$6.001m'), 'refund cap'), 6001000);
  assert.equal(extractNumber(spec('$1.234k'), 'refund cap'), 1234);
  assert.equal(extractNumber(spec('$1.000m'), 'refund cap'), 1000000);
  assert.equal(canonicalizeNumbers('cap $6.001m'), 'cap 6001000usd');
  assert.equal(canonicalizeNumbers('cap $1.234k'), 'cap 1234usd');
  // Case and spelled scales are the same suffix family.
  assert.equal(extractNumber(spec('$6.001M'), 'refund cap'), 6001000);
  assert.equal(extractNumber(spec('$6.001 million'), 'refund cap'), 6001000);
});

test('scaled-decimal: short scaled writings do not regress', () => {
  assert.equal(extractNumber(spec('$2.5m'), 'refund cap'), 2500000);
  assert.equal(extractNumber(spec('$4.1m'), 'refund cap'), 4100000);
  assert.equal(canonicalizeNumbers('cap $2.5m'), 'cap 2500000usd');
  assert.equal(canonicalizeNumbers('cap $4.1m'), 'cap 4100000usd');
});

test('scaled-decimal: the suffix-less European contract is unchanged', () => {
  // The header's design decision, pinned by pm-fixes at extract level:
  // a bare "1.000" is a grouped integer. Only a scale suffix makes
  // the grouping reading yield.
  assert.equal(extractNumber(spec('1.000'), 'refund cap'), 1000);
  assert.equal(extractNumber(spec('1.000,00'), 'refund cap'), 1000);
  assert.equal(canonicalizeNumbers('cap 1.000'), 'cap 1000');
});

test('scaled-decimal: comma grouping is untouched, with or without suffix', () => {
  assert.equal(extractNumber(spec('$4,100,000'), 'refund cap'), 4100000);
  assert.equal(extractNumber(spec('$1,234k'), 'refund cap'), 1234000);
  assert.equal(canonicalizeNumbers('cap $1,234k'), 'cap 1234000usd');
});

test('scaled-decimal: dual-separator scaled forms refuse instead of misreading', () => {
  // "6.001,5m" has no reading once the point is a decimal point; the
  // extractor refuses (null) rather than resurrecting the grouping
  // reading and answering 6001500000.
  assert.equal(extractNumber(spec('$6.001,5m'), 'refund cap'), null);
});

test('scaled-decimal: end to end, $6.001m judges exactly like $6,001,000', () => {
  const pat = evidencePattern('refund cap');
  const prem = { id: 'p1', type: 'evidence-anchor',
    statement: 'refund cap <= 10000000 (in spec#x)', capturedValue: 500,
    binding: { anchorId: 'spec#x', mode: 'extract-threshold', pattern: pat,
               op: '<=', value: 10000000, label: 'refund cap',
               currency: 'usd' } };
  const snap = (text) => ({ fields: {}, labels: [], links: [],
    linkedIssues: [],
    evidence: { 'spec#x': { text, accessible: true } } });
  const scaled = evaluatePredicate(prem,
    snap('The refund cap is $6.001m per order.'));
  const grouped = evaluatePredicate(prem,
    snap('The refund cap is $6,001,000 per order.'));
  assert.equal(scaled.holds, true);
  assert.deepEqual(
    { holds: scaled.holds, value: scaled.value ?? scaled.extracted ?? null },
    { holds: grouped.holds, value: grouped.value ?? grouped.extracted ?? null });
  // And both cross the same tighter bound together.
  const tight = { ...prem, binding: { ...prem.binding, value: 5000000 } };
  assert.equal(evaluatePredicate(tight,
    snap('The refund cap is $6.001m per order.')).holds, false);
  assert.equal(evaluatePredicate(tight,
    snap('The refund cap is $6,001,000 per order.')).holds, false);
});
