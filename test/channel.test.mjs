import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { CHANNEL, createRpcRoute, endpointOf, fail, ok } from '../lib/channel.js'

function mockReq({ method = 'POST', url = `${CHANNEL}/ping`, headers = { 'content-type': 'application/json' }, body = '' }) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = headers
  req.destroy = () => {}
  queueMicrotask(() => {
    if (body) req.emit('data', Buffer.from(body, 'utf8'))
    req.emit('end')
  })
  return req
}

function mockRes() {
  let status = 0
  let headers = {}
  let body = ''
  return {
    writeHead(s, h = {}) {
      status = s
      headers = h
    },
    end(chunk = '') {
      body += chunk
    },
    get result() {
      return { status, headers, body }
    },
  }
}

test('endpointOf validates single-segment paths under /chat-enhance', () => {
  assert.equal(endpointOf('/chat-enhance/ping'), 'ping')
  assert.equal(endpointOf('/chat-enhance/editUserMessage'), 'editUserMessage')
  assert.equal(endpointOf('/chat-enhance/'), undefined)
  assert.equal(endpointOf('/chat-enhance/a/b'), undefined)
  assert.equal(endpointOf('/chat-enhance/..'), undefined)
  assert.equal(endpointOf('/other/ping'), undefined)
})

test('createRpcRoute enforces connection.requestRejection fence', async () => {
  const route = createRpcRoute({
    handler: { ping: async () => ok({ alive: true }) },
    connection: { requestRejection: () => 401 },
  })
  const res = mockRes()
  await route(mockReq({}), res)
  assert.equal(res.result.status, 401)
})

test('createRpcRoute handles valid client-request and returns server-response envelope', async () => {
  const route = createRpcRoute({
    handler: {
      ping: async (payload) => ok({ echo: payload.x }),
    },
    connection: { requestRejection: () => undefined },
  })
  const res = mockRes()
  await route(
    mockReq({
      body: JSON.stringify({ type: 'client-request', rpcId: 'r-1', method: 'ping', payload: { x: 42 } }),
    }),
    res,
  )
  assert.equal(res.result.status, 200)
  const parsed = JSON.parse(res.result.body)
  assert.deepEqual(parsed, {
    type: 'server-response',
    rpcId: 'r-1',
    result: { ok: true, value: { echo: 42 } },
  })
})

test('fail guarantees plain object details', () => {
  assert.deepEqual(fail('bad', 'oops', null), { ok: false, error: { code: 'bad', message: 'oops', details: {} } })
  assert.deepEqual(fail('bad', 'oops', ['x']), { ok: false, error: { code: 'bad', message: 'oops', details: {} } })
})
