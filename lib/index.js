/**
 * dsh-chat-enhance — Host half (DSH 0.4.x).
 *
 * Exposes the private `/chat-enhance` RPC channel reusing DSH's own
 * `connection.requestRejection` owner fence, maintains the persistent
 * VersionTree index under `%DSH_HOME%/plugin-data/dsh-chat-enhance/versions.json`,
 * and performs all non-destructive fork/edit/resend/fake-reply/send-only/continue/branch
 * operations via official DSH Host services.
 *
 * @module dsh-chat-enhance
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { CHANNEL, createRpcRoute } from './channel.js'
import { createSessionOps } from './session-ops.js'
import { VersionTreeStore } from './versions.js'

export const name = 'dsh-chat-enhance'

function resolveDataDir() {
  const base =
    typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
      ? process.env.DSH_HOME.trim()
      : join(homedir(), '.dsh')
  return join(base, 'plugin-data', name)
}

export function apply(ctx) {
  const log = ctx.logger ?? console
  const versionsPath = join(resolveDataDir(), 'versions.json')
  const versions = new VersionTreeStore(versionsPath, log)

  ctx.inject(
    [
      'webServer',
      'connection',
      'sessionController',
      'sessionQuery',
      'sessionData',
      'sessions',
      'agents',
      'workspaceRegistry',
    ],
    (scoped) => {
      const ops = createSessionOps({ ctx: scoped, versions, log })

      // Reconcile stored families lazily after workspace registry finishes loading.
      const reconcileTimer = setTimeout(() => {
        ops.reconcileNow()
      }, 3000)
      if (typeof reconcileTimer.unref === 'function') reconcileTimer.unref()
      scoped.effect(() => () => clearTimeout(reconcileTimer), `${name}: reconcile timer`)

      // Reconcile whenever sessions are removed/disposed? Avoid aggressive pruning on cold unload,
      // only clear pending-edit flag once a real turn starts on a pending edited session.
      scoped.effect(
        () =>
          scoped.on('session/event', (session, event) => {
            if (event?.type === 'turn/start') {
              versions.clearPendingEditedMessageId(session.id)
            }
          }),
        `${name}: clear pending edit flag on turn start`,
      )

      const handler = {
        ping: (p) => ops.ping(p),
        getSessionState: (p) => ops.getSessionState(p),
        editUserMessage: (p) => ops.editUserMessage(p),
        editAssistantMessage: (p) => ops.editAssistantMessage(p),
        resendMessage: (p) => ops.resendMessage(p),
        addFakeReply: (p) => ops.addFakeReply(p),
        appendUserOnly: (p) => ops.appendUserOnly(p),
        continueGeneration: (p) => ops.continueGeneration(p),
        branchFromUserMessage: (p) => ops.branchFromUserMessage(p),
        switchVersion: (p) => ops.switchVersion(p),
      }

      scoped.effect(
        () =>
          scoped.webServer.register({
            kind: 'prefix',
            path: CHANNEL,
            handler: createRpcRoute({ handler, connection: scoped.connection, log }),
          }),
        `${name}: rpc channel`,
      )

      log?.info?.(`dsh-chat-enhance: Host RPC channel registered at ${CHANNEL}`)
    },
  )
}
