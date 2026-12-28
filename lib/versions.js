/**
 * Persistent VersionTree store for dsh-chat-enhance.
 *
 * Tracks family roots, nested branch points, per-branch member lineages,
 * last-active leaves, and pending-edited user message slots so version
 * switching (`< x / n >`) behaves like a true conversation tree while keeping
 * every derived session stored as a flat-star `origin: 'side'` child under
 * `rootSessionId`.
 *
 * @module dsh-chat-enhance/versions
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const SCHEMA_VERSION = 2

function emptyState() {
  return {
    version: SCHEMA_VERSION,
    families: {},
    sessionToRoot: {},
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

export class VersionTreeStore {
  /**
   * @param {string} filePath Absolute path to versions.json
   * @param {any} [log]
   */
  constructor(filePath, log) {
    this.filePath = filePath
    this.log = log
    this.state = emptyState()
    this.load()
  }

  load() {
    if (!this.filePath || !existsSync(this.filePath)) {
      this.state = emptyState()
      return
    }
    try {
      const raw = readFileSync(this.filePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (isPlainObject(parsed) && parsed.version === SCHEMA_VERSION && isPlainObject(parsed.families)) {
        this.state = {
          version: SCHEMA_VERSION,
          families: parsed.families,
          sessionToRoot: isPlainObject(parsed.sessionToRoot) ? parsed.sessionToRoot : {},
        }
        this.rebuildSessionToRoot()
      } else {
        this.state = emptyState()
      }
    } catch (error) {
      this.log?.warn?.(`dsh-chat-enhance: failed to load versions store (${this.filePath}): ${error?.message ?? error}`)
      this.state = emptyState()
    }
  }

  save() {
    if (!this.filePath) return
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8')
      renameSync(tmp, this.filePath)
    } catch (error) {
      this.log?.error?.(`dsh-chat-enhance: failed to persist versions store: ${error?.message ?? error}`)
    }
  }

  rebuildSessionToRoot() {
    const map = {}
    for (const [rootId, family] of Object.entries(this.state.families)) {
      map[rootId] = rootId
      if (isPlainObject(family?.members)) {
        for (const memberId of Object.keys(family.members)) {
          map[memberId] = rootId
        }
      }
    }
    this.state.sessionToRoot = map
  }

  /**
   * Resolve the family root sessionId for any session (returns sessionId itself if not in a family yet).
   *
   * @param {string} sessionId
   * @returns {string}
   */
  getRootSessionId(sessionId) {
    return this.state.sessionToRoot[sessionId] ?? sessionId
  }

  /**
   * Whether `sessionId` is a plugin-managed non-root side branch.
   *
   * @param {string} sessionId
   * @returns {boolean}
   */
  isManagedSide(sessionId) {
    const rootId = this.state.sessionToRoot[sessionId]
    return typeof rootId === 'string' && rootId !== sessionId
  }

  /**
   * Return the pending edited user messageId for `sessionId` if it was created by an unsent edit.
   *
   * @param {string} sessionId
   * @returns {string | null}
   */
  getPendingEditedMessageId(sessionId) {
    const rootId = this.state.sessionToRoot[sessionId]
    if (!rootId) return null
    const family = this.state.families[rootId]
    const member = family?.members?.[sessionId]
    return typeof member?.pendingUserMessageId === 'string' ? member.pendingUserMessageId : null
  }

  /**
   * Clear pending edited user message flag once a prompt or reply settles on this session.
   *
   * @param {string} sessionId
   */
  clearPendingEditedMessageId(sessionId) {
    const rootId = this.state.sessionToRoot[sessionId]
    if (!rootId) return
    const member = this.state.families[rootId]?.members?.[sessionId]
    if (member && member.pendingUserMessageId !== undefined) {
      delete member.pendingUserMessageId
      this.save()
    }
  }

  ensureFamily(rootSessionId) {
    let family = this.state.families[rootSessionId]
    if (!family) {
      const now = Date.now()
      family = {
        rootSessionId,
        createdAt: now,
        members: {
          [rootSessionId]: {
            sessionId: rootSessionId,
            isRoot: true,
            createdAt: now,
          },
        },
        branchPoints: {},
      }
      this.state.families[rootSessionId] = family
      this.state.sessionToRoot[rootSessionId] = rootSessionId
    }
    return family
  }

  /**
   * Register a newly created variant session under the same family as `sourceSessionId`.
   *
   * @param {object} params
   * @param {string} params.sourceSessionId
   * @param {string} params.newSessionId
   * @param {string | null} params.branchPointKey Deterministic prefix fingerprint; if null, attaches member without creating a branch point (e.g. send-only tail + fake reply).
   * @param {string} [params.pendingUserMessageId]
   * @param {boolean} [params.replaceSourceSlot] When true, replaces `sourceSessionId` in-place in all existing branch slots instead of appending a new branch.
   */
  registerVariant({
    sourceSessionId,
    newSessionId,
    branchPointKey,
    pendingUserMessageId,
    replaceSourceSlot = false,
  }) {
    const rootId = this.getRootSessionId(sourceSessionId)
    const family = this.ensureFamily(rootId)
    const now = Date.now()

    if (replaceSourceSlot && sourceSessionId !== rootId) {
      this._replaceSessionInFamily(family, sourceSessionId, newSessionId, {
        pendingUserMessageId,
      })
      this.save()
      return { rootSessionId: rootId, branchPointId: null }
    }

    family.members[newSessionId] = {
      sessionId: newSessionId,
      isRoot: false,
      parentSessionId: sourceSessionId,
      createdAt: now,
      ...(pendingUserMessageId ? { pendingUserMessageId } : {}),
    }
    this.state.sessionToRoot[newSessionId] = rootId

    // Inherit ancestor branch memberships from sourceSessionId so nested branches stay visible under outer `< x / n >` switchers.
    for (const bp of Object.values(family.branchPoints)) {
      if (bp.key === branchPointKey) continue
      for (const branch of bp.branches) {
        if (branch.memberSessionIds.includes(sourceSessionId)) {
          if (!branch.memberSessionIds.includes(newSessionId)) {
            branch.memberSessionIds.push(newSessionId)
          }
          branch.lastActiveSessionId = newSessionId
        }
      }
    }

    let targetBp = null
    if (typeof branchPointKey === 'string' && branchPointKey !== '') {
      targetBp = Object.values(family.branchPoints).find((bp) => bp.key === branchPointKey) ?? null
      if (!targetBp) {
        const bpId = `bp-${randomUUID()}`
        targetBp = {
          id: bpId,
          key: branchPointKey,
          createdAt: now,
          branches: [
            {
              branchId: `br-${randomUUID()}`,
              seedSessionId: sourceSessionId,
              lastActiveSessionId: sourceSessionId,
              memberSessionIds: [sourceSessionId],
              createdAt: now,
            },
          ],
        }
        family.branchPoints[bpId] = targetBp
      } else {
        // Ensure sourceSessionId belongs to one of the existing branches
        const hasSource = targetBp.branches.some((b) => b.memberSessionIds.includes(sourceSessionId))
        if (!hasSource) {
          targetBp.branches.push({
            branchId: `br-${randomUUID()}`,
            seedSessionId: sourceSessionId,
            lastActiveSessionId: sourceSessionId,
            memberSessionIds: [sourceSessionId],
            createdAt: now,
          })
        }
      }

      targetBp.branches.push({
        branchId: `br-${randomUUID()}`,
        seedSessionId: newSessionId,
        lastActiveSessionId: newSessionId,
        memberSessionIds: [newSessionId],
        createdAt: now,
      })
    }

    this.save()
    return {
      rootSessionId: rootId,
      branchPointId: targetBp?.id ?? null,
    }
  }

  /**
   * Replace an unsent/placeholder non-root session slot with a newly finalized session.
   */
  _replaceSessionInFamily(family, oldSessionId, newSessionId, { pendingUserMessageId } = {}) {
    const oldMember = family.members[oldSessionId]
    const now = Date.now()
    delete family.members[oldSessionId]
    delete this.state.sessionToRoot[oldSessionId]

    family.members[newSessionId] = {
      sessionId: newSessionId,
      isRoot: false,
      parentSessionId: oldMember?.parentSessionId ?? family.rootSessionId,
      createdAt: oldMember?.createdAt ?? now,
      ...(pendingUserMessageId ? { pendingUserMessageId } : {}),
    }
    this.state.sessionToRoot[newSessionId] = family.rootSessionId

    for (const bp of Object.values(family.branchPoints)) {
      for (const branch of bp.branches) {
        if (branch.seedSessionId === oldSessionId) branch.seedSessionId = newSessionId
        if (branch.lastActiveSessionId === oldSessionId) branch.lastActiveSessionId = newSessionId
        const idx = branch.memberSessionIds.indexOf(oldSessionId)
        if (idx !== -1) {
          branch.memberSessionIds[idx] = newSessionId
        }
      }
    }
  }

  /**
   * Record that `sessionId` is currently active in its family, updating `lastActiveSessionId`
   * on every branch containing it so switching back to that branch restores this nested leaf.
   *
   * @param {string} sessionId
   */
  markActive(sessionId) {
    const rootId = this.state.sessionToRoot[sessionId]
    if (!rootId) return false
    const family = this.state.families[rootId]
    if (!family) return false
    let changed = false
    for (const bp of Object.values(family.branchPoints)) {
      for (const branch of bp.branches) {
        if (branch.memberSessionIds.includes(sessionId) && branch.lastActiveSessionId !== sessionId) {
          branch.lastActiveSessionId = sessionId
          changed = true
        }
      }
    }
    if (changed) this.save()
    return changed
  }

  /**
   * Compute `< x / n >` switcher descriptors for all branch points present along `sessionId`'s timeline.
   *
   * @param {string} sessionId
   * @param {Array<{ branchPointKey: string, userMessageId: string, assistantMessageId: string | null, turnNumber: number | null }>} slots
   */
  resolveSwitchers(sessionId, slots) {
    const rootId = this.getRootSessionId(sessionId)
    const family = this.state.families[rootId]
    const byMessageId = {}
    const byTurn = {}

    if (!family) {
      return {
        rootSessionId: rootId,
        isManagedSide: false,
        pendingEditedMessageId: null,
        byMessageId,
        byTurn,
      }
    }

    const bpByKey = new Map()
    for (const bp of Object.values(family.branchPoints)) {
      if (bp.branches.length >= 2) {
        bpByKey.set(bp.key, bp)
      }
    }

    for (const slot of slots) {
      const bp = bpByKey.get(slot.branchPointKey)
      if (!bp) continue
      const activeIndex = bp.branches.findIndex((b) => b.memberSessionIds.includes(sessionId))
      if (activeIndex === -1) continue
      const total = bp.branches.length
      const prevBranch = activeIndex > 0 ? bp.branches[activeIndex - 1] : null
      const nextBranch = activeIndex < total - 1 ? bp.branches[activeIndex + 1] : null
      const descriptor = {
        branchPointId: bp.id,
        index: activeIndex + 1,
        total,
        prevSessionId: prevBranch ? prevBranch.lastActiveSessionId : null,
        nextSessionId: nextBranch ? nextBranch.lastActiveSessionId : null,
      }
      if (slot.userMessageId) byMessageId[slot.userMessageId] = descriptor
      if (slot.assistantMessageId) byMessageId[slot.assistantMessageId] = descriptor
      if (typeof slot.turnNumber === 'number') byTurn[String(slot.turnNumber)] = descriptor
    }

    return {
      rootSessionId: rootId,
      isManagedSide: rootId !== sessionId,
      pendingEditedMessageId: this.getPendingEditedMessageId(sessionId),
      byMessageId,
      byTurn,
    }
  }

  /**
   * Prune deleted sessions and collapse degenerate branch points (< 2 surviving branches).
   *
   * @param {Set<string>} existingSessionIds
   * @returns {boolean} true if state changed
   */
  reconcile(existingSessionIds) {
    if (!(existingSessionIds instanceof Set)) return false
    let changed = false

    for (const [rootId, family] of Object.entries(this.state.families)) {
      if (!existingSessionIds.has(rootId)) {
        delete this.state.families[rootId]
        changed = true
        continue
      }

      for (const memberId of Object.keys(family.members)) {
        if (!existingSessionIds.has(memberId)) {
          delete family.members[memberId]
          changed = true
        }
      }

      for (const [bpId, bp] of Object.entries(family.branchPoints)) {
        const nextBranches = []
        for (const branch of bp.branches) {
          const surviving = branch.memberSessionIds.filter((id) => existingSessionIds.has(id))
          if (surviving.length !== branch.memberSessionIds.length) changed = true
          if (surviving.length === 0) {
            changed = true
            continue
          }
          const seedSessionId = existingSessionIds.has(branch.seedSessionId) ? branch.seedSessionId : surviving[0]
          const lastActiveSessionId = existingSessionIds.has(branch.lastActiveSessionId)
            ? branch.lastActiveSessionId
            : surviving[surviving.length - 1]
          if (seedSessionId !== branch.seedSessionId || lastActiveSessionId !== branch.lastActiveSessionId) {
            changed = true
          }
          nextBranches.push({
            ...branch,
            seedSessionId,
            lastActiveSessionId,
            memberSessionIds: surviving,
          })
        }
        if (nextBranches.length < 2) {
          delete family.branchPoints[bpId]
          changed = true
        } else {
          bp.branches = nextBranches
        }
      }

      if (Object.keys(family.branchPoints).length === 0 && Object.keys(family.members).length <= 1) {
        delete this.state.families[rootId]
        changed = true
      }
    }

    if (changed) {
      this.rebuildSessionToRoot()
      this.save()
    }
    return changed
  }
}
