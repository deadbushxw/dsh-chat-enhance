import test from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeTimeline,
  buildStandaloneUserSeedEvents,
  buildSyntheticAssistantTurnSeedEvents,
  computeBranchPointKey,
  cutIndexBeforeUser,
  extractBranchSlots,
  remapSeedEvents,
  replaceUserTextPreserveAttachments,
  resolveContinuationPlan,
} from '../lib/content.js'

function makeTurnEvents({ turn = 1, userId = 'u1', userText = 'hi', assistantId = 'a1', assistantText = 'hello', endReason = { kind: 'completed' }, seqStart = 0 }) {
  let s = seqStart
  const out = [
    { type: 'turn/start', seq: s++, time: 1000 + s, data: { turn } },
    { type: 'step/start', seq: s++, time: 1000 + s, data: { turn, step: 1 } },
  ]
  if (turn === 1) {
    out.push({
      type: 'system/message',
      seq: s++,
      time: 1000 + s,
      data: { turn, step: 1, message: { id: 'sys1', role: 'system', content: [{ type: 'text', text: 'sys' }], source: { kind: 'system-prompt' } } },
      surfaceOp: 'append',
    })
  }
  out.push({
    type: 'user/message',
    seq: s++,
    time: 1000 + s,
    data: { id: userId, role: 'user', content: [{ type: 'text', text: userText }], source: { kind: 'user', rpcId: 'rpc-u' } },
    surfaceOp: 'append',
  })
  if (assistantText !== null) {
    out.push({
      type: 'assistant/message',
      seq: s++,
      time: 1000 + s,
      data: {
        turn,
        step: 1,
        message: {
          id: assistantId,
          role: 'assistant',
          content: assistantText === '' ? [{ type: 'reasoning', text: 'thinking...' }] : [{ type: 'text', text: assistantText }],
          source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
        },
        stream: [],
      },
      surfaceOp: 'append',
    })
  }
  out.push({ type: 'step/end', seq: s++, time: 1000 + s, data: { turn, step: 1 } })
  out.push({ type: 'turn/end', seq: s++, time: 1000 + s, data: { turn, reason: endReason } })
  return out
}

test('remapSeedEvents strips session/end-seed and remaps surfaceOp, sourceEventSeqs, and developer headerSeq', () => {
  const raw = [
    { type: 'session/end-seed', seq: 0, time: 100, data: { inherited: true } },
    { type: 'request/header', seq: 1, time: 110, data: { header: { config: { provider: 'p', model: 'm' } }, reason: 'initial' } },
    { type: 'developer/message', seq: 2, time: 120, data: { turn: 1, step: 1, headerSeq: 1, message: { id: 'd1', role: 'developer', content: [], source: { kind: 'developer' } } }, surfaceOp: 'append' },
    { type: 'tool/call', seq: 3, time: 130, data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{}' } },
    { type: 'tool/result', seq: 4, time: 140, data: { turn: 1, step: 1, message: { id: 'tr1', role: 'tool', toolCallId: 'c1', content: [], source: { kind: 'tool', callId: 'c1' } } }, surfaceOp: 'append', sourceEventSeqs: [3] },
    { type: 'system/message', seq: 5, time: 150, data: { turn: 1, step: 1, message: { id: 'sys2', role: 'system', content: [], source: { kind: 'system-prompt' } } }, surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, sourceEventSeqs: [2] },
  ]
  const remapped = remapSeedEvents(raw)
  assert.equal(remapped.length, 5)
  assert.deepEqual(remapped.map((e) => e.seq), [0, 1, 2, 3, 4])
  assert.equal(remapped[1].data.headerSeq, 0)
  assert.deepEqual(remapped[3].sourceEventSeqs, [2])
  assert.deepEqual(remapped[4].surfaceOp, { op: 'replace', startSeq: 1, endSeq: 1 })
  assert.deepEqual(remapped[4].sourceEventSeqs, [1])
})

test('buildStandaloneUserSeedEvents inserts V4-valid closed placeholder Turn 1 (turn>=1, step>=1) on blank prefix', () => {
  const { events, messageId } = buildStandaloneUserSeedEvents([], {
    content: [{ type: 'text', text: 'hello' }],
    now: 5000,
  })
  assert.deepEqual(
    events.map((e) => e.type),
    ['turn/start', 'step/start', 'system/message', 'step/end', 'turn/end', 'user/message'],
  )
  assert.equal(events[2].data.turn, 1)
  assert.equal(events[2].data.step, 1)
  assert.deepEqual(events[2].data.message.content, [])
  assert.equal(events[5].type, 'user/message')
  assert.equal(events[5].data.id, messageId)
})

test('remapSeedEvents scrubs unclaimed agent/inbox/spliced prompts and remaps session/title messageSeqs', () => {
  const raw = [
    { type: 'permission/preset', seq: 0, time: 10, data: {} },
    { type: 'agent/inbox/spliced', seq: 1, time: 11, data: { target: 'next-turn', start: 0, inserted: [{ id: 'u1-q', role: 'user' }] } },
    { type: 'turn/start', seq: 2, time: 12, data: { turn: 1 } },
    { type: 'agent/inbox/spliced', seq: 3, time: 13, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { type: 'step/start', seq: 4, time: 14, data: { turn: 1, step: 1 } },
    { type: 'system/message', seq: 5, time: 15, data: { turn: 1, step: 1, message: { id: 'sys', role: 'system', content: [], source: { kind: 'system-prompt' } } }, surfaceOp: 'append' },
    { type: 'user/message', seq: 6, time: 16, data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user', rpcId: 'r1' } }, surfaceOp: 'append' },
    { type: 'session/title', seq: 7, time: 17, data: { title: 'Hi', messageSeqs: [6], source: { kind: 'fallback' } } },
    { type: 'assistant/message', seq: 8, time: 18, data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'yo' }], source: { kind: 'model', provider: 'p', model: 'm' } }, stream: [] }, surfaceOp: 'append' },
    { type: 'step/end', seq: 9, time: 19, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 10, time: 20, data: { turn: 1, reason: { kind: 'completed' } } },
    // Unclaimed prompt sitting right before Turn 2's turn/start (must be scrubbed!)
    { type: 'agent/inbox/spliced', seq: 11, time: 21, data: { target: 'next-turn', start: 0, inserted: [{ id: 'u2-leaked', role: 'user' }] } },
  ]
  const remapped = remapSeedEvents(raw)
  assert.equal(remapped.length, 11)
  // Claimed Turn 1 inbox pair stays intact, unclaimed Turn 2 inbox splice is dropped!
  assert.equal(remapped.filter((e) => e.type === 'agent/inbox/spliced').length, 2)
  assert.equal(remapped.some((e) => JSON.stringify(e).includes('u2-leaked')), false)
  // session/title messageSeqs still points to u1's remapped seq!
  const titleEv = remapped.find((e) => e.type === 'session/title')
  const u1Ev = remapped.find((e) => e.type === 'user/message')
  assert.deepEqual(titleEv.data.messageSeqs, [u1Ev.seq])
})

test('extractBranchSlots emits slots for non-human continuation turns (e.g. chat-enhance-continue)', () => {
  const t1 = makeTurnEvents({ turn: 1, userId: 'u1', userText: 'q1', assistantId: 'a1', assistantText: 'partial', endReason: { kind: 'aborted' } })
  let s = t1.length
  const t2Continue = [
    { type: 'turn/start', seq: s++, time: 2000, data: { turn: 2 } },
    { type: 'step/start', seq: s++, time: 2001, data: { turn: 2, step: 1 } },
    { type: 'user/message', seq: s++, time: 2002, data: { id: 'c2', role: 'user', content: [{ type: 'text', text: 'continue' }], source: { kind: 'chat-enhance-continue', rpcId: 'r2' } }, surfaceOp: 'append' },
    { type: 'assistant/message', seq: s++, time: 2003, data: { turn: 2, step: 1, interrupted: true, message: { id: 'a2-trunc', role: 'assistant', content: [{ type: 'text', text: 'continued partial' }], source: { kind: 'model', provider: 'p', model: 'm' } }, stream: [] }, surfaceOp: 'append' },
    { type: 'step/end', seq: s++, time: 2004, data: { turn: 2, step: 1 } },
    { type: 'turn/end', seq: s++, time: 2005, data: { turn: 2, reason: { kind: 'aborted' } } },
  ]
  const full = [...t1, ...t2Continue]
  const { slots, editableTextByMessageId } = extractBranchSlots(full)
  assert.equal(slots.length, 2)
  assert.equal(slots[1].userMessageId, null)
  assert.equal(slots[1].assistantMessageId, 'a2-trunc')
  assert.equal(slots[1].turnNumber, 2)
  assert.equal(editableTextByMessageId['a2-trunc'], 'continued partial')
})

test('buildSyntheticAssistantTurnSeedEvents creates valid closed turn with contiguous seqs', () => {
  const turn1 = makeTurnEvents({ turn: 1, userId: 'u1', userText: 'q1', assistantId: 'a1', assistantText: 'ans1' })
  const built = buildSyntheticAssistantTurnSeedEvents(turn1, {
    userContent: [{ type: 'text', text: 'q2' }],
    assistantContent: [{ type: 'text', text: 'fake ans2' }],
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    now: 9000,
  })
  assert.equal(built.turnNumber, 2)
  assert.deepEqual(built.events.map((e) => e.seq), built.events.map((_, i) => i))
  const tail = built.events.slice(-6)
  assert.deepEqual(tail.map((e) => e.type), ['turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end'])
  assert.deepEqual(tail[3].data.stream, [])
  assert.deepEqual(tail[5].data.reason, { kind: 'completed' })
})

test('resolveContinuationPlan selects empty-retry for error / reasoning-only abort and plugin-trigger for partial text', () => {
  const errTurn = makeTurnEvents({ turn: 1, assistantText: null, endReason: { kind: 'error', error: { code: 'NETWORK' } } })
  const planErr = resolveContinuationPlan(errTurn, 1, 'auto')
  assert.equal(planErr.eligible, true)
  assert.equal(planErr.strategy, 'empty-retry')

  const thinkingOnlyAbort = makeTurnEvents({ turn: 1, assistantText: '', endReason: { kind: 'aborted' } })
  const planThink = resolveContinuationPlan(thinkingOnlyAbort, 1, 'auto')
  assert.equal(planThink.eligible, true)
  assert.equal(planThink.strategy, 'empty-retry')

  const maxTokensTurn = makeTurnEvents({ turn: 1, assistantText: 'partial answer...', endReason: { kind: 'max-tokens' } })
  const planPartial = resolveContinuationPlan(maxTokensTurn, 1, 'auto')
  assert.equal(planPartial.eligible, true)
  assert.equal(planPartial.strategy, 'plugin-trigger')

  const planVisible = resolveContinuationPlan(maxTokensTurn, 1, 'visible')
  assert.equal(planVisible.eligible, true)
  assert.equal(planVisible.strategy, 'visible')

  const completedTurn = makeTurnEvents({ turn: 1, assistantText: 'done', endReason: { kind: 'completed' } })
  assert.equal(resolveContinuationPlan(completedTurn, 1, 'auto').eligible, false)
})

test('replaceUserTextPreserveAttachments keeps images & files before text', () => {
  const orig = [
    { type: 'image', attachment: { id: 'img-1', mediaType: 'image/png' } },
    { type: 'file', attachment: { id: 'file-1', name: 'doc.pdf' } },
    { type: 'text', text: 'old prompt' },
  ]
  const next = replaceUserTextPreserveAttachments(orig, 'new prompt')
  assert.equal(next.length, 3)
  assert.equal(next[0].type, 'image')
  assert.equal(next[1].type, 'file')
  assert.deepEqual(next[2], { type: 'text', text: 'new prompt' })
})

test('computeBranchPointKey matches across re-seeded prefixes and diverges when prior content differs', () => {
  const t1a = makeTurnEvents({ turn: 1, userId: 'u1', userText: 'hello', assistantId: 'a1', assistantText: 'world' })
  const t2a = makeTurnEvents({ turn: 2, userId: 'u2', userText: 'next', assistantId: 'a2', assistantText: 'ok', seqStart: t1a.length })
  const fullA = [...t1a, ...t2a]

  const t1b = makeTurnEvents({ turn: 1, userId: 'u1-diff-id', userText: 'hello', assistantId: 'a1-diff-id', assistantText: 'world' })
  const t2b = makeTurnEvents({ turn: 2, userId: 'u2-new', userText: 'different', assistantId: 'a2-new', assistantText: 'ok2', seqStart: t1b.length })
  const fullB = [...t1b, ...t2b]

  const tlA = analyzeTimeline(fullA)
  const tlB = analyzeTimeline(fullB)
  const keyA = computeBranchPointKey(fullA, cutIndexBeforeUser(fullA, tlA.userMessages[1]))
  const keyB = computeBranchPointKey(fullB, cutIndexBeforeUser(fullB, tlB.userMessages[1]))
  assert.equal(keyA, keyB)

  const { slots } = extractBranchSlots(fullA)
  assert.equal(slots.length, 2)
  assert.equal(slots[0].branchPointKey, 'bp:0:root')
  assert.equal(slots[1].assistantMessageId, 'a2')
})
