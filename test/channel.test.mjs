/**
 * The private channel's wire contract.
 *
 * The Host half had no working transport until this module existed, so these
 * tests are the only thing standing between a change here and a plugin whose
 * buttons silently do nothing. Every case drives the real route handler with a
 * fake request and response.
 *
 * @module dsh-chat-enhance/test/channel
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { CHANNEL, createRpcRoute, endpointOf, fail, ok } from '../lib/channel.js';

/**
 * A fake node request.
 *
 * @param options - method, url, headers and body
 * @returns an object with `on`, enough for the route's body reader
 */
function fakeRequest({ method = 'POST', url = `${CHANNEL}/hello`, headers = { 'content-type': 'application/json' }, body = '' } = {}) {
  const listeners = new Map();
  const request = {
    method,
    url,
    headers,
    on(type, listener) {
      const bucket = listeners.get(type) ?? [];
      bucket.push(listener);
      listeners.set(type, bucket);
      return request;
    },
    destroy() {},
    /** @param chunk - body chunk */
    emitData(chunk) {
      for (const listener of listeners.get('data') ?? []) listener(Buffer.from(chunk));
    },
    /** Emit the end of the body. */
    emitEnd() {
      for (const listener of listeners.get('end') ?? []) listener();
    },
  };
  queueMicrotask(() => {
    if (body !== '') request.emitData(body);
    request.emitEnd();
  });
  return request;
}

/**
 * A fake node response that records what was written.
 * @returns the response and its recording
 */
function fakeResponse() {
  const record = { status: 0, headers: null, body: '', ended: false };
  return {
    record,
    response: {
      writeHead(status, headers) {
        record.status = status;
        record.headers = headers ?? null;
      },
      end(body) {
        record.body = body ?? '';
        record.ended = true;
      },
    },
  };
}

/** @returns an envelope body for one endpoint */
function envelope(endpoint, payload = {}) {
  return JSON.stringify({ type: 'client-request', rpcId: 'r1', method: endpoint, payload });
}

test('endpointOf accepts exactly one safe segment under the channel', () => {
  assert.equal(endpointOf(`${CHANNEL}/hello`), 'hello');
  assert.equal(endpointOf(`${CHANNEL}/appendUserMessage`), 'appendUserMessage');
  for (const bad of [`${CHANNEL}`, `${CHANNEL}/`, `${CHANNEL}/a/b`, `${CHANNEL}/..`, `${CHANNEL}/a b`, '/other/x', '/chat-enhancex/y', '', null, undefined]) {
    assert.equal(endpointOf(bad), undefined, `expected ${JSON.stringify(bad)} to be rejected`);
  }
});

test('a valid request reaches its operation and answers with a success envelope', async () => {
  const seen = [];
  const route = createRpcRoute({
    handler: {
      hello: async (payload) => {
        seen.push(payload);
        return ok({ pong: true });
      },
    },
    connection: { requestRejection: () => undefined },
  });
  const { response, record } = fakeResponse();
  await route(fakeRequest({ url: `${CHANNEL}/hello`, body: envelope('hello', { a: 1 }) }), response);

  assert.deepEqual(seen, [{ a: 1 }]);
  assert.equal(record.status, 200);
  assert.deepEqual(JSON.parse(record.body), {
    type: 'server-response',
    rpcId: 'r1',
    result: { ok: true, value: { pong: true } },
  });
});

test('a business refusal crosses the wire intact', async () => {
  const route = createRpcRoute({
    handler: { nope: async () => fail('no-anchor', 'nothing to fork from', { anchor: null }) },
    connection: { requestRejection: () => undefined },
  });
  const { response, record } = fakeResponse();
  await route(fakeRequest({ url: `${CHANNEL}/nope`, body: envelope('nope') }), response);
  const parsed = JSON.parse(record.body);
  assert.deepEqual(parsed.result, { ok: false, error: { code: 'no-anchor', message: 'nothing to fork from', details: { anchor: null } } });
});

test('a thrown operation becomes an envelope rather than a hanging socket', async () => {
  const route = createRpcRoute({
    handler: {
      boom: async () => {
        throw new Error('kaboom');
      },
    },
    connection: { requestRejection: () => undefined },
  });
  const { response, record } = fakeResponse();
  await route(fakeRequest({ url: `${CHANNEL}/boom`, body: envelope('boom') }), response);
  assert.equal(record.status, 200);
  const parsed = JSON.parse(record.body);
  assert.equal(parsed.result.ok, false);
  assert.equal(parsed.result.error.code, 'internal');
  assert.match(parsed.result.error.message, /kaboom/u);
});

test('an unknown endpoint is refused by name', async () => {
  const route = createRpcRoute({ handler: {}, connection: { requestRejection: () => undefined } });
  const { response, record } = fakeResponse();
  await route(fakeRequest({ url: `${CHANNEL}/ghost`, body: envelope('ghost') }), response);
  const parsed = JSON.parse(record.body);
  assert.equal(parsed.result.error.code, 'unknown-endpoint');
});

test('the fence runs first, and fails closed without one', async () => {
  const handler = { hello: async () => ok(null) };

  // No fence available: refuse rather than serve an unauthenticated endpoint.
  const noFence = createRpcRoute({ handler, connection: {} });
  const first = fakeResponse();
  await noFence(fakeRequest({ body: envelope('hello') }), first.response);
  assert.equal(first.record.status, 403);

  // A fence that rejects wins over everything else.
  const rejecting = createRpcRoute({ handler, connection: { requestRejection: () => 401 } });
  const second = fakeResponse();
  await rejecting(fakeRequest({ body: envelope('hello') }), second.response);
  assert.equal(second.record.status, 401);

  // A fence that throws is a refusal, not a crash.
  const throwing = createRpcRoute({
    handler,
    connection: {
      requestRejection: () => {
        throw new Error('no session');
      },
    },
  });
  const third = fakeResponse();
  await throwing(fakeRequest({ body: envelope('hello') }), third.response);
  assert.equal(third.record.status, 403);

  // DSH 0.4+: WebServer authorizes first and passes the admitted Peer as arg 3.
  const admitted = fakeResponse();
  await noFence(fakeRequest({ body: envelope('hello') }), admitted.response, {
    principal: { kind: 'owner' },
    signal: new AbortController().signal,
  });
  assert.equal(admitted.record.status, 200);
  assert.equal(JSON.parse(admitted.record.body).result.ok, true);

  const abortedController = new AbortController();
  abortedController.abort();
  const aborted = fakeResponse();
  await noFence(fakeRequest({ body: envelope('hello') }), aborted.response, {
    principal: { kind: 'owner' },
    signal: abortedController.signal,
  });
  assert.equal(aborted.record.status, 401);

  const nonOwner = fakeResponse();
  await noFence(fakeRequest({ body: envelope('hello') }), nonOwner.response, {
    principal: { kind: 'guest' },
    signal: new AbortController().signal,
  });
  assert.equal(nonOwner.record.status, 403);
});

test('malformed transport is refused before any operation runs', async () => {
  let called = 0;
  const route = createRpcRoute({
    handler: {
      hello: async () => {
        called += 1;
        return ok(null);
      },
    },
    connection: { requestRejection: () => undefined },
  });

  const cases = [
    { label: 'wrong method', request: { method: 'GET' }, status: 404 },
    { label: 'wrong path', request: { url: '/elsewhere/hello' }, status: 404 },
    { label: 'wrong content type', request: { headers: { 'content-type': 'text/plain' } }, status: 415 },
    { label: 'unparseable body', request: { body: '{' }, status: 400 },
  ];
  for (const item of cases) {
    const { response, record } = fakeResponse();
    await route(fakeRequest({ url: `${CHANNEL}/hello`, ...item.request }), response);
    assert.equal(record.status, item.status, item.label);
  }
  assert.equal(called, 0);

  // A body that parses but is not this protocol's request is answered with an
  // envelope, because the caller is already speaking JSON.
  for (const body of ['{}', JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'other', payload: {} }), JSON.stringify({ type: 'nope', rpcId: 'r1', method: 'hello' })]) {
    const { response, record } = fakeResponse();
    await route(fakeRequest({ url: `${CHANNEL}/hello`, body }), response);
    assert.equal(record.status, 200);
    assert.equal(JSON.parse(record.body).result.error.code, 'bad-request');
  }
  assert.equal(called, 0);
});
