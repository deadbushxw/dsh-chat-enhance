/**
 * dsh-chat-enhance - Host plugin entry.
 *
 * What this half owns, and why it has to exist
 * --------------------------------------------
 * Most of this plugin is browser-side: editing a message, resending it, and
 * branching all ride on APIs the client already has (`sessions.fork`,
 * `sessions.open`, the composer's `inputActions`). Exactly two of its features
 * cannot be expressed client-side, because they need to write into the session
 * log without asking the model anything:
 *
 *   * "send without asking" - append a `user/message` and stop;
 *   * "add a fake reply"    - append an `assistant/message` the model never wrote.
 *
 * Both are `Session#append` calls, and `Session` lives in the Host. That is the
 * whole reason this file exists.
 *
 * How the two halves talk
 * -----------------------
 * Over a private Connection RPC channel rather than a Typert Remote. A Remote
 * would need a wire descriptor on each side, and the client half is served as a
 * hand-written browser bundle with no schema library in its module table; a
 * channel needs neither, and the channel is fenced by the same trusted-host and
 * browser-auth check as every other Host route (`dsh-client-connection`).
 *
 * The channel's contract is small on purpose: one JSON payload in, one
 * `{ ok: true, value }` or `{ ok: false, error: { code, message, details } }`
 * envelope out. Business refusals are *returned*, not thrown, so the client can
 * show a specific reason; only genuine faults escape as `internal`.
 *
 * The one guarantee that matters
 * ------------------------------
 * Appending is a one-way door with almost no validation on the way in and a
 * strict check on the way back out, so a malformed event can make a session
 * permanently unloadable. Every payload is therefore built and validated in
 * `events.js` before it reaches `session.append`, and nothing in this file
 * invents message fields.
 *
 * @module dsh-chat-enhance
 */

import { randomUUID } from 'node:crypto';

import { buildAssistantMessageData, buildUserMessageData, resolvePlacement, resolveRoute, validateUserContent } from './events.js';
import { LedgerStore, ledgerFilePath } from './ledger.js';
import { anchorsOf, familyOf, reconcile, versionNumber, versionsAt } from './versions.js';

/** Cordis plugin name, used by the Loader for diagnostics. */
export const name = 'dsh-chat-enhance';

/**
 * Host services this plugin needs.
 *
 * The list gates activation: Cordis withholds `apply` until every named service
 * exists, so the plugin never runs half-wired. It is *not* what makes the
 * services resolvable inside `apply` — see the scoped `ctx.inject()` in
 * {@link apply} for why that matters.
 */
export const inject = ['connection', 'webServer', 'sessions'];

/** Private RPC channel. Must satisfy Connection's `^/[A-Za-z0-9._~-]+$` grammar and may not be `/api`. */
const CHANNEL = '/chat-enhance';

/** Ledger file format version reported by {@link hello}. */
const LEDGER_VERSION = 1;

/**
 * Minimal logger used when the Host has no logger service available.
 * @returns a console-backed logger
 */
function consoleLogger() {
  return {
    debug: () => {},
    info: () => {},
    warn: (...args) => console.warn(...args),
    error: (...args) => console.error(...args),
  };
}

/**
 * Resolve a logger from the Host context without assuming its exact shape.
 * @param ctx - the plugin context
 * @returns a logger with `debug`/`info`/`warn`/`error`
 */
function resolveLogger(ctx) {
  try {
    const service = ctx?.logger;
    if (service === undefined || service === null) return consoleLogger();
    if (typeof service.warn === 'function') return service;
    if (typeof service === 'function') {
      const named = service(name);
      if (named !== undefined && named !== null && typeof named.warn === 'function') return named;
    }
  } catch {
    /* fall through to the console logger */
  }
  return consoleLogger();
}

/**
 * Build a success envelope.
 * @param value - JSON-serializable result
 * @returns the wire envelope
 */
function ok(value) {
  return { ok: true, value };
}

/**
 * Build a business-failure envelope.
 *
 * `details` is always an object because the browser's response parser rejects a
 * non-object there, which would turn a precise refusal into a transport error.
 *
 * @param code - stable machine-readable reason
 * @param message - one sentence for a human
 * @param details - optional extra fields
 * @returns the wire envelope
 */
function fail(code, message, details = {}) {
  return { ok: false, error: { code, message, details } };
}

/**
 * Whether a value is a usable session id.
 * @param value - candidate
 * @returns true for a non-empty string
 */
function isId(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Whether a value is a non-negative safe integer.
 * @param value - candidate
 * @returns true for a usable sequence
 */
function isSeq(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The Host half's behaviour, as a plain object rather than a Service subclass.
 *
 * Nothing here needs a class: the only thing the Connection layer requires is a
 * handler function, and a plain closure is easier to test than a fiber-bound
 * service.
 *
 * @param options - wiring
 * @param options.ctx - plugin context carrying `sessions`
 * @param options.ledger - the version ledger store
 * @param options.log - logger
 * @returns the channel handler
 */
export function createHandler({ ctx, ledger, log }) {
  /**
   * Resolve a live session or explain why it cannot be written to.
   *
   * Only a live session can be appended to: the store's publication step needs
   * the attachment the store itself registered, and a session that exists only
   * on disk cannot participate. In practice the client only ever asks about the
   * session it is displaying, which is live by construction, so a failure here
   * means the tab is talking about a session that was closed underneath it.
   *
   * @param sessionId - session to resolve
   * @returns `{ ok: true, session }` or a failure envelope
   */
  const liveSession = (sessionId) => {
    if (!isId(sessionId)) return fail('bad-request', 'A session id is required.');
    let session;
    try {
      session = ctx.sessions.get(sessionId);
    } catch (error) {
      return fail('session-unavailable', `The session store refused to look up ${sessionId}: ${error?.message ?? error}`);
    }
    if (session === undefined || session === null) {
      return fail('session-not-live', 'That session is not open, so this plugin cannot add to it. Reopen it and try again.');
    }
    return { ok: true, session };
  };

  /**
   * Wait for the appended tail to reach disk.
   *
   * Persistence is write-behind and already scheduled by the time `append`
   * returns, so this is a barrier rather than the mechanism. It matters because
   * the user's next action is usually a fork or a resend, both of which read the
   * log back; acknowledging before the bytes are durable would make "it is in the
   * history now" a promise the process might not keep.
   *
   * A barrier failure is reported and ignored. The event is already in the live
   * log and will be written by the ordinary drain, so refusing the operation
   * would be strictly worse than accepting it.
   *
   * @param session - the live session just appended to
   */
  const durable = async (session) => {
    try {
      await ctx.sessions.flush(session);
      return true;
    } catch (error) {
      log?.warn?.(`dsh-chat-enhance: appended to ${session.id} but could not flush it: ${error?.message ?? error}`);
      return false;
    }
  };

  return {
    /**
     * Capability probe.
     *
     * The client half renders its Host-backed buttons only when this answers, so
     * a deployment where the channel cannot be registered degrades to the
     * client-only feature set instead of offering buttons that always fail.
     *
     * @returns the envelope describing this Host half
     */
    async hello() {
      return ok({
        plugin: name,
        ledgerVersion: LEDGER_VERSION,
        operations: ['hello', 'listVersions', 'recordFork', 'appendUserMessage', 'appendAssistantMessage'],
      });
    },

    /**
     * Report every version this plugin knows for one session's family.
     *
     * @param request - `{ sessionId }`
     * @returns the family root and its anchors
     */
    async listVersions(request) {
      const sessionId = request?.sessionId;
      if (!isId(sessionId)) return fail('bad-request', 'A session id is required.');
      const familyRoot = familyOf(ledger.value, sessionId);
      if (familyRoot === null) return ok({ familyRoot: null, anchors: [] });
      return ok({
        familyRoot,
        anchors: anchorsOf(ledger.value, familyRoot).map(([anchorSeq, siblings]) => ({
          anchorSeq,
          siblings,
          current: siblings.includes(sessionId) ? siblings.indexOf(sessionId) + 1 : 0,
        })),
      });
    },

    /**
     * Record that a fork happened, and say where the new version sits.
     *
     * The client supplies the family root and anchor because it already holds the
     * session list and the chat snapshot that produced them; re-deriving them
     * here would mean scanning every session log to answer a question the asker
     * could answer for free. The values are validated rather than trusted,
     * because a wrong anchor would mislabel versions in the UI.
     *
     * @param request - `{ sessionId, childId, familyRoot, anchorSeq, parentSessionId }`
     * @returns the recorded family and the new session's version number
     */
    async recordFork(request) {
      const { childId, familyRoot, parentSessionId, sessionId } = request ?? {};
      const anchorSeq = request?.anchorSeq;
      if (!isId(sessionId)) return fail('bad-request', 'A session id is required.');
      if (!isId(childId)) return fail('bad-request', 'A child session id is required.');
      if (!isId(familyRoot)) return fail('bad-request', 'A family root is required.');
      if (typeof anchorSeq !== 'number' || !Number.isSafeInteger(anchorSeq) || anchorSeq < 0) {
        return fail('bad-request', 'The fork anchor must be a non-negative integer.');
      }
      if (isId(parentSessionId) && parentSessionId !== sessionId) {
        // The client's own lineage already disagreed with the session it forked
        // from; keeping its answer would make the ledger describe a fork that
        // did not happen.
        return fail('bad-request', 'The recorded parent does not match the session the fork was made from.');
      }
      await ledger.record({ familyRoot, anchorSeq, childId });
      return ok({
        familyRoot,
        anchorSeq,
        version: versionNumber(ledger.value, familyRoot, anchorSeq, childId),
        siblings: versionsAt(ledger.value, familyRoot, anchorSeq),
      });
    },

    /**
     * Append a user message and stop, without starting a turn.
     *
     * The message is written with `source.kind === 'user'`, which is what makes
     * DSH render it as the user's own bubble rather than a context row. That is
     * deliberate: this operation exists to place a line in the history as though
     * the user had sent it. README.md > "Send without asking" states the
     * consequence — the model will treat it as something the user said as soon as
     * the next turn runs.
     *
     * @param request - `{ sessionId, content, rpcId? }`
     * @returns the assigned sequence and message id
     */
    async appendUserMessage(request) {
      const { sessionId, content, rpcId } = request ?? {};
      const resolved = liveSession(sessionId);
      if (!resolved.ok) return resolved;
      const validated = validateUserContent(content);
      if (!validated.ok) return fail(validated.error, 'That message has no content this plugin can write.');
      const messageId = `dsh-chat-enhance-user-${randomUUID()}`;
      let data;
      try {
        data = buildUserMessageData({ id: messageId, content: validated.content, rpcId: isId(rpcId) ? rpcId : undefined });
      } catch (error) {
        return fail('invalid-message', String(error?.message ?? error));
      }
      try {
        // `surfaceOp: 'append'` is mandatory for a message-producing event: DSH's
        // surface fold rejects a bare message event, and this plugin never
        // replaces a range, so 'append' is the only correct marker.
        const event = resolved.session.append('user/message', data, { surfaceOp: 'append' });
        await durable(resolved.session);
        return ok({ seq: event.seq, messageId });
      } catch (error) {
        return fail('append-failed', `The session refused the message: ${error?.message ?? error}`);
      }
    },

    /**
     * Append an assistant message the model never produced.
     *
     * This is the honest version of "edit what the model said": rather than
     * covering up the original, it writes a new assistant turn at the tail of the
     * log. The load-time validator requires `source.kind === 'model'` with a real
     * provider/model pair, and the only place this plugin may get one is the
     * session's own last `request/header`; inventing a route would produce a
     * session that cannot be reopened. A session that never sent a request
     * therefore refuses, and says so.
     *
     * @param request - `{ sessionId, text }`
     * @returns the assigned sequence and message id
     */
    async appendAssistantMessage(request) {
      const { sessionId, text } = request ?? {};
      const resolved = liveSession(sessionId);
      if (!resolved.ok) return resolved;
      if (typeof text !== 'string' || text.trim().length === 0) return fail('text-blank', 'Write something for the assistant to have said.');
      const events = resolved.session.events;
      const route = resolveRoute(events);
      if (route === null) {
        return fail(
          'route-unavailable',
          'This session has not sent a request yet, so there is no provider and model to attribute an assistant message to.',
        );
      }
      const placement = resolvePlacement(events);
      const messageId = `dsh-chat-enhance-assistant-${randomUUID()}`;
      let data;
      try {
        data = buildAssistantMessageData({ id: messageId, text, turn: placement.turn, step: placement.step, ...route });
      } catch (error) {
        return fail('invalid-message', String(error?.message ?? error));
      }
      try {
        const event = resolved.session.append('assistant/message', data, { surfaceOp: 'append', sourceEventSeqs: [] });
        await durable(resolved.session);
        return ok({ seq: event.seq, messageId });
      } catch (error) {
        return fail('append-failed', `The session refused the message: ${error?.message ?? error}`);
      }
    },
  };
}

/**
 * Wire the plugin into the Host.
 *
 * Everything is registered inside one effect, so a single disposal withdraws the
 * RPC channel and stops the ledger's write chain.
 *
 * @param ctx - the plugin context
 * @param config - the resolved plugin configuration (this plugin declares none)
 */
export function apply(ctx, config) {
  void config;
  const log = resolveLogger(ctx);

  let ledger;
  try {
    ledger = new LedgerStore({ path: ledgerFilePath(), log });
  } catch (error) {
    log?.error?.(`dsh-chat-enhance: cannot resolve its data directory: ${error?.message ?? error}`);
    return;
  }

  // Everything below runs inside a scoped context, not the plugin's own.
  //
  // This is not stylistic. `connection.rpc.handle()` registers its channel as a
  // prefix route on the context that *read* the service, and that context must
  // therefore be able to resolve `webServer` itself. A plugin-level `inject`
  // array gates activation but does not give the plugin's own context that
  // resolution — verified the hard way, by a live install that failed with
  // `cannot get property "webServer" without inject` while `webServer` was
  // already listed in `inject`. `ctx.inject(names, callback)` builds the context
  // that does have them, which is the same shape DSH's own packages use.
  ctx.inject(['connection', 'webServer', 'sessions'], (scoped) => {
    const handler = createHandler({ ctx: scoped, ledger, log });

    scoped.effect(() => {
      // The ledger is loaded before the channel opens, so the first
      // `listVersions` a fresh page asks never races the file read. A load
      // failure is already contained inside the store.
      const ready = ledger.load().catch((error) => {
        log?.warn?.(`dsh-chat-enhance: could not read its version ledger: ${error?.message ?? error}`);
      });

      const withdraw = scoped.connection.rpc.handle(CHANNEL, async (endpoint, payload) => {
        await ready;
        const method = handler[endpoint];
        if (typeof method !== 'function') {
          return fail('unknown-endpoint', `No such chat-enhance operation: ${String(endpoint)}`);
        }
        try {
          const result = await method(payload);
          return result ?? ok(null);
        } catch (error) {
          // A thrown handler aborts the HTTP response entirely, which the client
          // would report as a transport failure with no reason attached. Turning
          // it into a contained envelope keeps the failure legible.
          log?.error?.(`dsh-chat-enhance: ${endpoint} failed: ${error?.stack ?? error}`);
          return fail('internal', `chat-enhance ${endpoint} failed: ${error?.message ?? error}`);
        }
      });

      // Reconcile against the sessions DSH can still see, so a version the user
      // cannot open is never offered. This is best-effort: an unavailable list
      // leaves the ledger untouched rather than emptying it.
      void reconcileWithLiveSessions(scoped, ledger, log);

      return () => {
        withdraw?.();
      };
    }, 'dsh-chat-enhance: rpc channel');

    log?.debug?.(`dsh-chat-enhance: ready (ledger: ${ledger.path})`);
  });
}

/**
 * Drop ledger entries whose session no longer exists.
 *
 * The ledger is a cache over the session catalog, and sessions can be deleted
 * outside this plugin. Pruning keeps `x/n` honest at the cost of one catalog
 * read; when the catalog is unavailable the ledger keeps its entries, because
 * offering a version that cannot be opened is a smaller failure than forgetting
 * every fork the user made.
 *
 * @param ctx - plugin context
 * @param ledger - the ledger store
 * @param log - logger
 */
async function reconcileWithLiveSessions(ctx, ledger, log) {
  try {
    const persistence = ctx.get('sessionPersistence');
    if (persistence === undefined || persistence === null || typeof persistence.listSnapshots !== 'function') return;
    const snapshots = await persistence.listSnapshots();
    const live = new Set();
    for (const snapshot of snapshots) {
      const id = snapshot?.header?.id;
      if (typeof id === 'string' && id.length > 0) live.add(id);
    }
    // A live session is appendable and therefore must never be pruned, even when
    // the catalog is still catching up with a fork that just happened.
    for (const session of ctx.sessions.list()) live.add(session.id);
    if (live.size === 0) return;
    const pruned = ledger ? reconcile(ledger.value, live) : null;
    if (pruned !== null && JSON.stringify(pruned) !== JSON.stringify(ledger.value)) await ledger.replace(pruned);
  } catch (error) {
    log?.debug?.(`dsh-chat-enhance: skipped version reconciliation: ${error?.message ?? error}`);
  }
}
