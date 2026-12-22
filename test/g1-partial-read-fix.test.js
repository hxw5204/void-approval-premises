// G1 fix batch (42-g1-fix-report.md, CG-77). Duet's final gate caught
// it and Phoenix reproduced it on 080a42e: CG-76 made
// canonicalizeNumbers pass ambiguous scaled forms through unrewritten
// ("$2.500.000k" stays "$2.500.000k"), but matchValue then read the
// token with /^-?[0-9]+(?:\.[0-9]+)?/ and never checked the character
// after it — so it answered the leading field only: "$2.500.000k"
// extracted as 2.5, and a premise "cap <= 1000" HELD against a cap
// written as two and a half billion (false green).
// Class rule (Duet's direction, verified green on his copy): a
// candidate whose token is immediately continued by ".digit",
// ",digit", or a letter that does not start a currency code is a
// PREFIX of a longer writing, not a value — extraction refuses it
// (fail-closed) instead of partially reading it. The same prefix
// judgement applies to the fallback / section-agreement token scans.
// Tests were written first; the *-marked groups failed on 080a42e for
// exactly the stated reason.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { canonicalizeNumbers, evidencePattern, extractNumber, extractValue }
  from '../src/engine/normalize.js';
import { evaluatePredicate } from '../src/engine/predicates.js';

const spec = (value) => `The refund cap is ${value} per order.`;
const pat = evidencePattern('refund cap');

test('g1: ambiguous scaled forms refuse instead of partially reading', () => {
  // * all seven returned their leading field on 080a42e (2.5, 1.234,
  // 1.234, 1, 1.234, 1.5, 12.345).
  for (const bad of ['$2.500.000k', '$1.234.567k', '$1.234.567m',
                     '$1.000.000k', '€1.234.567k', '$1.5.0k',
                     '$12.345.6k']) {
    assert.equal(extractValue(spec(bad), pat), null, bad);
    assert.equal(extractNumber(spec(bad), 'refund cap'), null, bad);
  }
});

test('g1: no false green — a <=1000 premise cannot hold on $2.500.000k', () => {
  const prem = { id: 'p1', type: 'evidence-anchor',
    statement: 'refund cap <= 1000 (in spec#x)', capturedValue: 500,
    binding: { anchorId: 'spec#x', mode: 'extract-threshold', pattern: pat,
               op: '<=', value: 1000, label: 'refund cap',
               currency: 'usd' } };
  const snap = (text) => ({ fields: {}, labels: [], links: [],
    linkedIssues: [],
    evidence: { 'spec#x': { text, accessible: true } } });
  const r = evaluatePredicate(prem, snap(spec('$2.500.000k')));
  assert.notEqual(r.holds, true);
});

test('g1: control group — unambiguous writings keep their exact values', () => {
  assert.deepEqual(extractValue(spec('$1.234.567'), pat),
    { value: 1234567, currency: 'usd' });
  assert.deepEqual(extractValue(spec('2.500.000'), pat),
    { value: 2500000, currency: null });
  assert.deepEqual(extractValue(spec('1.234.567,89'), pat),
    { value: 1234567.89, currency: null });
  assert.deepEqual(extractValue(spec('$6.001m'), pat),
    { value: 6001000, currency: 'usd' });
  assert.deepEqual(extractValue(spec('$1.234k'), pat),
    { value: 1234, currency: 'usd' });
  assert.deepEqual(extractValue(spec('$500'), pat),
    { value: 500, currency: 'usd' });
  assert.deepEqual(extractValue(spec('$5,000'), pat),
    { value: 5000, currency: 'usd' });
  // The bare European contract (CG-76) does not move.
  assert.deepEqual(extractValue(spec('1.000'), pat),
    { value: 1000, currency: null });
});

test('g1: canonicalization still passes the ambiguous forms through whole', () => {
  // The refusal lives at extraction; the canonicalizer must not
  // resurrect a value for these tokens either (CG-76 guard intact).
  assert.equal(canonicalizeNumbers('cap $2.500.000k'), 'cap $2.500.000k');
  assert.equal(canonicalizeNumbers('cap $1.5.0k'), 'cap $1.5.0k');
});
