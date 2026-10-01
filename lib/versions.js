/**
 * The version ledger: which real sessions are versions of the same message.
 *
 * Vocabulary
 * ----------
 * A **version** is not a saved copy of a message. It is a whole real DSH
 * session, produced by `sessions.fork()`. Editing a message and resending it
 * forks the session, so both the old and the new history exist as first-class
 * sessions and nothing in the log is ever overwritten. This module is the small
 * bookkeeping layer that lets the UI say "you are on version 2 of 3" and offer
 * the other two.
 *
 * A **family** is a root session plus every session forked from it; its identity
 * is the root session id, so a version always knows which family it belongs to.
 * An **anchor** is the `atSeq` a fork was cut at. Siblings are the versions that
 * share both a family and an anchor: forking the same message twice yields two
 * siblings, forking two different messages yields two anchors with one version
 * each.
 *
 * What this module is not
 * -----------------------
 * It is not the source of truth for session existence. The ledger records only
 * what this plugin itself forked, so it can be lost, replayed, or hand-edited;
 * `session.list` remains authoritative and {@link reconcile} prunes entries whose
 * session no longer exists. Losing the ledger therefore degrades the version
 * switcher to "1 of 1" and breaks nothing else — no history is stored here.
 *
 * The module is dependency-free and side-effect-free so that both halves of the
 * plugin and the test suite can use the same code.
 *
 * @module dsh-chat-enhance/versions
 */

/** Current on-disk shape version, so a future change can migrate rather than guess. */
export const LEDGER_VERSION = 1;

/** Upper bound on remembered forks per family; the oldest are dropped first. */
export const MAX_VERSIONS_PER_ANCHOR = 64;

/** Upper bound on remembered families, so a lost ledger cannot grow without limit. */
export const MAX_FAMILIES = 512;

/**
 * @returns an empty ledger
 */
export function emptyLedger() {
  return { version: LEDGER_VERSION, families: {} };
}

/**
 * Coerce arbitrary parsed JSON into a well-formed ledger.
 *
 * The ledger is written to disk and can also be read back after a partial write
 * or a hand edit, so every field is re-validated instead of trusted: an entry
 * that is not a positive safe integer, or a sibling list that is not a list of
 * non-empty strings, is dropped rather than propagated into the UI.
 *
 * @param raw - candidate value, typically `JSON.parse` output
 * @returns a ledger containing only the entries that survived validation
 */
export function normalizeLedger(raw) {
  const ledger = emptyLedger();
  if (raw === null || typeof raw !== 'object') return ledger;
  const families = raw.families;
  if (families === null || typeof families !== 'object' || Array.isArray(families)) return ledger;

  for (const [familyId, anchors] of Object.entries(families)) {
    if (typeof familyId !== 'string' || familyId.length === 0) continue;
    if (anchors === null || typeof anchors !== 'object' || Array.isArray(anchors)) continue;
    const kept = {};
    for (const [anchorKey, siblings] of Object.entries(anchors)) {
      const anchorSeq = Number(anchorKey);
      if (!Number.isSafeInteger(anchorSeq) || anchorSeq < 0) continue;
      if (!Array.isArray(siblings)) continue;
      const ids = [];
      for (const id of siblings) {
        if (typeof id !== 'string' || id.length === 0) continue;
        if (ids.includes(id)) continue;
        ids.push(id);
      }
      if (ids.length === 0) continue;
      kept[String(anchorSeq)] = ids.slice(-MAX_VERSIONS_PER_ANCHOR);
    }
    if (Object.keys(kept).length > 0) ledger.families[familyId] = kept;
  }
  return ledger;
}

/**
 * Record that `childId` was forked from `familyRoot` at `anchorSeq`.
 *
 * Recording is idempotent: re-forking the same session id into the same anchor
 * does not append a duplicate. The new version becomes the last entry, because
 * "last recorded" is what the UI treats as the newest version.
 *
 * @param ledger - ledger to copy
 * @param fork - the fork that happened
 * @param fork.familyRoot - root session id of the family
 * @param fork.anchorSeq - non-negative safe integer the fork was cut at
 * @param fork.childId - the newly created session id
 * @returns a new ledger; the input is not mutated
 */
export function recordFork(ledger, { familyRoot, anchorSeq, childId }) {
  if (typeof familyRoot !== 'string' || familyRoot.length === 0) return ledger;
  if (typeof childId !== 'string' || childId.length === 0) return ledger;
  if (!Number.isSafeInteger(anchorSeq) || anchorSeq < 0) return ledger;

  const next = cloneLedger(ledger);
  const anchors = next.families[familyRoot] ?? (next.families[familyRoot] = {});
  const key = String(anchorSeq);
  const siblings = anchors[key] ?? (anchors[key] = []);
  if (!siblings.includes(childId)) siblings.push(childId);
  if (siblings.length > MAX_VERSIONS_PER_ANCHOR) siblings.splice(0, siblings.length - MAX_VERSIONS_PER_ANCHOR);

  trimFamilies(next);
  return next;
}

/**
 * The ordered versions sharing one family and anchor.
 *
 * @param ledger - ledger to read
 * @param familyRoot - root session id of the family
 * @param anchorSeq - anchor sequence
 * @returns the sibling session ids, newest last; empty when the anchor is unknown
 */
export function versionsAt(ledger, familyRoot, anchorSeq) {
  const anchors = ledger?.families?.[familyRoot];
  if (anchors === null || anchors === undefined) return [];
  const siblings = anchors[String(anchorSeq)];
  return Array.isArray(siblings) ? [...siblings] : [];
}

/**
 * Which version of an anchor a session is, for the `x` in `x/n`.
 *
 * @param ledger - ledger to read
 * @param familyRoot - root session id of the family
 * @param anchorSeq - anchor sequence
 * @param sessionId - session to locate
 * @returns the 1-based position, or 0 when the session is not a known sibling
 */
export function versionNumber(ledger, familyRoot, anchorSeq, sessionId) {
  const index = versionsAt(ledger, familyRoot, anchorSeq).indexOf(sessionId);
  return index === -1 ? 0 : index + 1;
}

/**
 * The family a session belongs to, as far as the ledger knows.
 *
 * @param ledger - ledger to read
 * @param sessionId - session to locate
 * @returns the family root id, or null when this plugin never forked from it
 */
export function familyOf(ledger, sessionId) {
  for (const [familyRoot, anchors] of Object.entries(ledger?.families ?? {})) {
    if (familyRoot === sessionId) return familyRoot;
    for (const siblings of Object.values(anchors)) {
      if (Array.isArray(siblings) && siblings.includes(sessionId)) return familyRoot;
    }
  }
  return null;
}

/**
 * Every anchor this family knows about, in ascending anchor order.
 *
 * @param ledger - ledger to read
 * @param familyRoot - root session id of the family
 * @returns `[anchorSeq, siblingIds]` pairs with at least one sibling
 */
export function anchorsOf(ledger, familyRoot) {
  const anchors = ledger?.families?.[familyRoot];
  if (anchors === null || anchors === undefined) return [];
  return Object.entries(anchors)
    .map(([key, siblings]) => [Number(key), [...siblings]])
    .filter(([, siblings]) => siblings.length > 0)
    .sort((left, right) => left[0] - right[0]);
}

/**
 * Drop ledger entries whose session no longer exists.
 *
 * The ledger is a cache over `session.list`, and sessions can be deleted outside
 * this plugin. Reconciling keeps `x/n` honest: a version you cannot open must
 * not be counted. An empty sibling list removes the anchor, and an empty anchor
 * map removes the family, so the file shrinks back down.
 *
 * @param ledger - ledger to copy
 * @param liveIds - iterable of session ids that still exist
 * @returns a new, pruned ledger
 */
export function reconcile(ledger, liveIds) {
  const live = liveIds instanceof Set ? liveIds : new Set(liveIds ?? []);
  const next = emptyLedger();
  for (const [familyRoot, anchors] of Object.entries(ledger?.families ?? {})) {
    const kept = {};
    for (const [key, siblings] of Object.entries(anchors)) {
      const ids = siblings.filter((id) => live.has(id));
      if (ids.length > 0) kept[key] = ids;
    }
    if (Object.keys(kept).length > 0) next.families[familyRoot] = kept;
  }
  return next;
}

/**
 * Combine a stored ledger with forks observed in another window.
 *
 * Used when the same ledger is reachable from two places — for example the copy
 * written into a forked child's own log and the copy in the browser's storage.
 * Sibling order is preserved from `base` first, so the newest recorded version
 * stays newest; ids only present in `extra` are appended.
 *
 * @param base - ledger treated as authoritative for ordering
 * @param extra - ledger whose additional ids are folded in
 * @returns a new, merged ledger
 */
export function mergeLedgers(base, extra) {
  let next = cloneLedger(normalizeLedger(base));
  for (const [familyRoot, anchors] of Object.entries(normalizeLedger(extra).families)) {
    for (const [key, siblings] of Object.entries(anchors)) {
      for (const childId of siblings) next = recordFork(next, { familyRoot, anchorSeq: Number(key), childId });
    }
  }
  return next;
}

/**
 * @param ledger - ledger to copy
 * @returns a detached deep copy
 */
export function cloneLedger(ledger) {
  const normalized = normalizeLedger(ledger);
  const families = {};
  for (const [familyRoot, anchors] of Object.entries(normalized.families)) {
    const copy = {};
    for (const [key, siblings] of Object.entries(anchors)) copy[key] = [...siblings];
    families[familyRoot] = copy;
  }
  return { version: LEDGER_VERSION, families };
}

/**
 * Keep only the most recently recorded families.
 *
 * `Object.entries` order is insertion order for string keys, and every mutation
 * re-inserts the touched family, so the tail of the list is the recently used
 * end. Dropping from the head bounds the file even if nothing is ever reconciled.
 *
 * @param ledger - ledger to trim in place
 */
function trimFamilies(ledger) {
  const keys = Object.keys(ledger.families);
  if (keys.length <= MAX_FAMILIES) return;
  for (const key of keys.slice(0, keys.length - MAX_FAMILIES)) delete ledger.families[key];
}
