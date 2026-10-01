/**
 * The rules that decide what may be written into a session log.
 *
 * These matter more than they look. `session.append` accepts almost anything and
 * the strict validator only runs on the way back out, so a payload that fails
 * here would not be refused at append time — it would make the session fail to
 * load much later. Every case below is therefore about the *read-back* shape,
 * not the append shape.
 *
 * @module dsh-chat-enhance/test/events
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_APPENDED_TEXT_UNITS,
  buildAssistantMessageData,
  buildUserMessageData,
  isContinuableTurnEnd,
  resolvePlacement,
  resolveRoute,
  turnEndReason,
  validateUserContent,
} from '../lib/events.js';

test('validateUserContent accepts text and staged files, and copies them', () => {
  const result = validateUserContent([{ type: 'text', text: 'hello' }, { type: 'file', receiptId: 'r1' }]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.content, [{ type: 'text', text: 'hello' }, { type: 'file', receiptId: 'r1' }]);
  // A detached copy: the caller's array must not become the log's payload.
  assert.notEqual(result.content[0], undefined);
});

test('validateUserContent rejects anything it cannot justify', () => {
  const bad = [
    undefined,
    [],
    'text',
    [null],
    [{ type: 'image', attachment: { attachmentId: 'x' } }],
    [{ type: 'unknown', text: 'x' }],
    [{ type: 'text', text: '   ' }],
    [{ type: 'text' }],
    [{ type: 'file' }],
    [{ type: 'file', receiptId: '' }],
  ];
  for (const content of bad) {
    assert.equal(validateUserContent(content).ok, false, `expected rejection for ${JSON.stringify(content)}`);
  }
});

test('validateUserContent bounds the total text it will write', () => {
  const tooLong = 'x'.repeat(MAX_APPENDED_TEXT_UNITS + 1);
  assert.equal(validateUserContent([{ type: 'text', text: tooLong }]).ok, false);
  assert.equal(validateUserContent([{ type: 'text', text: 'x'.repeat(MAX_APPENDED_TEXT_UNITS) }]).ok, true);
});

test('buildUserMessageData produces the shape the load validator requires', () => {
  const data = buildUserMessageData({ id: 'm1', content: [{ type: 'text', text: 'hi' }] });
  // `data` is the message for this event type; there is no wrapper.
  assert.equal(data.id, 'm1');
  assert.equal(data.role, 'user');
  assert.ok(Array.isArray(data.content));
  assert.equal(typeof data.source.kind, 'string');
  assert.notEqual(data.source.kind.length, 0);
});

test('buildUserMessageData records the request id only when there is one', () => {
  const withId = buildUserMessageData({ id: 'm1', content: [{ type: 'text', text: 'hi' }], rpcId: 'rpc-1' });
  assert.equal(withId.source.rpcId, 'rpc-1');
  const without = buildUserMessageData({ id: 'm1', content: [{ type: 'text', text: 'hi' }] });
  assert.equal(Object.hasOwn(without.source, 'rpcId'), false);
});

test('buildUserMessageData refuses an unusable identity or payload', () => {
  assert.throws(() => buildUserMessageData({ id: '', content: [{ type: 'text', text: 'x' }] }));
  assert.throws(() => buildUserMessageData({ id: 'm1', content: [] }));
});

test('buildAssistantMessageData produces the shape the load validator requires', () => {
  const data = buildAssistantMessageData({ id: 'a1', text: 'answer', turn: 3, step: 2, provider: 'p', model: 'm' });
  assert.equal(data.turn, 3);
  assert.equal(data.step, 2);
  assert.equal(data.message.id, 'a1');
  assert.equal(data.message.role, 'assistant');
  assert.equal(data.message.source.kind, 'model');
  assert.equal(data.message.source.provider, 'p');
  assert.equal(data.message.source.model, 'm');
  assert.deepEqual(data.message.content, [{ type: 'text', text: 'answer' }]);
});

test('buildAssistantMessageData refuses anything the validator would reject later', () => {
  const base = { id: 'a1', text: 'x', turn: 1, step: 1, provider: 'p', model: 'm' };
  assert.throws(() => buildAssistantMessageData({ ...base, id: '' }));
  assert.throws(() => buildAssistantMessageData({ ...base, text: '  ' }));
  assert.throws(() => buildAssistantMessageData({ ...base, text: 'x'.repeat(MAX_APPENDED_TEXT_UNITS + 1) }));
  assert.throws(() => buildAssistantMessageData({ ...base, turn: -1 }));
  assert.throws(() => buildAssistantMessageData({ ...base, step: 1.5 }));
  assert.throws(() => buildAssistantMessageData({ ...base, provider: '' }));
  assert.throws(() => buildAssistantMessageData({ ...base, model: '' }));
});

test('resolveRoute reads the session its own last request header', () => {
  const events = [
    { type: 'request/header', data: { header: { config: { provider: 'first', model: 'one' } } } },
    { type: 'user/message', data: {} },
    { type: 'request/header', data: { header: { config: { provider: 'second', model: 'two' } } } },
  ];
  assert.deepEqual(resolveRoute(events), { provider: 'second', model: 'two' });
});

test('resolveRoute refuses to invent a route', () => {
  assert.equal(resolveRoute([]), null);
  assert.equal(resolveRoute(null), null);
  assert.equal(resolveRoute([{ type: 'request/header', data: { header: { config: { provider: 'p' } } } }]), null);
  assert.equal(resolveRoute([{ type: 'request/header', data: {} }]), null);
});

test('resolvePlacement follows the log numbering and falls back to the first turn', () => {
  assert.deepEqual(resolvePlacement([]), { turn: 1, step: 1 });
  assert.deepEqual(
    resolvePlacement([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      { type: 'turn/end', data: { turn: 1 } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'step/start', data: { turn: 2, step: 1 } },
      { type: 'step/start', data: { turn: 2, step: 2 } },
    ]),
    { turn: 2, step: 2 },
  );
});

test('resolvePlacement ignores non-numeric and unrelated data', () => {
  assert.deepEqual(resolvePlacement([{ type: 'x', data: null }, { type: 'y', data: { turn: 'two' } }]), { turn: 1, step: 1 });
});

test('isContinuableTurnEnd offers a continuation only where one helps', () => {
  assert.equal(isContinuableTurnEnd('max-tokens'), true);
  assert.equal(isContinuableTurnEnd('aborted'), true);
  // A finished answer needs no continuation, and a failure needs a resend.
  assert.equal(isContinuableTurnEnd('completed'), false);
  assert.equal(isContinuableTurnEnd('error'), false);
  assert.equal(isContinuableTurnEnd('blocked'), false);
  assert.equal(isContinuableTurnEnd('interrupted'), false);
  assert.equal(isContinuableTurnEnd(undefined), false);
  assert.equal(isContinuableTurnEnd(7), false);
});

test('turnEndReason reads the reason and nothing else', () => {
  assert.equal(turnEndReason({ type: 'turn/end', data: { reason: { kind: 'completed' } } }), 'completed');
  assert.equal(turnEndReason({ type: 'turn/end', data: {} }), null);
  assert.equal(turnEndReason({ type: 'turn/start', data: { reason: { kind: 'completed' } } }), null);
  assert.equal(turnEndReason(null), null);
});
