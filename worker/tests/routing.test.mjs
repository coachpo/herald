import assert from 'node:assert/strict';
import { test } from 'node:test';
import { messageSchema, routingSchema } from '../src/models.ts';
import { matchRules } from '../src/routing.ts';

const rule = (id, all, target_ids = [`${id}-target`], enabled = true) => ({ id, enabled, all, target_ids });
const match = (rules, input) =>
  matchRules(routingSchema.parse({ revision: 0, rules }).rules, messageSchema.parse(input));
const matchedIds = (rules, input) => match(rules, input).matchedRuleIds;

test('priority operators include their boundaries', () => {
  const rules = [
    rule('at-most-2', [{ field: 'priority', op: 'lte', value: 2 }]),
    rule('exactly-3', [{ field: 'priority', op: 'eq', value: 3 }]),
    rule('at-least-4', [{ field: 'priority', op: 'gte', value: 4 }]),
  ];
  assert.deepEqual([1, 2, 3, 4, 5].map((priority) => matchedIds(rules, { body: 'x', priority })), [
    ['at-most-2'], ['at-most-2'], ['exactly-3'], ['at-least-4'], ['at-least-4'],
  ]);
});

test('text operators are case-sensitive and keep surrounding spaces', () => {
  const rules = [
    rule('title-eq', [{ field: 'title', op: 'eq', value: 'Backup' }]),
    rule('title-prefix', [{ field: 'title', op: 'prefix', value: 'Back' }]),
    rule('body-contains', [{ field: 'body', op: 'contains', value: ' failed ' }]),
  ];
  assert.deepEqual(matchedIds(rules, { title: 'Backup', body: 'job failed today' }),
    ['title-eq', 'title-prefix', 'body-contains']);
  assert.deepEqual(matchedIds(rules, { title: 'backup', body: 'job FAILED today' }), []);
  assert.deepEqual(matchedIds(rules, { title: ' Backup', body: 'job failed' }), []);
  assert.deepEqual(matchedIds(rules, { title: 'Backup ', body: 'failed today' }), ['title-prefix']);
});

test('matching uses the receipt defaults for an omitted title and priority', () => {
  const rules = [
    rule('untitled', [{ field: 'title', op: 'eq', value: '' }]),
    rule('normal', [{ field: 'priority', op: 'eq', value: 3 }]),
    rule('empty-prefix', [{ field: 'body', op: 'prefix', value: '' }]),
  ];
  assert.deepEqual(matchedIds(rules, { body: 'x' }), ['untitled', 'normal', 'empty-prefix']);
});

test('every condition must match and disabled rules never match', () => {
  const both = [{ field: 'priority', op: 'gte', value: 4 }, { field: 'title', op: 'prefix', value: 'Alert' }];
  const rules = [rule('all', both), rule('disabled', [{ field: 'body', op: 'contains', value: 'x' }], ['spare'], false)];
  assert.deepEqual(match(rules, { title: 'Alert: disk', body: 'x', priority: 5 }), {
    matchedRuleIds: ['all'], targetIds: ['all-target'],
  });
  assert.deepEqual(match(rules, { title: 'Alert: disk', body: 'x', priority: 3 }), { matchedRuleIds: [], targetIds: [] });
  assert.deepEqual(match(rules, { title: 'Disk alert', body: 'x', priority: 5 }), { matchedRuleIds: [], targetIds: [] });
});

test('matched rule IDs keep rule order while targets form a sorted union', () => {
  const always = [{ field: 'priority', op: 'gte', value: 1 }];
  // Both rules select b, and the union is first seen as b, c, a: it must dedupe and sort.
  const rules = [rule('zeta', always, ['c', 'b']), rule('alpha', always, ['b', 'a', 'b'])];
  assert.deepEqual(match(rules, { body: 'x' }), { matchedRuleIds: ['zeta', 'alpha'], targetIds: ['a', 'b', 'c'] });
});

test('routing configurations reject empty, duplicate or mistyped rules', () => {
  const valid = rule('valid', [{ field: 'priority', op: 'eq', value: 3 }]);
  const invalid = [
    [valid, { ...valid }],
    [{ ...valid, all: [] }],
    [{ ...valid, target_ids: [] }],
    [{ ...valid, target_ids: [''] }],
    [{ ...valid, id: '' }],
    [{ ...valid, all: [{ field: 'priority', op: 'eq', value: 0 }] }],
    [{ ...valid, all: [{ field: 'priority', op: 'lte', value: 6 }] }],
    [{ ...valid, all: [{ field: 'priority', op: 'gte', value: 4.5 }] }],
    [{ ...valid, all: [{ field: 'priority', op: 'contains', value: 3 }] }],
    [{ ...valid, all: [{ field: 'title', op: 'gte', value: 'x' }] }],
    [{ ...valid, all: [{ field: 'sender', op: 'eq', value: 'x' }] }],
    [{ ...valid, all: [{ field: 'title', op: 'eq', value: 'x', ignore_case: true }] }],
    [{ ...valid, priority: 1 }],
  ];
  for (const rules of invalid) {
    assert.equal(routingSchema.safeParse({ revision: 0, rules }).success, false, JSON.stringify(rules));
  }
  assert.equal(routingSchema.safeParse({ revision: -1, rules: [] }).success, false);
  assert.deepEqual(routingSchema.parse({ revision: 0, rules: [{ ...valid, enabled: undefined }] }).rules[0].enabled, true);
});
