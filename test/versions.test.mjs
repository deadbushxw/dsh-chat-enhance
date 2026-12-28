import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VersionTreeStore } from '../lib/versions.js'

test('VersionTreeStore tracks nested branches, lastActiveSessionId, slot replacement, persistence, and reconciliation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ce-versions-'))
  const file = join(dir, 'versions.json')
  try {
    const store = new VersionTreeStore(file)

    // Turn 1 edit on root -> v1b
    store.registerVariant({
      sourceSessionId: 'root',
      newSessionId: 'v1b',
      branchPointKey: 'bp:0:root',
      pendingUserMessageId: 'u1-edited',
    })
    assert.equal(store.getRootSessionId('v1b'), 'root')
    assert.equal(store.isManagedSide('v1b'), true)
    assert.equal(store.isManagedSide('root'), false)
    assert.equal(store.getPendingEditedMessageId('v1b'), 'u1-edited')

    // Resend on pending v1b replaces its slot with v1b-sent instead of creating < 3 / 3 >
    store.registerVariant({
      sourceSessionId: 'v1b',
      newSessionId: 'v1b-sent',
      branchPointKey: 'bp:0:root',
      replaceSourceSlot: true,
    })
    assert.equal(store.getPendingEditedMessageId('v1b-sent'), null)
    let sw = store.resolveSwitchers('v1b-sent', [
      { branchPointKey: 'bp:0:root', userMessageId: 'u1b', assistantMessageId: 'a1b', turnNumber: 1 },
    ])
    assert.equal(sw.byMessageId['u1b'].index, 2)
    assert.equal(sw.byMessageId['u1b'].total, 2)
    assert.equal(sw.byMessageId['u1b'].prevSessionId, 'root')
    assert.equal(sw.byMessageId['a1b'].index, 2)

    // Nested Turn 2 edit under v1b-sent -> v1b-t2b
    store.registerVariant({
      sourceSessionId: 'v1b-sent',
      newSessionId: 'v1b-t2b',
      branchPointKey: 'bp:1:abc123',
    })

    // Root's Turn 1 ">" should remember the nested leaf v1b-t2b!
    const rootSw = store.resolveSwitchers('root', [
      { branchPointKey: 'bp:0:root', userMessageId: 'u1', assistantMessageId: 'a1', turnNumber: 1 },
    ])
    assert.equal(rootSw.byMessageId['u1'].index, 1)
    assert.equal(rootSw.byMessageId['u1'].total, 2)
    assert.equal(rootSw.byMessageId['u1'].nextSessionId, 'v1b-t2b')

    // Reload from disk verifies atomic persistence
    const reloaded = new VersionTreeStore(file)
    const nestedSw = reloaded.resolveSwitchers('v1b-t2b', [
      { branchPointKey: 'bp:0:root', userMessageId: 'u1b', assistantMessageId: 'a1b', turnNumber: 1 },
      { branchPointKey: 'bp:1:abc123', userMessageId: 'u2b', assistantMessageId: 'a2b', turnNumber: 2 },
    ])
    assert.equal(nestedSw.byMessageId['u1b'].index, 2)
    assert.equal(nestedSw.byMessageId['u1b'].total, 2)
    assert.equal(nestedSw.byMessageId['u2b'].index, 2)
    assert.equal(nestedSw.byMessageId['u2b'].total, 2)
    assert.equal(nestedSw.byMessageId['u2b'].prevSessionId, 'v1b-sent')

    // Reconcile when v1b-t2b is deleted collapses inner branch point and falls back outer leaf to v1b-sent
    const changed = reloaded.reconcile(new Set(['root', 'v1b-sent']))
    assert.equal(changed, true)
    const afterReconcile = reloaded.resolveSwitchers('root', [
      { branchPointKey: 'bp:0:root', userMessageId: 'u1', assistantMessageId: 'a1', turnNumber: 1 },
    ])
    assert.equal(afterReconcile.byMessageId['u1'].nextSessionId, 'v1b-sent')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
