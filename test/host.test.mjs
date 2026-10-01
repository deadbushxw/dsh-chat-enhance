/**
 * The Host half, exercised through the channel it really registers.
 *
 * These tests stand a fake Cordis context up and call the plugin exactly as the
 * browser would: one JSON payload in, one envelope out. That is the closest a
 * unit test can get to the real thing without a running DSH, and it covers the
 * parts that would otherwise only fail in production — the envelope contract,
 * the guard rails around a session that is not live, and the load-validator
 * shape of everything that gets appended.
 *
 * @module dsh-chat-enhance/test/host
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { apply } from '../lib/index.js';
import { createHostContext, createSession } from './helpers.mjs';

/** A request header, so `appendAssistantMessage` has a route to name. */
const HEADER = {
  type: 'request/header',
  seq: 0,
  time: 1,
  data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-flash' } } },
};

/**
 * Run `apply` against a fresh temporary ledger.
 * @param options - host options
 * @returns the harness plus a cleanup function
 */
function setup(options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-chat-enhance-'));
  const previous = process.env['DSH_CHAT_ENHANCE_LEDGER'];
  process.env['DSH_CHAT_ENHANCE_LEDGER'] = join(home, 'versions.json');
  const harness = createHostContext(options);
  apply(harness.ctx, {});
  return {
    ...harness,
    ledgerPath: join(home, 'versions.json'),
    cleanup() {
      if (previous === undefined) delete process.env['DSH_CHAT_ENHANCE_LEDGER'];
      else process.env['DSH_CHAT_ENHANCE_LEDGER'] = previous;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test('hello reports the operations the Host half serves', async () => {
  const host = setup();
  try {
    const reply = await host.invoke('hello', {});
    assert.equal(reply.ok, true);
    assert.ok(reply.value.operations.includes('appendUserMessage'));
    assert.ok(reply.value.operations.includes('appendAssistantMessage'));
  } finally {
    host.cleanup();
  }
});

test('an unknown endpoint is refused without throwing', async () => {
  const host = setup();
  try {
    const reply = await host.invoke('nope', {});
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'unknown-endpoint');
    assert.equal(typeof reply.error.details, 'object');
  } finally {
    host.cleanup();
  }
});

test('appendUserMessage writes a user bubble and reports where it landed', async () => {
  const session = createSession([], { id: 's1' });
  const host = setup({ sessions: { s1: session } });
  try {
    const reply = await host.invoke('appendUserMessage', { sessionId: 's1', content: [{ type: 'text', text: 'drafted offline' }] });
    assert.equal(reply.ok, true);
    assert.equal(reply.value.seq, 0);
    assert.match(reply.value.messageId, /^dsh-chat-enhance-user-/);

    const event = session.events.at(-1);
    assert.equal(event.type, 'user/message');
    // The surface marker is mandatory: without it DSH's fold rejects the event.
    assert.equal(event.surfaceOp, 'append');
    // Rendered as the user's own bubble, on purpose.
    assert.equal(event.data.source.kind, 'user');
    assert.equal(event.data.role, 'user');
    assert.equal(typeof event.data.id, 'string');
    assert.ok(Array.isArray(event.data.content));
  } finally {
    host.cleanup();
  }
});

test('appendUserMessage refuses content it cannot justify, and writes nothing', async () => {
  const session = createSession([], { id: 's1' });
  const host = setup({ sessions: { s1: session } });
  try {
    const reply = await host.invoke('appendUserMessage', { sessionId: 's1', content: [] });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'content-empty');
    assert.equal(session.events.length, 0);
  } finally {
    host.cleanup();
  }
});

test('appendUserMessage refuses a session that is not live, and says why', async () => {
  const host = setup({ sessions: {} });
  try {
    const reply = await host.invoke('appendUserMessage', { sessionId: 'gone', content: [{ type: 'text', text: 'x' }] });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'session-not-live');
  } finally {
    host.cleanup();
  }
});

test('appendUserMessage survives a session whose append throws', async () => {
  const session = createSession([], { id: 's1', failAppend: true });
  const host = setup({ sessions: { s1: session } });
  try {
    const reply = await host.invoke('appendUserMessage', { sessionId: 's1', content: [{ type: 'text', text: 'x' }] });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'append-failed');
  } finally {
    host.cleanup();
  }
});

test('appendAssistantMessage names the route the session already used', async () => {
  const session = createSession([HEADER], { id: 's1' });
  const host = setup({ sessions: { s1: session } });
  try {
    const reply = await host.invoke('appendAssistantMessage', { sessionId: 's1', text: 'I never said this.' });
    assert.equal(reply.ok, true);
    const event = session.events.at(-1);
    assert.equal(event.type, 'assistant/message');
    assert.equal(event.surfaceOp, 'append');
    assert.equal(event.data.message.source.kind, 'model');
    assert.equal(event.data.message.source.provider, 'deepseek-official');
    assert.equal(event.data.message.source.model, 'deepseek-flash');
    assert.equal(event.data.message.role, 'assistant');
    assert.deepEqual(event.data.message.content, [{ type: 'text', text: 'I never said this.' }]);
    assert.ok(Number.isSafeInteger(event.data.turn));
    assert.ok(Number.isSafeInteger(event.data.step));
  } finally {
    host.cleanup();
  }
});

test('appendAssistantMessage refuses when there is no route to claim', async () => {
  const session = createSession([], { id: 's1' });
  const host = setup({ sessions: { s1: session } });
  try {
    const reply = await host.invoke('appendAssistantMessage', { sessionId: 's1', text: 'x' });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'route-unavailable');
    assert.equal(session.events.length, 0);
  } finally {
    host.cleanup();
  }
});

test('appendAssistantMessage refuses blank text', async () => {
  const session = createSession([HEADER], { id: 's1' });
  const host = setup({ sessions: { s1: session } });
  try {
    const reply = await host.invoke('appendAssistantMessage', { sessionId: 's1', text: '   ' });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'text-blank');
  } finally {
    host.cleanup();
  }
});

test('versions start empty and grow by exactly one per recorded fork', async () => {
  const host = setup();
  try {
    const initial = await host.invoke('listVersions', { sessionId: 'root' });
    assert.equal(initial.ok, true);
    assert.equal(initial.value.familyRoot, null);

    const recorded = await host.invoke('recordFork', { sessionId: 'child', childId: 'child', familyRoot: 'root', anchorSeq: 12 });
    assert.equal(recorded.ok, true);
    assert.equal(recorded.value.version, 1);

    const second = await host.invoke('recordFork', { sessionId: 'child2', childId: 'child2', familyRoot: 'root', anchorSeq: 12 });
    assert.equal(second.value.version, 2);

    const view = await host.invoke('listVersions', { sessionId: 'child2' });
    assert.equal(view.value.familyRoot, 'root');
    assert.deepEqual(view.value.anchors, [{ anchorSeq: 12, siblings: ['child', 'child2'], current: 2 }]);
  } finally {
    host.cleanup();
  }
});

test('recordFork refuses a bad anchor or a mismatched parent', async () => {
  const host = setup();
  try {
    const bad = await host.invoke('recordFork', { sessionId: 'a', childId: 'b', familyRoot: 'root', anchorSeq: -3 });
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'bad-request');

    const mismatched = await host.invoke('recordFork', {
      sessionId: 'a',
      childId: 'b',
      familyRoot: 'root',
      anchorSeq: 3,
      parentSessionId: 'somebody-else',
    });
    assert.equal(mismatched.ok, false);
    assert.equal(mismatched.error.code, 'bad-request');
  } finally {
    host.cleanup();
  }
});

test('the ledger reaches disk, so a restart does not forget every fork', async () => {
  const host = setup();
  try {
    await host.invoke('recordFork', { sessionId: 'child', childId: 'child', familyRoot: 'root', anchorSeq: 4 });
    const stored = JSON.parse(readFileSync(host.ledgerPath, 'utf8'));
    assert.deepEqual(stored.families.root['4'], ['child']);
  } finally {
    host.cleanup();
  }
});

test('every envelope carries the object-shaped error the browser parser requires', async () => {
  const host = setup();
  try {
    for (const endpoint of ['hello', 'nope']) {
      const reply = await host.invoke(endpoint, {});
      assert.equal(typeof reply, 'object');
      assert.equal(typeof reply.ok, 'boolean');
      if (reply.ok === false) {
        assert.equal(typeof reply.error.code, 'string');
        assert.equal(typeof reply.error.message, 'string');
        assert.equal(Array.isArray(reply.error.details), false);
        assert.equal(typeof reply.error.details, 'object');
      }
    }
  } finally {
    host.cleanup();
  }
});
