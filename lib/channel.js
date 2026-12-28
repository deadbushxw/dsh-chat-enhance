/**
 * Private Host RPC channel for dsh-chat-enhance.
 *
 * Mirrors the DSH 0.4.x browser `connection.rpc.call(channel, method, payload)`
 * wire contract over `webServer.register({ kind: 'prefix', path: CHANNEL, handler })`,
 * reusing `connection.requestRejection(req)` / `peer` as the owner auth fence.
 *
 * @module dsh-chat-enhance/channel
 */

export const CHANNEL = '/chat-enhance'

/** Generous 32 MiB cap to support long message edits and inline image uploads for send-only mode. */
const MAX_BODY_BYTES = 32 * 1024 * 1024
const SEGMENT = /^[A-Za-z0-9_$.-]+$/u

/**
 * Extract the single-segment endpoint name from a request pathname.
 *
 * @param {string} pathname
 * @returns {string | undefined}
 */
export function endpointOf(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith(`${CHANNEL}/`)) return undefined
  const rest = pathname.slice(CHANNEL.length + 1)
  if (rest === '' || rest.includes('/')) return undefined
  if (rest === '.' || rest === '..' || !SEGMENT.test(rest)) return undefined
  return rest
}

/**
 * Build a success RPC result envelope.
 *
 * @param {unknown} value
 */
export function ok(value) {
  return { ok: true, value }
}

/**
 * Build a failure RPC result envelope.
 * `details` must always be a plain object so DSH's client parser surfaces it as an application error.
 *
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 */
export function fail(code, message, details = {}) {
  const safeDetails = details !== null && typeof details === 'object' && !Array.isArray(details) ? details : {}
  return { ok: false, error: { code, message, details: safeDetails } }
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        const err = new Error('request body is too large')
        err.code = 'BODY_TOO_LARGE'
        reject(err)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res, rpcId, result) {
  const body = JSON.stringify({ type: 'server-response', rpcId, result })
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * Create the Node HTTP route handler for {@link CHANNEL}.
 *
 * @param {object} options
 * @param {Record<string, (payload: any) => Promise<any>>} options.handler
 * @param {any} options.connection
 * @param {any} [options.log]
 * @param {number} [options.maxBodyBytes]
 */
export function createRpcRoute({ handler, connection, log, maxBodyBytes = MAX_BODY_BYTES }) {
  return async (req, res, peer) => {
    try {
      if (typeof connection?.requestRejection === 'function') {
        const rejection = connection.requestRejection(req)
        if (rejection !== undefined) {
          res.writeHead(rejection)
          res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
          return
        }
      } else if (peer !== undefined && peer !== null) {
        if (peer.signal?.aborted) {
          res.writeHead(401)
          res.end('unauthorized')
          return
        }
        if (peer.principal !== undefined && peer.principal?.kind !== 'owner') {
          res.writeHead(403)
          res.end('forbidden')
          return
        }
      } else {
        res.writeHead(403)
        res.end('forbidden')
        return
      }
    } catch (error) {
      log?.warn?.(`dsh-chat-enhance: refused a channel request: ${error?.message ?? error}`)
      res.writeHead(403)
      res.end('forbidden')
      return
    }

    let pathname
    try {
      pathname = new URL(req.url ?? '/', 'http://host').pathname
    } catch {
      res.writeHead(400)
      res.end('bad request')
      return
    }

    const endpoint = endpointOf(pathname)
    if (req.method !== 'POST' || endpoint === undefined) {
      res.writeHead(404)
      res.end('not found')
      return
    }

    const contentType = String(req.headers['content-type'] ?? '')
      .split(';', 1)[0]
      .trim()
      .toLowerCase()
    if (contentType !== 'application/json') {
      res.writeHead(415)
      res.end('content type must be application/json')
      return
    }

    let raw
    try {
      raw = await readBody(req, maxBodyBytes)
    } catch (error) {
      if (error?.code === 'BODY_TOO_LARGE') {
        res.writeHead(413)
        res.end('payload too large')
        return
      }
      res.writeHead(400)
      res.end('failed to read body')
      return
    }

    let body
    try {
      body = JSON.parse(raw)
    } catch {
      res.writeHead(400)
      res.end('body is not JSON')
      return
    }

    const rpcId = typeof body?.rpcId === 'string' ? body.rpcId : ''
    if (body?.type !== 'client-request' || typeof body?.method !== 'string' || body.method !== endpoint || rpcId === '') {
      sendJson(res, rpcId, fail('bad-request', 'invalid client-request message'))
      return
    }

    const method = handler?.[endpoint]
    if (typeof method !== 'function') {
      sendJson(res, rpcId, fail('unknown-endpoint', `No such chat-enhance operation: ${endpoint}`))
      return
    }

    try {
      const response = await method(body.payload ?? {})
      sendJson(res, rpcId, response ?? ok(null))
    } catch (error) {
      const code = typeof error?.code === 'string' && error.code !== '' ? error.code : 'internal'
      const details = error?.details && typeof error.details === 'object' && !Array.isArray(error.details) ? error.details : {}
      log?.error?.(`dsh-chat-enhance: ${endpoint} failed: ${error?.stack ?? error}`)
      sendJson(res, rpcId, fail(code, error?.message ?? String(error), details))
    }
  }
}
