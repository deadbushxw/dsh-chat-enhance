/**
 * dsh-chat-enhance - browser half.
 *
 * What the user gets
 * ------------------
 *   * under every user message: edit, resend, branch, version switch, and
 *     "add a reply the model never wrote";
 *   * on every answered turn: resend the turn, continue a truncated answer, and
 *     switch between versions;
 *   * beside the composer's send button: send into the history without asking
 *     the model.
 *
 * Every operation that changes history does it by forking a real session
 * (`sessions.fork`), never by rewriting the log. The old history stays readable
 * and the new one is a sibling; `x/n` moves between them. That invariant is the
 * reason this plugin exists at all.
 *
 * Three facts about the host UI this file has to live with
 * --------------------------------------------------------
 *  1. The user message row has no extension seat. `conversation.chat.node` is a
 *     keyed slot whose `user` key is taken, and the row's action strip is
 *     hard-coded copy + clock. So this plugin decorates the row element itself,
 *     keyed on the `data-chat-anchor-key` attribute DSH already emits. Nothing
 *     here matches on a hashed CSS class, and a failure to decorate hides the
 *     bar rather than disturbing the transcript.
 *  2. The assistant action strip *is* extensible
 *     (`conversation.chat.assistant-actions`), and its occupants receive only a
 *     `messageId`. Everything else — the chat snapshot, the session id, the
 *     composer verbs — arrives through the slot's standard props.
 *  3. Two operations cannot be expressed in the browser at all: appending a user
 *     message without starting a turn, and appending an assistant message the
 *     model never wrote. Both go to the Host half over a private RPC channel
 *     (`/chat-enhance`). If that channel is unavailable the other five
 *     operations still work; only those two buttons disappear.
 *
 * Modules
 * -------
 * The browser half is served as a hand-written bundle in DSH's lazy-CJS factory
 * format, so it is one self-contained file by construction: relative imports
 * would not resolve, and the platform module table offers only React, Cordis and
 * a few UI libraries. The pure rules it needs are therefore written out here,
 * and the reference implementations live in `versions.js` / `events.js`, which
 * the Host half and the unit tests share.
 *
 * @module dsh-chat-enhance/client
 */

window.__ModuleLoader__.load({
  // Must equal the package name: client halves are registered by package id.
  id: 'dsh-chat-enhance',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Package name, and the Loader row id this bundle declares (they match). */
    const PACKAGE_NAME = 'dsh-chat-enhance';
    /** Locale dictionary namespace owned by this plugin. */
    const NS = 'dsh-chat-enhance';
    /** Private Host RPC channel; must match the Host half's constant. */
    const CHANNEL = '/chat-enhance';
    /** Action-bar slot entry id. Fresh on purpose: an existing list id at the same priority throws. */
    const ACTIONS_ID = 'chat-enhance';
    /** Node kinds that mark the end of a turn, by how the turn ended. */
    const TURN_END_KINDS = new Set(['turn-tail', 'turn-error', 'turn-max-tokens']);

    /**
     * Icons come from the platform module table. Each is looked up defensively:
     * an icon that a future DSH renames should cost a missing glyph, not a
     * broken plugin.
     */
    const icons = (() => {
      let primitives = {};
      try {
        primitives = require('@deepseek-ai/dsh-client-ui-primitives') ?? {};
      } catch {
        primitives = {};
      }
      return {
        edit: primitives.IconEditOutline16 ?? null,
        refresh: primitives.IconRefreshOutline16 ?? primitives.IconRefreshOutline14 ?? null,
        left: primitives.IconChevronLeftOutline14 ?? null,
        right: primitives.IconChevronRightOutline14 ?? null,
        branch: primitives.IconBranchOutline16 ?? null,
        plus: primitives.IconPlusOutline16 ?? null,
        send: primitives.IconSendOutline16 ?? primitives.IconSendOutline14 ?? null,
      };
    })();

    const zh = {
      edit: '修改',
      editHint: '就地改写这条消息。确认后会在新分支里打开，不会自动发出。',
      resend: '重新发送',
      resendHint: '从这条消息之前分叉出新会话，并重新发送它；原会话保留不动。',
      branch: '分支',
      branchHint: '以这条消息（含）为切点分叉，并打开新会话。',
      fakeReply: '增加假回复',
      fakeReplyHint: '在这条用户消息下方插入一条 AI 回复。它会被写进会话日志，之后模型会当成自己说过的话。',
      continueRun: '继续生成',
      continueHint: '被截断或被你中止的回复，用一条可见的「继续」指令接着写。',
      sendOnly: '仅发送',
      sendOnlyHint: '把输入框内容写进历史，但不发给模型。',
      save: '确认',
      cancel: '取消',
      working: '处理中…',
      forking: '正在分叉…',
      version: '切换版本',
      versionHint: '在同一个分叉点的各个真实分支之间切换。',
      noAnchor: '这条消息之前没有已完成的回合，无法分叉，请新建会话后重试。',
      noTrigger: '这个回合不是由用户消息触发的，无法重发。',
      noSession: '会话上下文还没就绪，请稍后重试。',
      busy: '当前回合还在进行，等它结束后再操作。',
      emptyDraft: '输入框是空的。',
      sentOnly: '已写入历史（未发给模型）',
      fakeAdded: '已插入假回复',
      edited: '已在新分支打开，确认后请手动发送',
      resent: '已在新分支重新发送',
      branched: '已分叉并打开新会话',
      hostMissing: '宿主半侧未就绪：该功能需要重新安装插件。',
      failed: '操作失败',
    };

    const en = {
      edit: 'Edit',
      editHint: 'Rewrite this message in place. Confirming opens a new branch; nothing is sent automatically.',
      resend: 'Resend',
      resendHint: 'Forks a session from before this message and sends it again; the original is kept untouched.',
      branch: 'Branch',
      branchHint: 'Forks at this message, inclusive, and opens the new session.',
      fakeReply: 'Add a reply',
      fakeReplyHint: 'Inserts an assistant reply under this message. It is written to the log, so the model will treat it as its own words.',
      continueRun: 'Continue',
      continueHint: 'Keep writing a reply that was truncated or stopped, with a visible "continue" instruction.',
      sendOnly: 'Send only',
      sendOnlyHint: 'Write the composer text into the history without sending it to the model.',
      save: 'Confirm',
      cancel: 'Cancel',
      working: 'Working…',
      forking: 'Forking…',
      version: 'Switch version',
      versionHint: 'Move between the real branches of one fork point.',
      noAnchor: 'No completed turn before this message, so there is nothing to fork from. Start a new session instead.',
      noTrigger: 'This turn was not started by a user message, so it cannot be resent.',
      noSession: 'The session context is not ready yet. Try again in a moment.',
      busy: 'A turn is still running; wait for it to finish.',
      emptyDraft: 'The composer is empty.',
      sentOnly: 'Written to the history (not sent to the model)',
      fakeAdded: 'Reply inserted',
      edited: 'Opened in a new branch — send it when you are ready',
      resent: 'Resent in a new branch',
      branched: 'Branched and opened',
      hostMissing: 'The Host half is not ready; reinstall the plugin to enable this.',
      failed: 'Failed',
    };

    // ── shared observations ─────────────────────────────────────────────────
    //
    // One live probe component per session mirrors the chat snapshot into this
    // table, because the DOM decoration path is not React and cannot subscribe
    // to anything. The probe renders null forever; everything below is the data
    // it captured.
    //
    // sessionId -> {
    //   users:      [{ key, seq, text, imageIds, content }]        ascending seq
    //   assistants: Map<messageId, { seq, turn, step, data }>
    //   turnEnds:   [{ seq, kind }]                                 ascending seq
    //   reasons:    Map<turnEndSeq, reasonKind>
    //   inputActions, chatAvailable
    // }
    const observations = new Map();
    let currentSessionId = null;

    /**
     * @param content - a message's content blocks
     * @returns the concatenated text of its text blocks
     */
    function blockText(content) {
      const parts = [];
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
        }
      }
      return parts.join('\n');
    }

    /**
     * @param content - a message's content blocks
     * @returns attachment ids of its image blocks, for `inputActions.addImages`
     */
    function blockImageIds(content) {
      const ids = [];
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block === null || typeof block !== 'object' || block.type !== 'image') continue;
          const id = block.attachment?.attachmentId ?? block.attachment?.id;
          if (typeof id === 'string' && id.length > 0) ids.push(id);
        }
      }
      return ids;
    }

    /**
     * Read chat nodes out of whatever the slot gave us.
     *
     * `useChat` is the direct route, but it is only present when the chat view
     * contributed its hook to this slot's standard props; `useConversation` with
     * the `chat` view is the documented equivalent and is used as a fallback so
     * a composition change degrades to "no data" instead of an exception.
     *
     * @param props - slot props
     * @returns a snapshot store with `.values()`, or null
     */
    function chatStore(props) {
      try {
        if (typeof props.useChat === 'function') {
          const snapshot = props.useChat((state) => state);
          if (snapshot !== undefined && snapshot !== null && snapshot.nodes !== undefined) return snapshot.nodes;
        }
      } catch {
        /* fall through to the conversation view */
      }
      try {
        if (typeof props.useConversation === 'function') {
          const view = props.useConversation((state) => state.views.get('chat'));
          if (view !== undefined && view !== null && view.nodes !== undefined) return view.nodes;
        }
      } catch {
        /* no chat snapshot is available in this composition */
      }
      return null;
    }

    /**
     * Distil chat nodes into the shape the rest of this file reads.
     *
     * Node shape (`{key, kind, id, target, anchorSeq, location, visibility, data}`)
     * is DSH's; the durable sequence number lives on `data.seq`, and `anchorSeq`
     * is a sort position that may be fractional, so the two are kept apart
     * deliberately: only `data.seq` is ever handed to `sessions.fork`.
     *
     * @param store - a snapshot store with `.values()`
     * @returns the distilled observation
     */
    function distill(store) {
      const users = [];
      const assistants = new Map();
      const turnEnds = [];
      let nodes = [];
      try {
        nodes = typeof store.values === 'function' ? store.values() : [];
      } catch {
        nodes = [];
      }
      for (const node of nodes) {
        if (node === null || typeof node !== 'object') continue;
        const data = node.data ?? {};
        if (node.kind === 'user') {
          const seq = data.seq;
          if (!Number.isSafeInteger(seq)) continue;
          users.push({
            key: node.key,
            seq,
            text: blockText(data.content),
            imageIds: blockImageIds(data.content),
            content: data.content,
          });
          continue;
        }
        if (node.kind === 'assistant-step') {
          const final = data.finalNode;
          if (final !== undefined && final !== null && typeof final.messageId === 'string' && Number.isSafeInteger(final.seq)) {
            assistants.set(final.messageId, { seq: final.seq, turn: data.turn, step: data.step, data: final });
          }
          continue;
        }
        if (node.kind === 'turn-tail') {
          const closing = data.closing;
          const final = closing?.finalNode;
          if (final !== undefined && final !== null && typeof final.messageId === 'string' && Number.isSafeInteger(final.seq)) {
            assistants.set(final.messageId, { seq: final.seq, turn: data.turn, step: data.step, data: final, closing: true });
          }
          if (Number.isSafeInteger(data.seq)) turnEnds.push({ seq: data.seq, kind: node.kind });
          continue;
        }
        if (TURN_END_KINDS.has(node.kind) && Number.isSafeInteger(data.seq)) {
          turnEnds.push({ seq: data.seq, kind: node.kind });
        }
      }
      users.sort((left, right) => left.seq - right.seq);
      turnEnds.sort((left, right) => left.seq - right.seq);
      return { users, assistants, turnEnds };
    }

    /**
     * The last completed turn boundary strictly before a message.
     *
     * This is the only defensible fork anchor for "resend this message". DSH's
     * `sessions.fork({ atSeq })` cuts at the first `turn/end` at or after
     * `atSeq`, so passing the message's own sequence would include the very turn
     * being resent and duplicate it. Anchoring on the *previous* turn's end
     * yields a prefix that stops before the message.
     *
     * @param observation - distilled observation
     * @param seq - the message's durable sequence
     * @returns the anchor sequence, or null when no completed turn precedes it
     */
    function anchorBefore(observation, seq) {
      let best = null;
      for (const end of observation.turnEnds) {
        if (end.seq < seq && (best === null || end.seq > best)) best = end.seq;
      }
      return best;
    }

    /**
     * The first completed turn boundary at or after a message — the anchor for
     * "branch with this message included".
     *
     * @param observation - distilled observation
     * @param seq - the message's durable sequence
     * @returns the anchor sequence, or null when that turn never finished
     */
    function anchorFrom(observation, seq) {
      for (const end of observation.turnEnds) if (end.seq >= seq) return end.seq;
      return null;
    }

    // ── Host channel ────────────────────────────────────────────────────────

    /** The browser `connection` service, or null when the composition lacks one. */
    let connection = null;
    /** Whether the Host half answered `hello`; gates the two Host-backed buttons. */
    let hostReady = false;

    /**
     * Call one Host operation.
     *
     * @param endpoint - operation name
     * @param payload - JSON payload
     * @returns the operation's `value`, or null with a thrown Error on failure
     */
    async function callHost(endpoint, payload) {
      if (connection === null || typeof connection.rpc?.call !== 'function') throw new Error('host-missing');
      const carried = await connection.rpc.call(CHANNEL, endpoint, payload);
      if (carried === null || typeof carried !== 'object') throw new Error('host-missing');
      if (carried.ok !== true) throw new Error(carried.error?.code ?? 'failed');
      return carried.value;
    }

    // ── Version ledger ──────────────────────────────────────────────────────

    /** sessionId -> the family view the Host reported, refreshed after each fork. */
    const versions = new Map();

    /**
     * @param sessionId - session to ask about
     * @param force - re-read even when a cached answer exists
     * @returns the family view, or null when the Host is unavailable
     */
    async function versionsFor(sessionId, force = false) {
      if (!hostReady || sessionId === null) return null;
      if (!force && versions.has(sessionId)) return versions.get(sessionId);
      try {
        const value = await callHost('listVersions', { sessionId });
        versions.set(sessionId, value);
        return value;
      } catch {
        return null;
      }
    }

    /**
     * The anchor record for one fork point, if this session is currently a
     * version of it.
     *
     * @param sessionId - current session
     * @param anchorSeq - fork point
     * @returns `{ index, count, siblings }`, or null
     */
    function versionAt(family, anchorSeq) {
      if (family === null || !Array.isArray(family.anchors)) return null;
      const record = family.anchors.find((anchor) => anchor.anchorSeq === anchorSeq);
      if (record === undefined) return null;
      const siblings = Array.isArray(record.siblings) ? record.siblings : [];
      if (siblings.length < 2) return null;
      const index = siblings.indexOf(family.currentSessionId);
      return { index: index === -1 ? 0 : index, count: siblings.length, siblings };
    }

    // ── Effects ─────────────────────────────────────────────────────────────

    /** sessionId -> the `sessions` client service face, for imperative verbs. */
    let sessions = null;

    /**
     * Fork at an anchor, open the child, and hand back its id.
     *
     * Recording the fork is what turns a plain DSH branch into a version the
     * `x/n` control can offer, so it happens here rather than at the call sites.
     * The write is fire-and-forget: a ledger that missed one entry costs a
     * version-switcher entry, and must never delay the fork the user asked for.
     *
     * @param sessionId - source session
     * @param atSeq - fork anchor
     * @returns the child session id
     */
    async function forkAt(sessionId, atSeq) {
      const childId = await sessions.fork({ sessionId, atSeq, increaseTitle: true });
      sessions.open(childId);
      void recordForkInLedger(sessionId, childId, atSeq);
      return childId;
    }

    /**
     * Tell the Host half about a fork so the family index learns the new version.
     *
     * The family root comes from the Host's own answer about the source session —
     * `null` means this is the first fork around it, which makes the source the
     * root. That avoids re-deriving lineage in the browser and keeps one
     * authority for family identity.
     *
     * @param sessionId - the session that was forked from
     * @param childId - the new session
     * @param anchorSeq - the anchor the fork was cut at
     */
    async function recordForkInLedger(sessionId, childId, anchorSeq) {
      if (connection === null || typeof connection.rpc?.call !== 'function') return;
      try {
        const known = versions.get(sessionId) ?? (hostReady ? await versionsFor(sessionId) : null);
        const familyRoot = known?.familyRoot ?? sessionId;
        const value = await callHost('recordFork', {
          sessionId,
          childId,
          familyRoot,
          anchorSeq,
          parentSessionId: sessionId,
        });
        if (value !== null && value !== undefined && Array.isArray(value.siblings)) {
          const anchors = [{ anchorSeq: value.anchorSeq, siblings: value.siblings, current: value.version }];
          versions.set(childId, { familyRoot: value.familyRoot, anchors });
          // The source session's cached view predates the new sibling.
          versions.delete(sessionId);
          versions.delete(value.familyRoot);
        }
      } catch {
        /* the ledger is a cache; a failed write is reported nowhere on purpose */
      }
    }

    /**
     * Wait until a freshly opened child publishes its composer verbs.
     *
     * The child is live by the time `fork` resolves, but its React tree mounts a
     * frame or two later, and `inputActions` only exists once it does.
     *
     * @param childId - the child session id
     * @param timeoutMs - how long to wait before giving up
     * @returns the child's observation, or null
     */
    function awaitObservation(childId, timeoutMs = 8000) {
      const started = Date.now();
      return new Promise((resolve) => {
        const tick = () => {
          const found = observations.get(childId);
          if (found !== undefined && found.inputActions !== undefined && found.inputActions !== null) return resolve(found);
          if (Date.now() - started >= timeoutMs) return resolve(null);
          setTimeout(tick, 100);
        };
        tick();
      });
    }

    /**
     * Resend a user message: fork before it, reopen it in the new branch, send.
     *
     * @param user - the user message to resend
     * @param observation - its session's observation
     * @returns a status code for the caller to report
     */
    async function resend(user, observation) {
      if (user === null) return 'no-trigger';
      const anchor = anchorBefore(observation, user.seq);
      if (anchor === null) return 'no-anchor';
      const childId = await forkAt(observation.sessionId, anchor);
      const child = await awaitObservation(childId);
      if (child === null) return 'no-session';
      child.inputActions.setDraft(user.text);
      if (user.imageIds.length > 0) {
        try {
          child.inputActions.addImages(user.imageIds);
        } catch {
          /* a stale attachment must not block resending the text */
        }
      }
      child.inputActions.submit();
      return 'resent';
    }

    /**
     * Edit a user message: fork before it, open the new branch, and leave the
     * rewritten text in the composer without sending it.
     *
     * @param user - the message being edited
     * @param text - the rewritten text
     * @param observation - its session's observation
     * @returns a status code
     */
    async function editInNewBranch(user, text, observation) {
      const anchor = anchorBefore(observation, user.seq);
      if (anchor === null) return 'no-anchor';
      const childId = await forkAt(observation.sessionId, anchor);
      const child = await awaitObservation(childId);
      if (child === null) return 'no-session';
      child.inputActions.setDraft(text);
      return 'edited';
    }

    /**
     * Branch from a message, inclusive.
     *
     * @param seq - the message's durable sequence
     * @param observation - its session's observation
     * @returns a status code
     */
    async function branchFrom(seq, observation) {
      const anchor = anchorFrom(observation, seq);
      if (anchor === null) return 'no-anchor';
      await forkAt(observation.sessionId, anchor);
      return 'branched';
    }

    /**
     * Switch to another version of the same fork point.
     *
     * @param sessionId - the sibling to open
     */
    function openVersion(sessionId) {
      sessions.open(sessionId);
    }

    // ── Reporting ───────────────────────────────────────────────────────────

    /** Toast element id, so a second message replaces the first instead of stacking. */
    const TOAST_ID = 'dsh-chat-enhance-toast';
    /** Timer for hiding the toast. */
    let toastTimer = null;

    /**
     * Show a short transient message.
     *
     * Failures are reported here rather than thrown: the transcript belongs to
     * DSH, and this plugin must never take it down to complain about itself.
     *
     * @param text - message to show
     * @param isError - whether to style it as a failure
     */
    function toast(text, isError = false) {
      try {
        let element = document.getElementById(TOAST_ID);
        if (element === null) {
          element = document.createElement('div');
          element.id = TOAST_ID;
          element.setAttribute('role', 'status');
          document.body.appendChild(element);
        }
        element.textContent = text;
        element.style.cssText = [
          'position:fixed',
          'left:50%',
          'bottom:72px',
          'transform:translateX(-50%)',
          'z-index:2147483300',
          'max-width:min(520px,calc(100vw - 40px))',
          'padding:9px 16px',
          'border-radius:10px',
          'font-size:13px',
          'pointer-events:none',
          'box-shadow:0 8px 30px rgba(0,0,0,.45)',
          'background:var(--dsw-alias-bg-layer-2,#1a2337)',
          `color:${isError ? 'var(--dsw-alias-state-error-primary,#ff8a8a)' : 'var(--dsw-alias-label-primary,#e6ecff)'}`,
          'border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.12))',
          'opacity:1',
          'transition:opacity .25s ease',
        ].join(';');
        if (toastTimer !== null) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
          element.style.opacity = '0';
          toastTimer = null;
        }, 3200);
      } catch {
        /* a toast is never worth an exception */
      }
    }

    // ── Slot: the assistant action strip ────────────────────────────────────

    /** Inline style helpers, all theme variables so light/dark both work. */
    const css = {
      bar: { display: 'flex', alignItems: 'center', gap: '2px' },
      button: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        height: '28px',
        padding: '0 8px',
        border: 'none',
        borderRadius: '14px',
        background: 'transparent',
        color: 'var(--dsw-alias-label-tertiary)',
        cursor: 'pointer',
        fontSize: 'var(--dsh-content-font-size-secondary,13px)',
      },
      count: { fontSize: '12px', minWidth: '30px', textAlign: 'center', color: 'var(--dsw-alias-label-secondary)' },
      editor: {
        width: '100%',
        boxSizing: 'border-box',
        minHeight: '84px',
        padding: '8px 10px',
        borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        resize: 'vertical',
      },
      editorRow: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '6px' },
      primary: {
        height: '28px',
        padding: '0 12px',
        border: 'none',
        borderRadius: '8px',
        background: 'var(--dsw-alias-button-info-fill,#2e5cdf)',
        color: '#fff',
        cursor: 'pointer',
        fontSize: '13px',
      },
      ghost: {
        height: '28px',
        padding: '0 12px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
        fontSize: '13px',
      },
    };

    /**
     * One icon button with a tooltip title.
     * @param props - icon, label, title, handler, disabled
     * @returns the button element
     */
    function IconButton({ icon, title, label, onClick, disabled }) {
      return h(
        'button',
        {
          type: 'button',
          title,
          'aria-label': title,
          disabled: disabled === true,
          style: { ...css.button, opacity: disabled === true ? 0.4 : 1 },
          onClick,
        },
        icon === null ? null : h(icon, { size: 16 }),
        label === undefined ? null : h('span', null, label),
      );
    }

    /**
     * The version switch, shown only when a fork point really has siblings.
     * @param props - family view, anchor, current session, handler
     * @returns the control, or null
     */
    function VersionSwitch({ family, anchorSeq, sessionId, onOpen, t }) {
      const record = versionAt({ ...family, currentSessionId: sessionId }, anchorSeq);
      if (record === null) return null;
      return h(
        'span',
        { style: css.bar },
        h(IconButton, {
          icon: icons.left,
          title: t('versionHint'),
          disabled: record.index <= 0,
          onClick: () => onOpen(record.siblings[record.index - 1]),
        }),
        h('span', { style: css.count }, `${record.index + 1}/${record.count}`),
        h(IconButton, {
          icon: icons.right,
          title: t('versionHint'),
          disabled: record.index >= record.count - 1,
          onClick: () => onOpen(record.siblings[record.index + 1]),
        }),
      );
    }

    /**
     * The assistant strip entry: resend the turn, continue a truncated answer,
     * and move between versions.
     *
     * The only fact the slot hands over is `messageId`; the sequence, the turn,
     * and the trigger message are recovered from the chat snapshot.
     *
     * @param props - owner props plus the slot's standard props and `t`
     * @returns the action row
     */
    function AssistantEnhanceActions(props) {
      const { messageId, sessionId, t } = props;
      const [busy, setBusy] = React.useState(false);
      const [family, setFamily] = React.useState(null);
      const store = chatStore(props);
      let observation = null;
      try {
        if (store !== null) observation = observations.get(sessionId) ?? null;
      } catch {
        observation = null;
      }
      const assistant = observation?.assistants?.get(messageId) ?? null;

      // The trigger message is the last user message before this answer. Without
      // one the turn was started by the harness (a goal round, a tool
      // continuation), and "resend" has no message to resend.
      let trigger = null;
      if (observation !== null && assistant !== null) {
        for (const user of observation.users) if (user.seq < assistant.seq) trigger = user;
      }

      const continuable = (() => {
        if (observation === null || assistant === null || assistant.closing !== true) return false;
        const tail = observation.turnEnds.filter((end) => end.seq >= assistant.seq).at(0);
        if (tail === undefined) return false;
        const reason = observation.reasons?.get(tail.seq);
        if (typeof reason === 'string') return reason === 'max-tokens' || reason === 'aborted';
        // Without the raw reason the node kind is the only signal, and only
        // max-tokens is distinguishable there; a completed turn must not offer
        // "continue", so an unknown reason stays off.
        return tail.kind === 'turn-max-tokens';
      })();

      React.useEffect(() => {
        let alive = true;
        if (!hostReady || assistant === null) return undefined;
        const anchor = anchorBefore(observation, trigger?.seq ?? assistant.seq);
        if (anchor === null) return undefined;
        void versionsFor(sessionId).then((value) => {
          if (alive && value !== null) setFamily(value);
        });
        return () => {
          alive = false;
        };
      }, [sessionId, messageId, hostReady, assistant === null]);

      const run = (operation, successKey) => {
        setBusy(true);
        Promise.resolve()
          .then(operation)
          .then((status) => {
            if (status === 'no-anchor') toast(t('noAnchor'), true);
            else if (status === 'no-trigger') toast(t('noTrigger'), true);
            else if (status === 'no-session') toast(t('noSession'), true);
            else if (status === 'host-missing') toast(t('hostMissing'), true);
            else if (status !== null) toast(t(successKey));
          })
          .catch((error) => toast(`${t('failed')}: ${String(error?.message ?? error)}`, true))
          .finally(() => setBusy(false));
      };

      const anchor = observation === null ? null : anchorBefore(observation, trigger?.seq ?? assistant?.seq ?? 0);
      const onResend = () => run(() => resend(trigger, observation), 'resent');
      const onContinue = () =>
        run(async () => {
          const live = observations.get(sessionId);
          if (live?.inputActions === undefined || live.inputActions === null) return 'no-session';
          live.inputActions.setDraft(t('continueRun'));
          live.inputActions.submit();
          return 'resent';
        }, 'resent');

      return h(
        'span',
        { style: css.bar },
        h(IconButton, {
          icon: icons.refresh,
          title: t('resendHint'),
          label: t('resend'),
          disabled: busy || trigger === null,
          onClick: onResend,
        }),
        continuable
          ? h(IconButton, { icon: icons.plus, title: t('continueHint'), label: t('continueRun'), disabled: busy, onClick: onContinue })
          : null,
        anchor === null || family === null
          ? null
          : h(VersionSwitch, {
              family,
              anchorSeq: anchor,
              sessionId,
              t,
              onOpen: (id) => {
                openVersion(id);
                void versionsFor(id, true);
              },
            }),
      );
    }

    // ── Slot: the composer's right-hand controls ────────────────────────────

    /**
     * "Send only": write the composer text into the history without sending it.
     *
     * Reading the draft from `input.draft` rather than from the editor keeps this
     * side-effect free, and clearing the composer only after the Host confirms
     * means a failed append never loses what the user typed.
     *
     * @param props - InputZone owner props plus the slot's standard props and `t`
     * @returns the button, or null when the Host half is missing
     */
    function SendOnlyControl(props) {
      const { sessionId, input, inputActions, t } = props;
      const [busy, setBusy] = React.useState(false);
      if (!hostReady) return null;

      const onSendOnly = () => {
        const draft = typeof input?.draft === 'string' ? input.draft : '';
        if (draft.trim().length === 0) {
          toast(t('emptyDraft'), true);
          return;
        }
        setBusy(true);
        callHost('appendUserMessage', { sessionId, content: [{ type: 'text', text: draft }] })
          .then(() => {
            try {
              inputActions?.setDraft?.('');
            } catch {
              /* the text is already in the history; a stubborn editor is cosmetic */
            }
            toast(t('sentOnly'));
          })
          .catch((error) => toast(`${t('failed')}: ${String(error?.message ?? error)}`, true))
          .finally(() => setBusy(false));
      };

      return h(IconButton, { icon: icons.send, title: t('sendOnlyHint'), disabled: busy, onClick: onSendOnly });
    }

    // ── Slot: the invisible probe ───────────────────────────────────────────

    /**
     * A zero-height occupant that mirrors the chat snapshot and the composer
     * verbs into `observations`.
     *
     * It renders null forever; being mounted in a session-scoped slot is what
     * gives it the session id, the chat hook, and `inputActions` without a
     * private API.
     *
     * @param props - slot standard props
     * @returns null
     */
    function SessionProbe(props) {
      const { sessionId, inputActions } = props;
      let store = null;
      try {
        store = chatStore(props);
      } catch {
        store = null;
      }
      React.useEffect(() => {
        currentSessionId = sessionId;
        const entry = observations.get(sessionId) ?? { sessionId, users: [], assistants: new Map(), turnEnds: [], reasons: new Map() };
        entry.sessionId = sessionId;
        entry.inputActions = inputActions ?? entry.inputActions;
        observations.set(sessionId, entry);
      }, [sessionId, inputActions]);

      if (store !== null) {
        const distilled = distill(store);
        const entry = observations.get(sessionId);
        if (entry !== undefined) {
          entry.users = distilled.users;
          entry.assistants = distilled.assistants;
          entry.turnEnds = distilled.turnEnds;
          entry.chatAvailable = true;
        }
      }
      return null;
    }

    /**
     * Capture raw `turn/end` reasons from the session's event window.
     *
     * The chat snapshot knows that a turn ended but not why, and "continue" must
     * appear only for a truncated or stopped answer. The event window is the only
     * source that carries the reason, so this probe subscribes to it and records
     * the mapping the UI needs.
     *
     * @param props - slot standard props
     * @returns null
     */
    function ReasonProbe(props) {
      const { sessionId } = props;
      React.useEffect(() => {
        if (sessions === null || sessionId === undefined) return undefined;
        let source = null;
        try {
          source = sessions.binding(sessionId)?.eventSource ?? null;
        } catch {
          source = null;
        }
        if (source === null || typeof source.subscribe !== 'function') return undefined;
        const read = () => {
          const entry = observations.get(sessionId) ?? { sessionId, users: [], assistants: new Map(), turnEnds: [], reasons: new Map() };
          const reasons = new Map();
          try {
            for (const item of source.get()?.entries ?? []) {
              const event = item?.event;
              if (event?.type !== 'turn/end') continue;
              const kind = event.data?.reason?.kind;
              if (typeof kind === 'string' && Number.isSafeInteger(event.seq)) reasons.set(event.seq, kind);
            }
          } catch {
            /* a window that is still loading simply leaves the map short */
          }
          entry.reasons = reasons;
          observations.set(sessionId, entry);
        };
        read();
        return source.subscribe(read);
      }, [sessionId]);
      return null;
    }

    // ── User-row decoration ─────────────────────────────────────────────────

    /** Attribute this file stamps on a decorated row, so re-scans are cheap. */
    const DECORATED = 'data-dshCeDecorated';
    /** Session the currently injected bars belong to; a change retires them all. */
    let decoratedFor = null;

    /**
     * Build the injected action bar for one user row.
     *
     * Plain DOM rather than React: the row belongs to DSH's tree, and mounting a
     * second React root inside it would make this plugin's unmount a hazard. The
     * buttons do nothing but call the helpers above.
     *
     * @param user - the distilled user message
     * @param observation - its session's observation
     * @param t - dictionary lookup
     * @returns the bar element
     */
    function buildUserBar(user, observation, t) {
      const bar = document.createElement('div');
      bar.setAttribute('data-dsh-ce-bar', '1');
      bar.style.cssText =
        'display:flex;align-items:center;gap:2px;justify-content:flex-end;flex-wrap:wrap;padding:2px 4px;' +
        'font-size:var(--dsh-content-font-size-secondary,13px);opacity:0;transition:opacity .12s ease;';

      const mk = (label, title, handler, disabled) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.title = title;
        button.textContent = label;
        button.disabled = disabled === true;
        button.style.cssText =
          'height:24px;padding:0 8px;border:none;border-radius:12px;background:transparent;cursor:pointer;' +
          'color:var(--dsw-alias-label-tertiary);font:inherit;opacity:' +
          (disabled === true ? '0.4' : '1');
        button.addEventListener('mouseenter', () => {
          button.style.background = 'var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08))';
          button.style.color = 'var(--dsw-alias-label-primary)';
        });
        button.addEventListener('mouseleave', () => {
          button.style.background = 'transparent';
          button.style.color = 'var(--dsw-alias-label-tertiary)';
        });
        button.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          void handler();
        });
        bar.appendChild(button);
        return button;
      };

      /**
       * Swap the bar for an inline editor, and put it back on cancel.
       * @param initial - text to edit
       * @param commit - receives the confirmed text and returns a status code
       * @param successKey - dictionary key reported on success
       */
      const edit = (initial, commit, successKey) => {
        const holder = document.createElement('div');
        holder.style.cssText = 'display:flex;flex-direction:column;gap:4px;width:100%;';
        const area = document.createElement('textarea');
        area.value = initial;
        area.rows = 3;
        area.style.cssText =
          'width:100%;box-sizing:border-box;padding:8px 10px;border-radius:10px;resize:vertical;font:inherit;' +
          'background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);' +
          'border:1px solid var(--dsw-alias-border-l2);';
        const foot = document.createElement('div');
        foot.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.textContent = t('cancel');
        cancel.style.cssText = 'height:26px;padding:0 12px;border-radius:8px;font:inherit;cursor:pointer;background:transparent;' +
          'border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);';
        const save = document.createElement('button');
        save.type = 'button';
        save.textContent = t('save');
        save.style.cssText = 'height:26px;padding:0 12px;border-radius:8px;font:inherit;cursor:pointer;border:none;' +
          'background:var(--dsw-alias-button-info-fill,#2e5cdf);color:#fff;';
        foot.append(cancel, save);
        holder.append(area, foot);
        bar.replaceChildren(holder);
        area.focus();
        cancel.addEventListener('click', () => restore());
        save.addEventListener('click', () => {
          const text = area.value;
          if (text.trim().length === 0) {
            toast(t('emptyDraft'), true);
            return;
          }
          save.disabled = true;
          save.textContent = t('working');
          Promise.resolve()
            .then(() => commit(text))
            .then((status) => {
              if (status === 'blocked') return;
              toast(t(successKey));
              restore();
            })
            .catch((error) => {
              toast(`${t('failed')}: ${String(error?.message ?? error)}`, true);
              save.disabled = false;
              save.textContent = t('save');
            });
        });
        area.addEventListener('keydown', (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            restore();
          }
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            save.click();
          }
        });
      };

      const buttons = [];
      const restore = () => {
        bar.replaceChildren(...buttons);
      };

      buttons.push(mk(t('edit'), t('editHint'), () => edit(user.text, (text) => editInNewBranch(user, text, observation), 'edited')));
      buttons.push(
        mk(t('resend'), t('resendHint'), async () => {
          try {
            const status = await resend(user, observation);
            if (status === 'no-anchor') toast(t('noAnchor'), true);
            else if (status === 'no-session') toast(t('noSession'), true);
            else toast(t('resent'));
          } catch (error) {
            toast(`${t('failed')}: ${String(error?.message ?? error)}`, true);
          }
        }),
      );
      buttons.push(
        mk(t('branch'), t('branchHint'), async () => {
          try {
            const status = await branchFrom(user.seq, observation);
            if (status === 'no-anchor') toast(t('noAnchor'), true);
            else toast(t('branched'));
          } catch (error) {
            toast(`${t('failed')}: ${String(error?.message ?? error)}`, true);
          }
        }),
      );
      if (hostReady) {
        buttons.push(
          mk(t('fakeReply'), t('fakeReplyHint'), () =>
            edit('', async (text) => {
              await callHost('appendAssistantMessage', { sessionId: observation.sessionId, text });
              return 'ok';
            }, 'fakeAdded'),
          ),
        );
      }
      restore();
      return bar;
    }

    /**
     * Give one user row its action bar, when its message can be identified.
     *
     * The row carries `data-chat-anchor-key`, which is the chat node's key; the
     * observation maps that key to the durable sequence. A row whose key is not
     * in the snapshot yet is left alone and retried on the next mutation rather
     * than guessed at, because acting on the wrong message would rewrite the
     * wrong history.
     *
     * @param element - the row element
     * @param t - dictionary lookup
     */
    function decorateRow(element, t) {
      if (element.getAttribute(DECORATED) === '1') return;
      const key = element.getAttribute('data-chat-anchor-key');
      if (key === null) return;
      const observation = currentSessionId === null ? null : observations.get(currentSessionId);
      if (observation === undefined || observation === null) return;
      const user = observation.users?.find((candidate) => candidate.key === key);
      if (user === undefined) return;
      element.setAttribute(DECORATED, '1');
      element.style.position = 'relative';
      const bar = buildUserBar(user, observation, t);
      element.appendChild(bar);
      const show = () => {
        bar.style.opacity = '1';
      };
      const hide = () => {
        bar.style.opacity = '0';
      };
      element.addEventListener('mouseenter', show);
      element.addEventListener('mouseleave', hide);
      element.addEventListener('focusin', show);
      element.addEventListener('focusout', hide);
    }

    /**
     * Scan the document for undecorated user rows.
     *
     * Everything here is best-effort by design: this plugin decorates DSH's DOM,
     * so any structural surprise must result in "no buttons", never in a broken
     * transcript.
     *
     * @param t - dictionary lookup
     */
    function scanRows(t) {
      try {
        if (decoratedFor !== currentSessionId) {
          decoratedFor = currentSessionId;
          for (const stale of document.querySelectorAll('[data-dsh-ce-bar]')) stale.remove();
          for (const row of document.querySelectorAll(`[${DECORATED}]`)) row.removeAttribute(DECORATED);
        }
        for (const element of document.querySelectorAll('[data-chat-flow-kind="user"][data-chat-anchor-key]')) {
          decorateRow(element, t);
        }
      } catch {
        /* decoration is best-effort */
      }
    }

    // ── Wiring ──────────────────────────────────────────────────────────────

    /**
     * Mount the plugin.
     *
     * @param ctx - browser plugin context
     */
    function apply(ctx) {
      const locale = typeof ctx.get === 'function' ? ctx.get('locale') : undefined;
      let t = (key) => (Object.prototype.hasOwnProperty.call(zh, key) ? zh[key] : key);
      if (locale !== undefined && locale !== null && typeof locale.register === 'function') {
        ctx.effect(() => locale.register(NS, { zh, en }), `${PACKAGE_NAME}: dictionaries`);
        if (typeof locale.bind === 'function') {
          const bound = locale.bind(NS);
          t = (key) => bound(key);
        }
      }

      sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined;
      connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined;

      // Probe the Host half once. Until it answers, the two Host-backed buttons
      // are simply absent, which keeps a half-installed plugin usable.
      if (connection !== null && connection !== undefined && typeof connection.rpc?.call === 'function') {
        void callHost('hello', {})
          .then(() => {
            hostReady = true;
          })
          .catch(() => {
            hostReady = false;
          });
      }

      ctx.effect(
        () => {
          const probe = ctx.slots.inject('conversation.input.dock', () =>
            ctx.slots.register({ name: 'conversation.input.dock', id: `${PACKAGE_NAME}-probe`, order: 900 }, SessionProbe),
          );
          const reasons = ctx.slots.inject('conversation.input.dock', () =>
            ctx.slots.register({ name: 'conversation.input.dock', id: `${PACKAGE_NAME}-reasons`, order: 901 }, ReasonProbe),
          );
          return () => {
            probe?.();
            reasons?.();
          };
        },
        `${PACKAGE_NAME}: session probe`,
      );

      ctx.effect(
        () =>
          ctx.slots.inject('conversation.chat.assistant-actions', () =>
            ctx.slots.register(
              // A fresh id, and an order after the shipped feedback entry: adding a
              // control must never shadow somebody else's.
              { name: 'conversation.chat.assistant-actions', id: ACTIONS_ID, order: 20, locale: NS },
              AssistantEnhanceActions,
            ),
          ),
        `${PACKAGE_NAME}: assistant actions`,
      );

      ctx.effect(
        () =>
          ctx.slots.inject('conversation.input.right', () =>
            ctx.slots.register({ name: 'conversation.input.right', id: ACTIONS_ID, order: 50, locale: NS }, SendOnlyControl),
          ),
        `${PACKAGE_NAME}: send-only control`,
      );

      ctx.effect(() => {
        let observer = null;
        try {
          const scan = () => scanRows(t);
          scan();
          observer = new MutationObserver(scan);
          observer.observe(document.body, { childList: true, subtree: true });
          // Structural mutations cover new rows; this slower pass covers a row
          // reused in place when the user switches sessions.
          const timer = setInterval(scan, 1500);
          return () => {
            observer?.disconnect();
            clearInterval(timer);
            for (const stale of document.querySelectorAll('[data-dsh-ce-bar]')) stale.remove();
            for (const row of document.querySelectorAll(`[${DECORATED}]`)) row.removeAttribute(DECORATED);
          };
        } catch {
          return () => {};
        }
      }, `${PACKAGE_NAME}: user row decoration`);

      // Opening a session changes which bars belong on screen; the observer above
      // picks that up, but the version cache has to be told too.
      try {
        ctx.on?.('session/changed', () => {
          decoratedFor = null;
        });
      } catch {
        /* the event may not exist in every composition */
      }
    }

    return {
      inject: ['slots', 'sessions', 'connection', 'locale'],
      apply,
    };
  },
});
