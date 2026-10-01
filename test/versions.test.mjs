/**
 * The version ledger's rules.
 *
 * These are the rules behind the `x/n` control, so the tests are mostly about
 * what must *not* happen: a duplicate sibling, a version the ledger cannot
 * justify, a pruned entry that comes back.
 *
 * @module dsh-chat-enhance/test/versions
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  LEDGER_VERSION,
  MAX_VERSIONS_PER_ANCHOR,
  anchorsOf,
  cloneLedger,
  emptyLedger,
  familyOf,
  mergeLedgers,
  normalizeLedger,
  reconcile,
  recordFork,
  versionNumber,
  versionsAt,
} from '../lib/versions.js';

test('an empty ledger is well-formed and reports nothing', () => {
  const ledger = emptyLedger();
  assert.equal(ledger.version, LEDGER_VERSION);
  assert.deepEqual(ledger.families, {});
  assert.deepEqual(versionsAt(ledger, 'root', 4), []);
  assert.equal(versionNumber(ledger, 'root', 4, 'a'), 0);
  assert.equal(familyOf(ledger, 'a'), null);
});

test('recordFork keeps siblings in record order and is idempotent', () => {
  let ledger = emptyLedger();
  ledger = recordFork(ledger, { familyRoot: 'root', anchorSeq: 7, childId: 'b' });
  ledger = recordFork(ledger, { familyRoot: 'root', anchorSeq: 7, childId: 'a' });
  assert.deepEqual(versionsAt(ledger, 'root', 7), ['b', 'a']);

  // Recording the same (family, anchor, child) twice must not add a version: the
  // UI would otherwise claim a branch exists that nobody opened.
  ledger = recordFork(ledger, { familyRoot: 'root', anchorSeq: 7, childId: 'a' });
  assert.deepEqual(versionsAt(ledger, 'root', 7), ['b', 'a']);
});

test('recordFork never mutates its input', () => {
  const before = recordFork(emptyLedger(), { familyRoot: 'root', anchorSeq: 1, childId: 'x' });
  const frozen = JSON.stringify(before);
  const after = recordFork(before, { familyRoot: 'root', anchorSeq: 1, childId: 'y' });
  assert.equal(JSON.stringify(before), frozen);
  assert.notEqual(after, before);
});

test('recordFork rejects inputs that cannot describe a fork', () => {
  const ledger = emptyLedger();
  assert.equal(recordFork(ledger, { familyRoot: '', anchorSeq: 1, childId: 'a' }), ledger);
  assert.equal(recordFork(ledger, { familyRoot: 'root', anchorSeq: 1, childId: '' }), ledger);
  assert.equal(recordFork(ledger, { familyRoot: 'root', anchorSeq: -1, childId: 'a' }), ledger);
  assert.equal(recordFork(ledger, { familyRoot: 'root', anchorSeq: 1.5, childId: 'a' }), ledger);
});

test('anchorsOf returns anchors in ascending order and skips empty ones', () => {
  let ledger = emptyLedger();
  ledger = recordFork(ledger, { familyRoot: 'root', anchorSeq: 30, childId: 'c' });
  ledger = recordFork(ledger, { familyRoot: 'root', anchorSeq: 10, childId: 'a' });
  ledger = recordFork(ledger, { familyRoot: 'root', anchorSeq: 20, childId: 'b' });
  assert.deepEqual(
    anchorsOf(ledger, 'root').map(([seq]) => seq),
    [10, 20, 30],
  );
});

test('versionNumber is 1-based and 0 for an unknown session', () => {
  let ledger = emptyLedger();
  ledger = recordFork(ledger, { familyRoot: 'root', anchorSeq: 5, childId: 'first' });
  ledger = recordFork(ledger, { familyRoot: 'root', anchorSeq: 5, childId: 'second' });
  assert.equal(versionNumber(ledger, 'root', 5, 'first'), 1);
  assert.equal(versionNumber(ledger, 'root', 5, 'second'), 2);
  assert.equal(versionNumber(ledger, 'root', 5, 'stranger'), 0);
});

test('familyOf finds the family from either the root or a sibling', () => {
  let ledger = emptyLedger();
  ledger = recordFork(ledger, { familyRoot: 'root', anchorSeq: 2, childId: 'child' });
  assert.equal(familyOf(ledger, 'root'), 'root');
  assert.equal(familyOf(ledger, 'child'), 'root');
  assert.equal(familyOf(ledger, 'other'), null);
});

test('normalizeLedger keeps only entries that can be acted on', () => {
  const normalized = normalizeLedger({
    families: {
      good: { '4': ['a', 'b'], '-1': ['x'], bad: ['y'], '6': 'nope' },
      '': { '1': ['z'] },
      alsoGood: { '2': ['m', 'm', '', 7] },
      empty: {},
    },
  });
  assert.deepEqual(Object.keys(normalized.families).sort(), ['alsoGood', 'good']);
  assert.deepEqual(normalized.families.good, { '4': ['a', 'b'] });
  // Duplicates and unusable ids are dropped rather than shown twice.
  assert.deepEqual(normalized.families.alsoGood, { '2': ['m'] });
});

test('normalizeLedger tolerates arbitrary junk without throwing', () => {
  for (const junk of [null, undefined, 3, 'x', [], { families: null }, { families: [] }, { families: { a: 'b' } }]) {
    const normalized = normalizeLedger(junk);
    assert.equal(normalized.version, LEDGER_VERSION);
    assert.equal(typeof normalized.families, 'object');
  }
});

test('reconcile drops sessions that no longer exist and keeps the rest', () => {
  let ledger = emptyLedger();
  ledger = recordFork(ledger, { familyRoot: 'root', anchorSeq: 1, childId: 'alive' });
  ledger = recordFork(ledger, { familyRoot: 'root', anchorSeq: 1, childId: 'gone' });
  ledger = recordFork(ledger, { familyRoot: 'root', anchorSeq: 2, childId: 'alsoGone' });
  const pruned = reconcile(ledger, new Set(['alive', 'root']));
  assert.deepEqual(versionsAt(pruned, 'root', 1), ['alive']);
  assert.deepEqual(anchorsOf(pruned, 'root').map(([seq]) => seq), [1]);
});

test('mergeLedgers keeps base ordering and appends what only extra knows', () => {
  const base = recordFork(emptyLedger(), { familyRoot: 'root', anchorSeq: 1, childId: 'a' });
  const extra = recordFork(emptyLedger(), { familyRoot: 'root', anchorSeq: 1, childId: 'b' });
  const merged = mergeLedgers(base, extra);
  assert.deepEqual(versionsAt(merged, 'root', 1), ['a', 'b']);
});

test('the per-anchor version cap keeps the newest entries', () => {
  let ledger = emptyLedger();
  for (let index = 0; index < MAX_VERSIONS_PER_ANCHOR + 5; index += 1) {
    ledger = recordFork(ledger, { familyRoot: 'root', anchorSeq: 1, childId: `v${index}` });
  }
  const siblings = versionsAt(ledger, 'root', 1);
  assert.equal(siblings.length, MAX_VERSIONS_PER_ANCHOR);
  assert.equal(siblings.at(-1), `v${MAX_VERSIONS_PER_ANCHOR + 4}`);
  assert.equal(siblings.includes('v0'), false);
});

test('cloneLedger returns a detached copy', () => {
  const original = recordFork(emptyLedger(), { familyRoot: 'root', anchorSeq: 1, childId: 'a' });
  const copy = cloneLedger(original);
  copy.families.root['1'].push('b');
  assert.deepEqual(versionsAt(original, 'root', 1), ['a']);
});
