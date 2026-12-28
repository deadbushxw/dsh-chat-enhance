/**
 * Pure session-event inspection, prefix cutting, seq remapping, inbox scrubbing,
 * and V4-compliant synthetic turn construction for dsh-chat-enhance (DSH 0.4.x).
 *
 * Zero DSH npm imports: operates purely on plain JSON-compatible event objects
 * conforming to `@deepseek-ai/dsh-session` and `@deepseek-ai/dsh-session-format-v3-to-v4`.
 *
 * @module dsh-chat-enhance/content
 */

import { createHash, randomUUID } from 'node:crypto'

export const CONTINUABLE_END_REASONS = new Set(['aborted', 'max-tokens', 'error', 'interrupted'])

export const DEFAULT_CONTINUE_PROMPT =
  '请从上一条回复中断的地方直接继续生成，不要重复已经输出的内容。'

/**
 * Deep clone any JSON-compatible value.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function cloneJson(value) {
  return value === undefined ? undefined : structuredClone(value)
}

/**
 * Extract editable plain text from a message's ContentBlock array.
 *
 * @param {readonly any[]} content
 * @returns {string}
 */
export function extractEditableText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/**
 * Extract non-text attachment blocks (images, files, etc.) from content.
 *
 * @param {readonly any[]} content
 * @returns {any[]}
 */
export function extractAttachments(content) {
  if (!Array.isArray(content)) return []
  return content
    .filter((block) => block && block.type !== 'text' && block.type !== 'reasoning')
    .map((block) => cloneJson(block))
}

/**
 * Replace text blocks in a user message while keeping all attachments intact
 * (attachments first, text last — matching DSH's sendSession ordering).
 *
 * @param {readonly any[]} originalContent
 * @param {string} newText
 * @returns {any[]}
 */
export function replaceUserTextPreserveAttachments(originalContent, newText) {
  const attachments = extractAttachments(originalContent)
  const blocks = [...attachments]
  if (typeof newText === 'string' && newText.length > 0) {
    blocks.push({ type: 'text', text: newText })
  }
  return blocks
}

/**
 * Replace text blocks in an assistant message while keeping non-text blocks
 * (e.g. tool calls). Strips old reasoning blocks because edited text no longer
 * matches prior CoT.
 *
 * @param {readonly any[]} originalContent
 * @param {string} newText
 * @returns {any[]}
 */
export function replaceAssistantText(originalContent, newText) {
  const preserved = Array.isArray(originalContent)
    ? originalContent
        .filter((block) => block && block.type !== 'text' && block.type !== 'reasoning')
        .map((block) => cloneJson(block))
    : []
  const blocks = []
  if (typeof newText === 'string' && newText.length > 0) {
    blocks.push({ type: 'text', text: newText })
  }
  blocks.push(...preserved)
  return blocks
}

/**
 * Whether an event is a human-authored appended user message.
 *
 * @param {any} event
 * @returns {boolean}
 */
export function isHumanUserMessage(event) {
  return (
    event?.type === 'user/message' &&
    event?.surfaceOp === 'append' &&
    event?.data?.role === 'user' &&
    event?.data?.source?.kind === 'user'
  )
}

/**
 * Whether an event is any appended user-role message (human OR continuation/plugin/retry trigger).
 *
 * @param {any} event
 * @returns {boolean}
 */
export function isAppendedUserRoleMessage(event) {
  return event?.type === 'user/message' && event?.surfaceOp === 'append' && event?.data?.role === 'user'
}

/**
 * Whether an event is an appended assistant message.
 *
 * @param {any} event
 * @returns {boolean}
 */
export function isAssistantMessageEvent(event) {
  return (
    event?.type === 'assistant/message' &&
    event?.surfaceOp === 'append' &&
    event?.data?.message?.role === 'assistant'
  )
}

/**
 * Whether an assistant message has non-empty visible text or tool calls.
 * Reasoning-only partials are stripped by DeepSeek's serializer across turns,
 * so they do NOT count as committed visible assistant output.
 *
 * @param {any} message
 * @returns {boolean}
 */
export function hasVisibleAssistantContent(message) {
  const content = message?.content
  if (!Array.isArray(content)) return false
  return content.some(
    (block) =>
      (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') ||
      block?.type === 'tool-call',
  )
}

/**
 * Whether a closed turn is solely a V4 empty system-head placeholder turn
 * (contains only an empty `system/message` with no user/assistant/tool activity).
 *
 * @param {readonly any[]} events
 * @param {{ startIdx: number, endIdx: number, triggerUserIdx: number, wakingUserIdx: number, assistantIndices: number[] }} turn
 * @returns {boolean}
 */
export function isEmptySystemPlaceholderTurn(events, turn) {
  if (!turn || turn.startIdx < 0 || turn.endIdx < turn.startIdx) return false
  if (turn.triggerUserIdx !== -1 || turn.wakingUserIdx !== -1 || turn.assistantIndices.length > 0) return false
  let sawEmptySystem = false
  for (let i = turn.startIdx + 1; i < turn.endIdx; i++) {
    const ev = events[i]
    if (!ev) continue
    if (ev.type === 'step/start' || ev.type === 'step/end') continue
    if (
      ev.type === 'system/message' &&
      Array.isArray(ev.data?.message?.content) &&
      ev.data.message.content.length === 0
    ) {
      sawEmptySystem = true
      continue
    }
    return false
  }
  return sawEmptySystem
}

/**
 * Parse all turns and standalone human user messages in a session log.
 *
 * @param {readonly any[]} events
 */
export function analyzeTimeline(events) {
  const turns = []
  const turnByNumber = new Map()
  let activeTurn = null

  const userMessages = []
  const assistantMessages = []

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]
    if (!ev || typeof ev !== 'object') continue

    if (ev.type === 'turn/start' && typeof ev.data?.turn === 'number') {
      activeTurn = {
        turnNumber: ev.data.turn,
        startIdx: i,
        endIdx: -1,
        endReason: null,
        triggerUserIdx: -1,
        triggerUserEvent: null,
        wakingUserIdx: -1,
        wakingUserEvent: null,
        assistantIndices: [],
        lastAssistantIdx: -1,
        lastAssistantEvent: null,
        hasVisibleAssistant: false,
        isSystemPlaceholder: false,
      }
      turns.push(activeTurn)
      turnByNumber.set(activeTurn.turnNumber, activeTurn)
      continue
    }

    if (ev.type === 'turn/end' && typeof ev.data?.turn === 'number') {
      const target = activeTurn && activeTurn.turnNumber === ev.data.turn ? activeTurn : turnByNumber.get(ev.data.turn)
      if (target) {
        target.endIdx = i
        target.endReason = ev.data?.reason ?? null
        target.isSystemPlaceholder = isEmptySystemPlaceholderTurn(events, target)
      }
      if (activeTurn && activeTurn.turnNumber === ev.data.turn) {
        activeTurn = null
      }
      continue
    }

    if (isAppendedUserRoleMessage(ev)) {
      if (activeTurn && activeTurn.wakingUserIdx === -1) {
        activeTurn.wakingUserIdx = i
        activeTurn.wakingUserEvent = ev
      }
      if (isHumanUserMessage(ev)) {
        const entry = {
          index: i,
          event: ev,
          messageId: String(ev.data.id),
          turnNumber: activeTurn ? activeTurn.turnNumber : null,
          turnStartIdx: activeTurn ? activeTurn.startIdx : -1,
          isTriggerOfTurn: false,
        }
        if (activeTurn && activeTurn.triggerUserIdx === -1) {
          activeTurn.triggerUserIdx = i
          activeTurn.triggerUserEvent = ev
          entry.isTriggerOfTurn = true
        }
        userMessages.push(entry)
      }
      continue
    }

    if (isAssistantMessageEvent(ev)) {
      const msg = ev.data.message
      const visible = hasVisibleAssistantContent(msg)
      const entry = {
        index: i,
        event: ev,
        messageId: String(msg.id),
        turnNumber: typeof ev.data.turn === 'number' ? ev.data.turn : activeTurn?.turnNumber ?? null,
        stepNumber: typeof ev.data.step === 'number' ? ev.data.step : 1,
        visible,
        interrupted: ev.data?.interrupted === true,
      }
      assistantMessages.push(entry)
      const ownerTurn = activeTurn ?? (entry.turnNumber !== null ? turnByNumber.get(entry.turnNumber) : null)
      if (ownerTurn) {
        ownerTurn.assistantIndices.push(i)
        if (visible) {
          ownerTurn.lastAssistantIdx = i
          ownerTurn.lastAssistantEvent = ev
          ownerTurn.hasVisibleAssistant = true
        } else if (ownerTurn.lastAssistantIdx === -1) {
          ownerTurn.lastAssistantIdx = i
          ownerTurn.lastAssistantEvent = ev
        }
      }
    }
  }

  return { turns, turnByNumber, userMessages, assistantMessages }
}

/**
 * Determine the cut index strictly BEFORE a human user message (if the message
 * is the triggering user message of a turn, cut right before that `turn/start`).
 *
 * @param {readonly any[]} events
 * @param {{ index: number, turnStartIdx: number, isTriggerOfTurn: boolean }} userEntry
 * @returns {number}
 */
export function cutIndexBeforeUser(events, userEntry) {
  if (userEntry.isTriggerOfTurn && userEntry.turnStartIdx >= 0) {
    return userEntry.turnStartIdx
  }
  return userEntry.index
}

/**
 * Strip a leading empty system-head placeholder turn from a prefix when building
 * a fresh Turn-1 Resend or Fake Reply (so the new session runs a pristine Turn 1
 * instead of carrying an extra no-op Turn 1 before it).
 *
 * @param {readonly any[]} rawPrefix
 * @returns {any[]}
 */
export function stripEmptyPlaceholderTurnsIfOnlyTurns(rawPrefix) {
  const { turns } = analyzeTimeline(rawPrefix)
  if (turns.length === 0) return [...rawPrefix]
  if (!turns.every((t) => t.isSystemPlaceholder)) return [...rawPrefix]

  const dropIndices = new Set()
  for (const t of turns) {
    for (let i = t.startIdx; i <= t.endIdx; i++) dropIndices.add(i)
  }
  return rawPrefix.filter((_, idx) => !dropIndices.has(idx))
}

/**
 * Compute a deterministic branch-point fingerprint for the conversation history
 * strictly BEFORE `cutIdx`. Two sessions sharing the same visible conversation
 * prefix before a branch point produce the exact same key, even across re-seeded
 * logs with different seqs or ids.
 *
 * @param {readonly any[]} events
 * @param {number} cutIdx
 * @returns {string}
 */
export function computeBranchPointKey(events, cutIdx) {
  const segments = []
  let ordinal = 0
  for (let i = 0; i < cutIdx && i < events.length; i++) {
    const ev = events[i]
    if (isHumanUserMessage(ev)) {
      ordinal += 1
      const text = extractEditableText(ev.data.content)
      const att = extractAttachments(ev.data.content).map((b) => ({
        type: b.type,
        id: b.attachment?.id ?? b.attachment?.hash ?? b.name ?? '',
      }))
      segments.push({ r: 'u', t: text, a: att })
    } else if (isAssistantMessageEvent(ev) && hasVisibleAssistantContent(ev.data.message)) {
      const text = extractEditableText(ev.data.message.content)
      segments.push({ r: 'a', t: text })
    }
  }
  if (segments.length === 0) return 'bp:0:root'
  const hash = createHash('sha256').update(JSON.stringify(segments)).digest('hex').slice(0, 16)
  return `bp:${ordinal}:${hash}`
}

/**
 * Extract timeline slots used to map VersionTree branch points onto messageIds & turnNumbers.
 * Covers BOTH human-triggered turns AND non-human continuation turns (e.g. from「继续生成」)
 * so switching back to a truncated/continued branch always keeps `< x / n >` visible.
 *
 * @param {readonly any[]} events
 */
export function extractBranchSlots(events) {
  const { turns, turnByNumber, userMessages, assistantMessages } = analyzeTimeline(events)
  const slots = []
  const editableTextByMessageId = {}
  const userMessageIds = new Set()
  const coveredTurns = new Set()

  for (const u of userMessages) {
    const cutIdx = cutIndexBeforeUser(events, u)
    const key = computeBranchPointKey(events, cutIdx)
    const turn = u.turnNumber !== null ? turnByNumber.get(u.turnNumber) : null
    const assistantMsgId =
      u.isTriggerOfTurn && turn?.lastAssistantEvent?.data?.message?.id
        ? String(turn.lastAssistantEvent.data.message.id)
        : null
    if (u.isTriggerOfTurn && typeof u.turnNumber === 'number') {
      coveredTurns.add(u.turnNumber)
    }
    slots.push({
      branchPointKey: key,
      userMessageId: u.messageId,
      assistantMessageId: assistantMsgId,
      turnNumber: u.isTriggerOfTurn ? u.turnNumber : null,
    })
    editableTextByMessageId[u.messageId] = extractEditableText(u.event.data.content)
    userMessageIds.add(u.messageId)
  }

  // Also emit slots for non-human turns (e.g. continuation turns triggered by chat-enhance-continue or retry)
  for (const turn of turns) {
    if (coveredTurns.has(turn.turnNumber) || turn.isSystemPlaceholder) continue
    if (turn.startIdx < 0) continue
    const key = computeBranchPointKey(events, turn.startIdx)
    const assistantMsgId = turn.lastAssistantEvent?.data?.message?.id
      ? String(turn.lastAssistantEvent.data.message.id)
      : null
    slots.push({
      branchPointKey: key,
      userMessageId: null,
      assistantMessageId: assistantMsgId,
      turnNumber: turn.turnNumber,
    })
  }

  // Populate editable text for ALL assistant messages (including interrupted partials and multi-step answers)
  for (const a of assistantMessages) {
    editableTextByMessageId[a.messageId] = extractEditableText(a.event.data.message.content)
  }

  return { slots, editableTextByMessageId, userMessageIds }
}

/**
 * Identify message IDs that are still unclaimed in `next-turn` or `next-step` inbox
 * queues at the end of `rawEvents`. Stripping those from `agent/inbox/spliced`
 * ensures a forked/edited branch never inherits leftover prompts in QueueDock!
 *
 * @param {readonly any[]} rawEvents
 * @returns {Set<string>}
 */
function findUnclaimedInboxMessageIds(rawEvents) {
  const lanes = {
    'next-turn': [],
    'next-step': [],
  }
  for (const ev of rawEvents) {
    if (ev?.type !== 'agent/inbox/spliced' || !ev.data) continue
    const laneName = ev.data.target === 'next-step' ? 'next-step' : 'next-turn'
    const lane = lanes[laneName]
    const start = typeof ev.data.start === 'number' && ev.data.start >= 0 ? ev.data.start : lane.length
    const removedCount = typeof ev.data.removedCount === 'number' && ev.data.removedCount > 0 ? ev.data.removedCount : 0
    const insertedIds = Array.isArray(ev.data.inserted)
      ? ev.data.inserted.map((m) => (typeof m?.id === 'string' ? m.id : null))
      : []
    lane.splice(start, removedCount, ...insertedIds)
  }
  const unclaimed = new Set()
  for (const lane of Object.values(lanes)) {
    for (const id of lane) {
      if (typeof id === 'string' && id !== '') unclaimed.add(id)
    }
  }
  return unclaimed
}

/**
 * Re-index raw events into a valid contiguous DSH V4 session seed (`seq = 0..n-1`),
 * stripping `session/end-seed` markers and unclaimed `agent/inbox/spliced` entries,
 * and remapping every V4 sequence reference (`surfaceOp.startSeq/endSeq`,
 * `sourceEventSeqs`, `developer/message.data.headerSeq`, `session/title*.data.messageSeqs`,
 * `command/done.data.sourceEventSeq`, `compaction/*.data.shadowedRange/shadowedSeqs`).
 *
 * @param {readonly any[]} rawEvents
 * @returns {any[]}
 */
export function remapSeedEvents(rawEvents) {
  const unclaimedInboxIds = findUnclaimedInboxMessageIds(rawEvents)
  const oldToNew = new Map()
  const out = []
  let lastTime = 0

  for (const src of rawEvents) {
    if (!src || typeof src !== 'object') continue
    if (src.type === 'session/end-seed') continue

    const cloned = cloneJson(src)

    // Scrub unclaimed inbox insertions so QueueDock starts clean on derived branches.
    if (cloned.type === 'agent/inbox/spliced' && cloned.data && unclaimedInboxIds.size > 0) {
      const origInserted = Array.isArray(cloned.data.inserted) ? cloned.data.inserted : []
      const keptInserted = origInserted.filter((m) => !m || !unclaimedInboxIds.has(m.id))
      const removedCount = typeof cloned.data.removedCount === 'number' ? cloned.data.removedCount : 0
      if (keptInserted.length !== origInserted.length) {
        if (keptInserted.length === 0 && removedCount === 0) {
          continue
        }
        cloned.data.inserted = keptInserted
      }
    }

    if (cloned.surfaceOp && typeof cloned.surfaceOp === 'object' && cloned.surfaceOp.op === 'replace') {
      const mappedStart = oldToNew.get(cloned.surfaceOp.startSeq)
      const mappedEnd = oldToNew.get(cloned.surfaceOp.endSeq)
      if (mappedStart === undefined || mappedEnd === undefined) {
        continue
      }
      cloned.surfaceOp = { op: 'replace', startSeq: mappedStart, endSeq: mappedEnd }
    }

    if (Array.isArray(cloned.sourceEventSeqs)) {
      const mapped = cloned.sourceEventSeqs
        .map((s) => oldToNew.get(s))
        .filter((s) => typeof s === 'number')
      if (mapped.length > 0) {
        cloned.sourceEventSeqs = mapped
      } else {
        delete cloned.sourceEventSeqs
      }
    }

    if (cloned.type === 'developer/message' && typeof cloned.data?.headerSeq === 'number') {
      const mappedHeader = oldToNew.get(cloned.data.headerSeq)
      if (mappedHeader !== undefined) {
        cloned.data.headerSeq = mappedHeader
      } else {
        delete cloned.data.headerSeq
      }
    }

    if (
      (cloned.type === 'session/title' || cloned.type === 'session/title-llm-request') &&
      Array.isArray(cloned.data?.messageSeqs)
    ) {
      const mappedSeqs = cloned.data.messageSeqs.map((s) => oldToNew.get(s))
      if (mappedSeqs.some((s) => typeof s !== 'number')) {
        // Drop title event if any referenced message seq is outside this prefix.
        continue
      }
      cloned.data.messageSeqs = mappedSeqs
    }

    if (cloned.type === 'command/done' && typeof cloned.data?.sourceEventSeq === 'number') {
      const mappedSrc = oldToNew.get(cloned.data.sourceEventSeq)
      if (mappedSrc !== undefined) {
        cloned.data.sourceEventSeq = mappedSrc
      } else {
        delete cloned.data.sourceEventSeq
      }
    }

    if (
      (cloned.type === 'compaction/summary' || cloned.type === 'compaction/prune') &&
      cloned.data?.shadowedRange
    ) {
      const ms = oldToNew.get(cloned.data.shadowedRange.start)
      const me = oldToNew.get(cloned.data.shadowedRange.end)
      if (typeof ms !== 'number' || typeof me !== 'number') continue
      cloned.data.shadowedRange = { start: ms, end: me }
      if (Array.isArray(cloned.data.shadowedSeqs)) {
        const mapped = cloned.data.shadowedSeqs.map((s) => oldToNew.get(s))
        if (mapped.some((s) => typeof s !== 'number')) continue
        cloned.data.shadowedSeqs = mapped
      }
    }

    const newSeq = out.length
    if (typeof src.seq === 'number') {
      oldToNew.set(src.seq, newSeq)
    }

    const rawTime =
      typeof cloned.time === 'number' && Number.isFinite(cloned.time) && cloned.time >= 0
        ? Math.floor(cloned.time)
        : lastTime
    const time = Math.max(lastTime, rawTime)
    lastTime = time

    cloned.seq = newSeq
    cloned.time = time
    out.push(cloned)
  }

  return out
}

/**
 * Whether an event array already places a `system/message` onto the surface.
 *
 * @param {readonly any[]} events
 * @returns {boolean}
 */
export function hasSurfaceSystemHead(events) {
  for (const ev of events) {
    if (ev?.type === 'system/message' && ev.surfaceOp !== undefined) return true
    if (ev?.surfaceOp !== undefined) return false
  }
  return false
}

/**
 * Compute the highest `turn` number already seen in an event list (0 if none).
 *
 * @param {readonly any[]} events
 * @returns {number}
 */
export function highestTurnNumber(events) {
  let maxTurn = 0
  for (const ev of events) {
    if ((ev?.type === 'turn/start' || ev?.type === 'turn/end') && typeof ev.data?.turn === 'number') {
      if (ev.data.turn > maxTurn) maxTurn = ev.data.turn
    }
  }
  return maxTurn
}

/**
 * Compute a safe monotonic timestamp strictly >= the last event's timestamp.
 *
 * @param {readonly any[]} events
 * @param {number} [now]
 * @returns {number}
 */
export function nextTimestamp(events, now = Date.now()) {
  const last = events.length > 0 ? events[events.length - 1]?.time ?? 0 : 0
  return Math.max(last, Math.floor(now))
}

/**
 * Create an empty `system/message` head event (must carry positive `turn >= 1`
 * and `step >= 1` inside an open turn/step to satisfy DSH V4 validation).
 */
export function createEmptySystemHeadEvent({ seq, time, turn = 1, step = 1 }) {
  return {
    type: 'system/message',
    seq,
    time,
    data: {
      turn,
      step,
      message: {
        id: randomUUID(),
        role: 'system',
        content: [],
        source: { kind: 'system-prompt' },
      },
    },
    surfaceOp: 'append',
  }
}

/**
 * Append a minimal V4-compliant closed turn holding only the protected empty
 * `system/message` head (`turn >= 1`, `step = 1`). Invisible in chat UI because
 * it contains no user or assistant message and closes with `completed`.
 */
function appendSystemHeadPlaceholderTurn(events, time) {
  const turn = highestTurnNumber(events) + 1
  const step = 1
  events.push({ type: 'turn/start', seq: events.length, time, data: { turn } })
  events.push({ type: 'step/start', seq: events.length, time, data: { turn, step } })
  events.push(createEmptySystemHeadEvent({ seq: events.length, time, turn, step }))
  events.push({ type: 'step/end', seq: events.length, time, data: { turn, step } })
  events.push({ type: 'turn/end', seq: events.length, time, data: { turn, reason: { kind: 'completed' } } })
}

/**
 * Build valid V4 seed events consisting of a remapped prefix plus a standalone
 * human `user/message` (no open turn — used by user Edit, blank-session send-only,
 * and user Branch).
 *
 * @param {readonly any[]} rawPrefixEvents
 * @param {object} options
 * @param {any[]} options.content ContentBlock[] for the user message
 * @param {string} [options.messageId]
 * @param {number} [options.now]
 */
export function buildStandaloneUserSeedEvents(rawPrefixEvents, { content, messageId = randomUUID(), now = Date.now() }) {
  const events = remapSeedEvents(rawPrefixEvents)
  const time = nextTimestamp(events, now)

  if (!hasSurfaceSystemHead(events)) {
    appendSystemHeadPlaceholderTurn(events, time)
  }

  events.push({
    type: 'user/message',
    seq: events.length,
    time,
    data: {
      id: messageId,
      role: 'user',
      content: cloneJson(content),
      source: { kind: 'user', rpcId: randomUUID() },
    },
    surfaceOp: 'append',
  })

  return { events, messageId }
}

/**
 * Build valid V4 seed events consisting of a remapped prefix plus a complete closed
 * synthetic turn (`turn/start` -> `step/start` -> optional empty `system/message`
 * -> waking `user/message` -> optional preserved intermediate tool steps -> `assistant/message`
 * -> `step/end` -> `turn/end({ kind: 'completed' })`).
 *
 * Used by both Feature 1 (AI Edit) and Feature 5 (Add Fake AI Reply).
 *
 * @param {readonly any[]} rawPrefixEvents
 * @param {object} options
 * @param {any[]} options.userContent
 * @param {any} [options.userSource] Custom MessageSource for waking message (defaults to `{ kind: 'user', rpcId }`; preserves continuation source when editing a continued turn!)
 * @param {string} [options.userMessageId]
 * @param {any[]} options.assistantContent
 * @param {string} [options.assistantMessageId]
 * @param {string} options.provider
 * @param {string} options.model
 * @param {readonly any[]} [options.preservedTurnPrefixEvents]
 * @param {number} [options.now]
 */
export function buildSyntheticAssistantTurnSeedEvents(
  rawPrefixEvents,
  {
    userContent,
    userSource = null,
    userMessageId = randomUUID(),
    assistantContent,
    assistantMessageId = randomUUID(),
    provider,
    model,
    preservedTurnPrefixEvents = null,
    now = Date.now(),
  },
) {
  if (Array.isArray(preservedTurnPrefixEvents) && preservedTurnPrefixEvents.length > 0) {
    const combined = [...rawPrefixEvents, ...preservedTurnPrefixEvents]
    const events = remapSeedEvents(combined)
    const time = nextTimestamp(events, now)

    let turn = highestTurnNumber(events)
    if (turn <= 0) turn = 1
    let step = 1
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === 'step/start' && events[i].data?.turn === turn) {
        step = events[i].data.step
        break
      }
    }

    events.push({
      type: 'assistant/message',
      seq: events.length,
      time,
      data: {
        turn,
        step,
        message: {
          id: assistantMessageId,
          role: 'assistant',
          content: cloneJson(assistantContent),
          source: { kind: 'model', provider, model },
        },
        stream: [],
      },
      surfaceOp: 'append',
    })
    events.push({ type: 'step/end', seq: events.length, time, data: { turn, step } })
    events.push({ type: 'turn/end', seq: events.length, time, data: { turn, reason: { kind: 'completed' } } })

    return { events, userMessageId, assistantMessageId, turnNumber: turn }
  }

  const cleanedPrefix = stripEmptyPlaceholderTurnsIfOnlyTurns(rawPrefixEvents)
  const events = remapSeedEvents(cleanedPrefix)
  const time = nextTimestamp(events, now)
  const turn = highestTurnNumber(events) + 1
  const step = 1

  events.push({ type: 'turn/start', seq: events.length, time, data: { turn } })
  events.push({ type: 'step/start', seq: events.length, time, data: { turn, step } })

  if (!hasSurfaceSystemHead(events)) {
    events.push(createEmptySystemHeadEvent({ seq: events.length, time, turn, step }))
  }

  const wakingSource =
    userSource && typeof userSource === 'object' && typeof userSource.kind === 'string' && userSource.kind !== ''
      ? cloneJson(userSource)
      : { kind: 'user', rpcId: randomUUID() }

  events.push({
    type: 'user/message',
    seq: events.length,
    time,
    data: {
      id: userMessageId,
      role: 'user',
      content: cloneJson(userContent),
      source: wakingSource,
    },
    surfaceOp: 'append',
  })

  events.push({
    type: 'assistant/message',
    seq: events.length,
    time,
    data: {
      turn,
      step,
      message: {
        id: assistantMessageId,
        role: 'assistant',
        content: cloneJson(assistantContent),
        source: { kind: 'model', provider, model },
      },
      stream: [],
    },
    surfaceOp: 'append',
  })

  events.push({ type: 'step/end', seq: events.length, time, data: { turn, step } })
  events.push({ type: 'turn/end', seq: events.length, time, data: { turn, reason: { kind: 'completed' } } })

  return { events, userMessageId, assistantMessageId, turnNumber: turn }
}

/**
 * Inspect whether a turn is eligible for「继续生成」and which strategy applies:
 * - `empty-retry`: turn committed NO visible assistant content (error / early abort / mid-thinking stop)
 * - `plugin-trigger`: turn already committed partial visible assistant output (max-tokens / mid-reply abort)
 * - `visible`: explicit user preference to send a visible user message
 *
 * @param {readonly any[]} events
 * @param {number} turnNumber
 * @param {'auto' | 'visible'} [preference]
 */
export function resolveContinuationPlan(events, turnNumber, preference = 'auto') {
  const { turns, turnByNumber } = analyzeTimeline(events)
  const turn = turnByNumber.get(turnNumber)
  if (!turn || turn.isSystemPlaceholder) {
    return { eligible: false, reason: 'turn-not-found' }
  }
  const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null
  if (!latestTurn || latestTurn.turnNumber !== turn.turnNumber) {
    return { eligible: false, reason: 'not-latest-turn' }
  }
  if (turn.endIdx === -1 || !turn.endReason) {
    return { eligible: false, reason: 'turn-not-ended' }
  }
  const kind = turn.endReason.kind
  if (!CONTINUABLE_END_REASONS.has(kind)) {
    return { eligible: false, reason: 'turn-completed' }
  }

  for (let i = turn.endIdx + 1; i < events.length; i++) {
    if (isHumanUserMessage(events[i])) {
      return { eligible: false, reason: 'followed-by-user-message' }
    }
  }

  if (preference === 'visible') {
    return { eligible: true, strategy: 'visible', endReasonKind: kind, hasPartialAssistant: turn.hasVisibleAssistant }
  }

  if (!turn.hasVisibleAssistant) {
    return { eligible: true, strategy: 'empty-retry', endReasonKind: kind, hasPartialAssistant: false }
  }

  return { eligible: true, strategy: 'plugin-trigger', endReasonKind: kind, hasPartialAssistant: true }
}

/**
 * Infer the most recent `{ provider, model }` from a session's event history.
 *
 * @param {readonly any[]} events
 * @returns {{ provider: string, model: string } | null}
 */
export function inferLastModelFromEvents(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev?.type === 'assistant/message') {
      const src = ev.data?.message?.source
      if (src?.kind === 'model' && typeof src.provider === 'string' && typeof src.model === 'string') {
        return { provider: src.provider, model: src.model }
      }
    }
    if (ev?.type === 'request/header') {
      const cfg = ev.data?.header?.config
      if (typeof cfg?.provider === 'string' && typeof cfg?.model === 'string') {
        return { provider: cfg.provider, model: cfg.model }
      }
    }
  }
  return null
}
