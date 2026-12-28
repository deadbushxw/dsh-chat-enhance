import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionOps } from '../lib/session-ops.js'
import { VersionTreeStore } from '../lib/versions.js'

function createMockHost() {
  const sessions = new Map()
  const agents = new Map()
  const workspace = {
    id: 'ws-1',
    sessionIds: [],
    async attachSession(id) {
      if (!this.sessionIds.includes(id)) this.sessionIds.push(id)
    },
  }

  function makeSession(id, header, events) {
    const log = structuredClone(events)
    const session = {
      id,
      header: { id, cwd: 'C:/proj', isSeeded: false, ...header },
      get surface() {
        return { nodes: log.filter((e) => e.surfaceOp !== undefined).map((e) => e.seq) }
      },
      snapshotEvents(from = 0) {
        return log.slice(from)
      },
      append(type, data, opts = {}) {
        const ev = { type, seq: log.length, time: Date.now(), data, ...opts }
        log.push(ev)
        return ev
      },
      _log: log,
    }
    const agent = {
      id,
      session,
      status: 'idle',
      followups: [],
      model: {
        _cur: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
        current() { return this._cur },
        async select(sel) { this._cur = sel },
      },
      async runMaintenance(fn) { return await fn() },
      followup(msg) { this.followups.push(msg) },
    }
    sessions.set(id, session)
    agents.set(id, agent)
    return { session, agent }
  }

  const ctx = {
    sessions: {
      get: (id) => sessions.get(id),
      async flush() {},
    },
    agents: {
      get: (id) => agents.get(id),
    },
    sessionQuery: {
      async observeSession(id) {
        const s = sessions.get(id)
        if (!s) throw new Error(`not found: ${id}`)
        return {
          header: s.header,
          persistedEventCount: s._log.length,
          data: { async readEvents(start, end) { return s._log.slice(start, end) } },
          [Symbol.dispose]() {},
        }
      },
    },
    sessionData: {
      async create(id, meta, { seed = [] } = {}) {
        const stored = structuredClone(seed)
        return {
          async flush() {
            makeSession(id, meta, stored)
          },
          async close() {},
        }
      },
    },
    sessionController: {
      async resolveAgent(id) {
        const agent = agents.get(id)
        if (!agent) return { error: { code: 'session/not-found', message: 'not found' } }
        return { agent }
      },
    },
    workspaceRegistry: {
      list: () => [workspace],
    },
    get(serviceName) {
      if (serviceName === 'attachments') {
        return {
          async readImage(ref) {
            if (ref.id === 'missing-img') throw new Error('gone')
            return { ref, data: Buffer.from('png') }
          },
          async admitPromptContent(parts) {
            return parts.map((p) => (p.type === 'image' && p.data ? { type: 'image', attachment: { id: 'admitted-img', mediaType: p.mediaType } } : p))
          },
        }
      }
      return undefined
    },
  }

  return { ctx, sessions, agents, workspace, makeSession }
}

test('end-to-end Host ops: blank send-only -> fake reply -> AI edit -> user edit -> resend slot reuse -> branch -> continue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ce-ops-'))
  try {
    const versions = new VersionTreeStore(join(dir, 'versions.json'))
    const host = createMockHost()
    host.makeSession('root', {}, [])
    host.workspace.sessionIds.push('root')
    const ops = createSessionOps({ ctx: host.ctx, versions })

    // 1. Send-only on blank session creates a V4-valid visible root session (closed placeholder Turn 1 + standalone user/message)
    const so = await ops.appendUserOnly({ sessionId: 'root', text: 'First user prompt' })
    assert.equal(so.ok, true)
    assert.equal(so.value.navigated, true)
    const sendOnlySessionId = so.value.sessionId
    const sendOnlySession = host.sessions.get(sendOnlySessionId)
    assert.equal(sendOnlySession.header.origin, undefined)
    assert.deepEqual(
      sendOnlySession._log.map((e) => e.type),
      ['turn/start', 'step/start', 'system/message', 'step/end', 'turn/end', 'user/message'],
    )
    assert.equal(sendOnlySession._log[2].data.turn, 1)
    assert.equal(sendOnlySession._log[2].data.step, 1)
    assert.equal(host.agents.get(sendOnlySessionId).followups.length, 0)

    // 2. Add fake reply below that Turn-1 send-only user message -> strips placeholder turn and writes clean Turn 1
    const fake = await ops.addFakeReply({ sessionId: sendOnlySessionId, messageId: so.value.messageId, text: 'Fake AI answer 1' })
    assert.equal(fake.ok, true)
    const fakeSession = host.sessions.get(fake.value.sessionId)
    assert.equal(fakeSession.header.origin, 'side')
    assert.equal(fakeSession.header.parentSession, sendOnlySessionId)
    assert.equal(fakeSession.header.isSeeded, false)
    assert.equal(fakeSession._log.at(-1).type, 'turn/end')
    assert.equal(fakeSession._log.at(-1).data.turn, 1)

    // 3. Edit user message -> creates side branch, does NOT send
    const edited = await ops.editUserMessage({
      sessionId: fake.value.sessionId,
      messageId: fake.value.userMessageId,
      text: 'Edited prompt v2',
    })
    assert.equal(edited.ok, true)
    assert.equal(host.agents.get(edited.value.sessionId).followups.length, 0)

    // 4. Resend that pending edited user message -> reuses slot cleanly (total stays 3, not 4), scrubs placeholder turn, and calls followup
    const resent = await ops.resendMessage({
      sessionId: edited.value.sessionId,
      messageId: edited.value.messageId,
      role: 'user',
    })
    assert.equal(resent.ok, true)
    assert.equal(resent.value.reusedPendingSlot, true)
    const resentAgent = host.agents.get(resent.value.sessionId)
    assert.equal(resentAgent.followups.length, 1)
    assert.deepEqual(resentAgent.followups[0].content, [{ type: 'text', text: 'Edited prompt v2' }])
    assert.equal(host.sessions.get(resent.value.sessionId)._log.length, 0)

    // 4b. Editing a truncated continuation turn preserves switcher when switching back to original truncated branch!
    host.makeSession('trunc-root', {}, [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 1 } },
      { type: 'system/message', seq: 2, time: 3, data: { turn: 1, step: 1, message: { id: 'sys', role: 'system', content: [], source: { kind: 'system-prompt' } } }, surfaceOp: 'append' },
      { type: 'user/message', seq: 3, time: 4, data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user', rpcId: 'r1' } }, surfaceOp: 'append' },
      { type: 'assistant/message', seq: 4, time: 5, data: { turn: 1, step: 1, interrupted: true, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'part 1' }], source: { kind: 'model', provider: 'p', model: 'm' } }, stream: [] }, surfaceOp: 'append' },
      { type: 'step/end', seq: 5, time: 6, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 6, time: 7, data: { turn: 1, reason: { kind: 'aborted' } } },
      { type: 'turn/start', seq: 7, time: 8, data: { turn: 2 } },
      { type: 'step/start', seq: 8, time: 9, data: { turn: 2, step: 1 } },
      { type: 'user/message', seq: 9, time: 10, data: { id: 'c2', role: 'user', content: [{ type: 'text', text: 'continue' }], source: { kind: 'chat-enhance-continue', rpcId: 'r2' } }, surfaceOp: 'append' },
      { type: 'assistant/message', seq: 10, time: 11, data: { turn: 2, step: 1, interrupted: true, message: { id: 'a2-trunc', role: 'assistant', content: [{ type: 'text', text: 'part 2' }], source: { kind: 'model', provider: 'p', model: 'm' } }, stream: [] }, surfaceOp: 'append' },
      { type: 'step/end', seq: 11, time: 12, data: { turn: 2, step: 1 } },
      { type: 'turn/end', seq: 12, time: 13, data: { turn: 2, reason: { kind: 'aborted' } } },
    ])
    host.workspace.sessionIds.push('trunc-root')
    const editedTrunc = await ops.editAssistantMessage({ sessionId: 'trunc-root', messageId: 'a2-trunc', text: 'fixed part 2' })
    assert.equal(editedTrunc.ok, true)
    // Edited branch preserves continuation source (no fake blank human user bubble)
    const editedTruncLog = host.sessions.get(editedTrunc.value.sessionId)._log
    const turn2Wake = editedTruncLog.find((e) => e.type === 'user/message' && e.seq > 6)
    assert.equal(turn2Wake.data.source.kind, 'chat-enhance-continue')
    // Switching back to trunc-root STILL resolves < 1 / 2 > on a2-trunc AND turn 2!
    const origState = await ops.getSessionState({ sessionId: 'trunc-root' })
    assert.equal(origState.ok, true)
    assert.equal(origState.value.byMessageId['a2-trunc'].index, 1)
    assert.equal(origState.value.byMessageId['a2-trunc'].total, 2)
    assert.equal(origState.value.byMessageId['a2-trunc'].nextSessionId, editedTrunc.value.sessionId)
    assert.equal(origState.value.byTurn['2'].total, 2)

    // 5. Manual branch from user message creates VISIBLE session (origin undefined)
    const branched = await ops.branchFromUserMessage({
      sessionId: fake.value.sessionId,
      messageId: fake.value.userMessageId,
    })
    assert.equal(branched.ok, true)
    const branchSession = host.sessions.get(branched.value.sessionId)
    assert.equal(branchSession.header.origin, undefined)
    assert.equal(branchSession.header.parentSession, undefined)

    // 6. Continue generation on error turn uses empty retry (zero-trace)
    host.makeSession('err-sess', {}, [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 1 } },
      { type: 'system/message', seq: 2, time: 3, data: { turn: 1, step: 1, message: { id: 's', role: 'system', content: [], source: { kind: 'system-prompt' } } }, surfaceOp: 'append' },
      { type: 'user/message', seq: 3, time: 4, data: { id: 'u-err', role: 'user', content: [{ type: 'text', text: 'run' }], source: { kind: 'user', rpcId: 'r' } }, surfaceOp: 'append' },
      { type: 'step/end', seq: 4, time: 5, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 5, time: 6, data: { turn: 1, reason: { kind: 'error', error: { code: 'CUSTOM_ERR' } } } },
    ])
    const cont = await ops.continueGeneration({ sessionId: 'err-sess', turnNumber: 1, mode: 'auto' })
    assert.equal(cont.ok, true)
    assert.equal(cont.value.strategy, 'empty-retry')
    const contMsg = host.agents.get('err-sess').followups[0]
    assert.deepEqual(contMsg.content, [])
    assert.equal(contMsg.source.kind, 'retry')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
