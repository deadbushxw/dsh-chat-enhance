/**
 * Pure construction and inspection of the two events this plugin appends.
 *
 * Why this module exists
 * ----------------------
 * Appending to a DSH session log is a one-way door. The append path performs
 * almost no validation — it checks `seq` contiguity and the `surfaceOp` marker
 * and nothing else — but the *load* path is strict: every `user/message` and
 * `assistant/message` read back from disk must carry an `id`, the right `role`,
 * a `source` with a non-empty `kind`, and an array `content`, and an
 * `assistant/message` must additionally declare `source.kind === 'model'` with a
 * non-empty `provider` and `model`
 * (`@deepseek-ai/dsh-session`, `assertMessageEventShape`).
 *
 * So a malformed append is accepted, written to disk, and then makes the whole
 * session unloadable. That is the failure mode this module exists to prevent:
 * every payload is built here, from explicit inputs, and validated before it is
 * handed to `session.append`.
 *
 * Everything here is pure — no I/O, no clock, no ids of its own — so the rules
 * can be unit-tested without a live session, and so the identity of an appended
 * message is decided by the caller rather than invented inside a side effect.
 *
 * @module dsh-chat-enhance/events
 */

/** Block types accepted in a `user/message` this plugin appends. */
const ACCEPTED_USER_BLOCK_TYPES = new Set(['text', 'file']);

/** Largest text a single appended message may carry, in UTF-16 code units. */
export const MAX_APPENDED_TEXT_UNITS = 200_000;

/**
 * Validate and copy the content blocks of a user message this plugin will append.
 *
 * Only the two block shapes that are self-contained are accepted. An `image`
 * block is deliberately rejected: at rest a stored image block carries an
 * `attachment` record produced by the attachment-admission path, and a
 * hand-built one would reference an attachment that was never admitted. Callers
 * that need to resend an existing image must go through the normal prompt path
 * (which re-encodes the bytes) instead of appending one here.
 *
 * @param content - candidate blocks from the client
 * @returns `{ ok: true, content }` with a detached copy, or `{ ok: false, error }`
 */
export function validateUserContent(content) {
  if (!Array.isArray(content) || content.length === 0) {
    return { ok: false, error: 'content-empty' };
  }
  const copied = [];
  let textUnits = 0;
  for (const block of content) {
    if (block === null || typeof block !== 'object' || Array.isArray(block)) return { ok: false, error: 'block-not-object' };
    if (typeof block.type !== 'string' || !ACCEPTED_USER_BLOCK_TYPES.has(block.type)) return { ok: false, error: 'block-type-unsupported' };
    if (block.type === 'text') {
      if (typeof block.text !== 'string' || block.text.trim().length === 0) return { ok: false, error: 'text-blank' };
      textUnits += block.text.length;
      if (textUnits > MAX_APPENDED_TEXT_UNITS) return { ok: false, error: 'text-too-large' };
      copied.push({ type: 'text', text: block.text });
      continue;
    }
    if (typeof block.receiptId !== 'string' || block.receiptId.length === 0) return { ok: false, error: 'file-not-staged' };
    copied.push({ type: 'file', receiptId: block.receiptId });
  }
  return { ok: true, content: copied };
}

/**
 * Build the `data` of an appended `user/message`.
 *
 * `data` *is* the message for this event type — there is no wrapper — so the
 * returned object is exactly what the persisted event carries.
 *
 * The source kind matters as much as the payload. DSH's transcript splits user
 * events on it: `kind: 'user'` renders as the user's own bubble, while every
 * other kind renders as a context row. This plugin appends the bubble form on
 * purpose, because "send without asking the model" is meant to leave a line that
 * looks like something the user said; that semantic is documented in README.md.
 *
 * @param params - message identity and payload
 * @param params.id - non-empty message id, chosen by the caller
 * @param params.content - already-validated content blocks
 * @param params.rpcId - optional client request id, recorded for traceability
 * @returns the event `data`
 */
export function buildUserMessageData({ id, content, rpcId }) {
  if (typeof id !== 'string' || id.length === 0) throw new TypeError('dsh-chat-enhance: user message needs an id');
  const validated = validateUserContent(content);
  if (!validated.ok) throw new TypeError(`dsh-chat-enhance: user message content is invalid (${validated.error})`);
  return {
    id,
    role: 'user',
    content: validated.content,
    source: rpcId === undefined ? { kind: 'user' } : { kind: 'user', rpcId },
  };
}

/**
 * Build the `data` of an appended `assistant/message`.
 *
 * The wrapper shape is fixed by the event type: `data.message` is the message,
 * `data.turn` / `data.step` place it in the turn bookkeeping, and the message
 * source must claim to be a model — that is the only source the load-time
 * validator accepts for an assistant message. The caller therefore has to supply
 * a real provider/model pair, and {@link resolveRoute} is how this plugin finds
 * one without inventing it.
 *
 * @param params - message identity, text, placement and claimed route
 * @param params.id - non-empty message id
 * @param params.text - already-validated assistant text
 * @param params.turn - non-negative integer turn number
 * @param params.step - non-negative integer step number
 * @param params.provider - non-empty provider id
 * @param params.model - non-empty model id
 * @returns the event `data`
 */
export function buildAssistantMessageData({ id, text, turn, step, provider, model }) {
  if (typeof id !== 'string' || id.length === 0) throw new TypeError('dsh-chat-enhance: assistant message needs an id');
  if (typeof text !== 'string' || text.trim().length === 0) throw new TypeError('dsh-chat-enhance: assistant message needs non-blank text');
  if (text.length > MAX_APPENDED_TEXT_UNITS) throw new TypeError('dsh-chat-enhance: assistant message text is too large');
  assertNonNegativeInteger(turn, 'turn');
  assertNonNegativeInteger(step, 'step');
  if (typeof provider !== 'string' || provider.length === 0) throw new TypeError('dsh-chat-enhance: assistant message needs a provider');
  if (typeof model !== 'string' || model.length === 0) throw new TypeError('dsh-chat-enhance: assistant message needs a model');
  return {
    turn,
    step,
    message: {
      id,
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: { kind: 'model', provider, model },
    },
  };
}

/**
 * @param value - candidate
 * @param subject - name used in the error
 */
function assertNonNegativeInteger(value, subject) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`dsh-chat-enhance: assistant message ${subject} must be a non-negative safe integer`);
  }
}

/**
 * Find the provider/model pair a session last asked a model with.
 *
 * A session records the exact route on every `request/header` event, which is
 * the only durable, session-local statement of "what this conversation is
 * configured to talk to". Reading it from the log means a fabricated assistant
 * message names the same route the session would have used anyway, rather than
 * whatever the deployment default happens to be now.
 *
 * @param events - session events, in log order
 * @returns `{ provider, model }`, or null when the session never had a header
 */
export function resolveRoute(events) {
  if (!Array.isArray(events)) return null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== 'request/header') continue;
    const config = event.data?.header?.config;
    const provider = config?.provider;
    const model = config?.model;
    if (typeof provider === 'string' && provider.length > 0 && typeof model === 'string' && model.length > 0) {
      return { provider, model };
    }
  }
  return null;
}

/**
 * Where an appended assistant message should sit in the turn bookkeeping.
 *
 * The log's own numbering is the only defensible answer, so this reads it
 * instead of assuming. A turn-level event is any event whose data carries a
 * numeric `turn`; the step is the highest `step` recorded for that turn. When the
 * session has no turns yet the placement is `1`/`1`, which is what the first
 * real turn would use.
 *
 * @param events - session events, in log order
 * @returns `{ turn, step }` for a message appended after the current tail
 */
export function resolvePlacement(events) {
  let turn = 0;
  let step = 0;
  if (Array.isArray(events)) {
    for (const event of events) {
      const value = event?.data;
      if (value === null || typeof value !== 'object') continue;
      if (Number.isSafeInteger(value.turn) && value.turn >= turn) {
        if (value.turn > turn) step = 0;
        turn = value.turn;
      }
      if (Number.isSafeInteger(value.step) && value.step > step && value.turn === turn) step = value.step;
    }
  }
  if (turn === 0) return { turn: 1, step: 1 };
  return { turn, step: step === 0 ? 1 : step };
}

/**
 * Turn-end reasons after which a visible "continue" instruction makes sense.
 *
 * `max-tokens` is a truncated answer and `aborted` is one the user stopped, so
 * both leave a half-written reply that a continuation can extend. `completed`
 * is a finished answer, and `error` / `blocked` / `interrupted` are failures
 * where the useful action is to resend rather than to say "continue".
 */
const CONTINUABLE_REASONS = new Set(['max-tokens', 'aborted']);

/**
 * @param kind - `turn/end.reason.kind`, or anything else
 * @returns whether the turn ended in a state a continuation can extend
 */
export function isContinuableTurnEnd(kind) {
  return typeof kind === 'string' && CONTINUABLE_REASONS.has(kind);
}

/**
 * Extract the turn-end reason kind from a raw `turn/end` event.
 *
 * @param event - candidate event
 * @returns the reason kind, or null when this is not a reason-bearing turn end
 */
export function turnEndReason(event) {
  if (event?.type !== 'turn/end') return null;
  const kind = event.data?.reason?.kind;
  return typeof kind === 'string' && kind.length > 0 ? kind : null;
}
