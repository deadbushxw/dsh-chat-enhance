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
    /**
     * Whether hiding a family's forks should also hide the family root.
     *
     * Off, because the root is the user's own session rather than an artifact of
     * this plugin, and because leaving it visible is what guarantees every hidden
     * child stays reachable from the version switcher. Turning it on gives exactly
     * one sidebar row per family at the cost of that guarantee — a family whose
     * every sibling is archived would have no visible entry at all.
     */
    const HIDE_ROOT = false;
    /** Node kinds that mark the end of a turn, by how the turn ended. */
    const TURN_END_KINDS = new Set(['turn-tail', 'turn-error', 'turn-max-tokens']);

    /**
     * The icon set.
     *
     * Two sources, deliberately:
     *
     *  * `edit`, `regenerate` and the two chevrons are the glyphs DeepSeek's own
     *    chat page uses. They are embedded here verbatim so the action bar reads
     *    as part of the product rather than as a bolt-on. Provenance and the
     *    licensing caveat are recorded in README.md > "Icon provenance".
     *  * `branch` reuses DSH's own `IconBranchOutline16` — the very glyph the
     *    transcript's built-in branch button draws, so it is consistent by
     *    construction and should never be hand-copied.
     *  * `plus` and `sendOnly` are drawn here, because the official set has no
     *    equivalent. They are round-capped strokes of the same 1.5 weight the
     *    official filled outlines are drawn at, so the two idioms look alike at
     *    the 16px this plugin renders them.
     *
     * Every glyph renders at 16px and inherits `currentColor`, so the action bar
     * follows the theme with no colour of its own.
     */
    const svgIcon = (viewBox, size, children) =>
      function Glyph(props) {
        return h(
          'svg',
          {
            width: props?.size ?? size,
            height: props?.size ?? size,
            viewBox,
            fill: 'none',
            xmlns: 'http://www.w3.org/2000/svg',
            'aria-hidden': 'true',
            focusable: 'false',
          },
          ...children,
        );
      };

    /** A filled official glyph: one `fill="currentColor"` path. */
    const filled = (path) => svgIcon('0 0 16 16', 16, [h('path', { d: path, fill: 'currentColor' })]);

    /** A hand-drawn glyph: round-capped strokes at the official set's weight. */
    const stroked = (paths, { size = 16, viewBox = '0 0 16 16', width = 1.5 } = {}) =>
      svgIcon(viewBox, size, paths.map((d) => h('path', { d, fill: 'none', stroke: 'currentColor', strokeWidth: width, strokeLinecap: 'round', strokeLinejoin: 'round' })));

    /** Circular arrow — "ask the model again". From DeepSeek's chat page. */
    const IconRegenerate = filled(
      'M7.92136 0.349152C10.3744 0.349234 12.5564 1.5052 13.9557 3.29894L15.1281 2.12759C15.3303 1.92546 15.6767 2.06943 15.6767 2.35538V5.53923C15.6766 5.71626 15.5329 5.85976 15.3559 5.86002H12.171C11.8854 5.8597 11.7426 5.51465 11.9443 5.31249L12.9641 4.29056C11.8237 2.74305 9.98908 1.74106 7.92136 1.74097C4.46436 1.74097 1.66233 4.543 1.66233 8C1.66233 11.457 4.46436 14.259 7.92136 14.259C11.3782 14.2589 14.1804 11.4569 14.1804 8H15.5722C15.5722 12.2251 12.1465 15.6507 7.92136 15.6508C3.69614 15.6508 0.270508 12.2252 0.270508 8C0.270508 3.77478 3.69614 0.349152 7.92136 0.349152Z',
    );

    /** Pencil over a rule. From DeepSeek's chat page. */
    const IconEdit = filled(
      'M9.94076 1.34942C10.7047 0.90231 11.6503 0.902415 12.4143 1.34942C12.7061 1.52015 12.9688 1.79118 13.3104 2.13284C13.6521 2.47448 13.9231 2.73721 14.0939 3.02894C14.5408 3.79294 14.5409 4.73856 14.0939 5.50251C13.9231 5.79415 13.652 6.05704 13.3104 6.39861L6.65932 13.0497C6.28068 13.4284 6.00695 13.7108 5.66543 13.9097C5.32391 14.1085 4.94315 14.2074 4.42705 14.3498L3.24394 14.6761C2.77527 14.8054 2.34538 14.9262 2.00131 14.9684C1.65196 15.0112 1.17964 15.0013 0.810764 14.6325C0.441921 14.2637 0.432107 13.7913 0.47486 13.442C0.517035 13.0979 0.6379 12.668 0.767181 12.1993L1.09352 11.0162C1.23588 10.5001 1.33481 10.1193 1.5336 9.77784C1.7325 9.43632 2.0149 9.1626 2.39355 8.78395L9.04466 2.13284C9.38625 1.79126 9.64911 1.52016 9.94076 1.34942ZM15.5427 14.8398H7.55223L8.96707 13.425H15.5427V14.8398ZM3.39382 9.78422C2.965 10.213 2.84244 10.3436 2.75709 10.49C2.67183 10.6366 2.61862 10.8079 2.45733 11.3925L2.13099 12.5756C2.00183 13.0439 1.92194 13.3419 1.88863 13.5536C2.10041 13.5204 2.39872 13.4416 2.86764 13.3123L4.05075 12.9859C4.63544 12.8246 4.80669 12.7715 4.95323 12.6862C5.09968 12.6008 5.23022 12.4783 5.65905 12.0494L10.721 6.98644L8.45577 4.72121L3.39382 9.78422ZM11.7 2.57079C11.3774 2.38198 10.9777 2.38198 10.6551 2.57079C10.5602 2.62647 10.4487 2.72931 10.0449 3.13311L9.45604 3.72094L11.7213 5.98617L12.3102 5.39833C12.7139 4.99457 12.8168 4.88307 12.8725 4.78818C13.0613 4.46561 13.0612 4.06585 12.8725 3.74326C12.8169 3.64827 12.7146 3.53752 12.3102 3.13311C11.9057 2.72863 11.795 2.6264 11.7 2.57079Z',
    );

    /** Chevron left, 14px box. From DeepSeek's chat page. */
    const IconChevronLeft = svgIcon('0 0 14 14', 14, [
      h('path', {
        d: 'M8.5 2.15137L8.07617 2.57617L5.34863 5.30273C5.09294 5.55843 4.86618 5.78438 4.70215 5.98828C4.53117 6.20088 4.38244 6.44405 4.33398 6.75C4.30778 6.91565 4.30778 7.08435 4.33398 7.25C4.38244 7.55595 4.53117 7.79912 4.70215 8.01172C4.86618 8.21561 5.09294 8.44157 5.34863 8.69727L8.07617 11.4238L8.5 11.8486L9.34863 11L8.92383 10.5762L6.19727 7.84863C5.92268 7.57405 5.75151 7.40124 5.6377 7.25977C5.53096 7.12709 5.52187 7.07728 5.51953 7.0625C5.51297 7.02105 5.51297 6.97895 5.51953 6.9375C5.52187 6.92272 5.53096 6.87291 5.6377 6.74023C5.75152 6.59876 5.92268 6.42595 6.19727 6.15137L8.92383 3.42383L9.34863 3L8.5 2.15137Z',
        fill: 'currentColor',
      }),
    ]);

    /** Chevron right, 14px box. From DeepSeek's chat page. */
    const IconChevronRight = svgIcon('0 0 14 14', 14, [
      h('path', {
        d: 'M5.5 2.15137L5.92383 2.57617L8.65137 5.30273C8.90706 5.55843 9.13382 5.78438 9.29785 5.98828C9.46883 6.20088 9.61756 6.44405 9.66602 6.75C9.69222 6.91565 9.69222 7.08435 9.66602 7.25C9.61756 7.55595 9.46883 7.79912 9.29785 8.01172C9.13382 8.21561 8.90706 8.44157 8.65137 8.69727L5.92383 11.4238L5.5 11.8486L4.65137 11L5.07617 10.5762L7.80273 7.84863C8.07732 7.57405 8.24849 7.40124 8.3623 7.25977C8.46904 7.12709 8.47813 7.07728 8.48047 7.0625C8.48703 7.02105 8.48703 6.97895 8.48047 6.9375C8.47813 6.92272 8.46904 6.87291 8.3623 6.74023C8.24848 6.59876 8.07732 6.42595 7.80273 6.15137L5.07617 3.42383L4.65137 3L5.5 2.15137Z',
        fill: 'currentColor',
      }),
    ]);

    /** A plus. Hand-drawn to the official set's weight; the official set has none. */
    const IconPlus = stroked(['M8 2.75V13.25', 'M2.75 8H13.25']);

    /**
     * "Send only": an upward arrow entering a rule above it.
     *
     * The picture is the meaning — the text goes up into the history, and the
     * rule at the top is the boundary it is deliberately not crossing, because
     * nothing is sent to the model. Hand-drawn for the same reason as the plus.
     */
    const IconSendOnly = stroked(['M3.4 2.9H12.6', 'M8 6.5V13.1', 'M4.7 9.8 8 6.5l3.3 3.3']);

    /** A chevron pointing down: "keep writing below". Hand-drawn, as the plus is. */
    const IconContinueDown = stroked(['M4.4 6.2 8 9.8l3.6-3.6']);

    /**
     * DSH's own branch glyph, borrowed rather than redrawn: the transcript's
     * built-in branch button uses this exact component, so a hand-copy could only
     * drift from it.
     *
     * Candidate names are tried in turn because the export set is not frozen and
     * the name is not discoverable at runtime; `null` means the glyph is simply
     * absent, which is what the first release shipped and what made the branch
     * button look empty.
     */
    const IconBranch = (() => {
      let primitives = null;
      try {
        primitives = require('@deepseek-ai/dsh-client-ui-primitives') ?? null;
      } catch {
        return null;
      }
      for (const candidate of ['IconBranchOutline16', 'IconBranchOutline20', 'IconBranchOutline14', 'IconBranch16', 'IconBranch']) {
        const found = primitives?.[candidate];
        if (typeof found === 'function' || (typeof found === 'object' && found !== null)) return found;
      }
      return null;
    })();

    /**
     * A branch glyph for when DSH's own cannot be resolved.
     *
     * Borrowing the real component is preferred because it cannot drift from the
     * transcript's built-in branch button. But a button with no glyph at all is
     * worse than a hand-drawn one, so this stands in: one stroke splitting into
     * two, drawn at the same weight as the rest of the set.
     */
    const IconBranchFallback = stroked(['M8 2.9v3.3', 'M8 6.2c0 2.3-3.3 1.6-3.3 4.7v2.2', 'M8 6.2c0 2.3 3.3 1.6 3.3 4.7v2.2']);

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
      editedAssistant: '已在新分支改写这条回复',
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
      editedAssistant: 'Rewrote this answer in a new branch',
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
      /**
       * Turns the provider ended at its output cap, and turns whose closing
       * answer was interrupted. Both are needed because DSH records "the turn
       * ended this way" as a *separate notice node* rather than as a field on the
       * turn tail: a max-tokens turn therefore has a `turn-tail` whose data says
       * nothing about truncation, plus a `turn-max-tokens` node at a different
       * anchor. Keyed by turn number, which is the one identifier both carry.
       */
      const truncatedTurns = new Set();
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
            assistants.set(final.messageId, {
              seq: final.seq,
              turn: data.turn,
              step: data.step,
              data: final,
              interrupted: final.interrupted === true || data.status === 'interrupted',
            });
          }
          continue;
        }
        if (node.kind === 'turn-tail') {
          const closing = data.closing;
          const final = closing?.finalNode;
          if (final !== undefined && final !== null && typeof final.messageId === 'string' && Number.isSafeInteger(final.seq)) {
            assistants.set(final.messageId, {
              seq: final.seq,
              turn: data.turn,
              step: data.step,
              data: final,
              closing: true,
              interrupted: final.interrupted === true || closing?.status === 'interrupted',
            });
          }
          if (Number.isSafeInteger(data.seq)) turnEnds.push({ seq: data.seq, kind: node.kind });
          continue;
        }
        if (node.kind === 'turn-max-tokens') {
          if (Number.isSafeInteger(data.turn)) truncatedTurns.add(data.turn);
        }
        if (TURN_END_KINDS.has(node.kind) && Number.isSafeInteger(data.seq)) {
          turnEnds.push({ seq: data.seq, kind: node.kind });
        }
      }
      users.sort((left, right) => left.seq - right.seq);
      turnEnds.sort((left, right) => left.seq - right.seq);
      return { users, assistants, turnEnds, truncatedTurns };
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
    /** How many times the Host probe has been retried, so it cannot loop forever. */
    let hostAttempts = 0;
    /** Session the sibling-hiding pass last ran for, so it runs once per switch. */
    let hiddenFor = null;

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
     * Rewrite what the model said, without asking it again.
     *
     * The new branch is forked from before the turn's trigger message, and the
     * turn is then rebuilt inside it from two appended events: the original user
     * message, and the assistant message carrying the rewritten answer. Nothing is
     * sent to the model, and the original turn is untouched in the old branch.
     *
     * Only the text is carried over. An image block cannot be re-appended — at
     * rest it must reference an attachment the admission path created — so a
     * trigger message that carried one is rebuilt from its text alone.
     *
     * @param trigger - the user message that started the turn
     * @param text - the rewritten answer
     * @param observation - its session's observation
     * @returns a status code
     */
    async function editAssistant(trigger, text, observation) {
      if (trigger === null) return 'no-trigger';
      if (!hostReady) return 'host-missing';
      const anchor = anchorBefore(observation, trigger.seq);
      if (anchor === null) return 'no-anchor';
      if (trigger.text.trim().length === 0) return 'no-trigger';
      const childId = await forkAt(observation.sessionId, anchor);
      await callHost('appendUserMessage', { sessionId: childId, content: [{ type: 'text', text: trigger.text }] });
      await callHost('appendAssistantMessage', { sessionId: childId, text });
      return 'editedAssistant';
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
     * The order matters. DSH clears an archived selection the moment it notices
     * one, and every sibling but the current session is archived by
     * {@link hideSiblings} — so the target has to be taken out of the archive set
     * *before* it becomes current, or the switch would bounce straight back out.
     *
     * @param sessionId - the sibling to open
     */
    function openVersion(sessionId) {
      const open = async () => {
        if (workspaces !== null && hidden.has(sessionId)) {
          try {
            await workspaces.unarchiveSession(sessionId);
            hidden.delete(sessionId);
          } catch {
            /* opening it anyway is better than refusing to switch */
          }
        }
        sessions.open(sessionId);
        void hideSiblings(sessionId);
      };
      void open();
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
          icon: IconChevronLeft,
          title: t('versionHint'),
          disabled: record.index <= 0,
          onClick: () => onOpen(record.siblings[record.index - 1]),
        }),
        h('span', { style: css.count }, `${record.index + 1}/${record.count}`),
        h(IconButton, {
          icon: IconChevronRight,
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
      /** Whether the answer is being rewritten in place. */
      const [editing, setEditing] = React.useState(false);
      const [draft, setDraft] = React.useState('');
      // Subscribing here is what re-renders this strip when the transcript
      // changes; the data itself comes from the shared observation table, which
      // the probe fills. The two used to be conflated — the read was gated on the
      // hook resolving — and when the hook is not offered in this particular
      // slot the whole strip silently lost its data: every control disabled,
      // nothing to explain why.
      void chatStore(props);
      const observation = observations.get(sessionId) ?? null;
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
        // Three independent signals, in order of reliability. DSH records the
        // turn's ending as its own notice node rather than as a field on the turn
        // tail, so the tail's own kind rarely says "truncated" — reading only that
        // is what made this button never appear.
        if (assistant.interrupted === true) return true;
        if (observation.truncatedTurns?.has(assistant.turn) === true) return true;
        const tail = observation.turnEnds.filter((end) => end.seq >= assistant.seq).at(0);
        if (tail === undefined) return false;
        if (tail.kind === 'turn-max-tokens') return true;
        const reason = observation.reasons?.get(tail.seq);
        // A completed turn must not offer "continue"; an unknown reason stays off.
        return reason === 'max-tokens' || reason === 'aborted';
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

      // Editing an answer means rebuilding the whole turn in a new branch, which
      // needs the trigger message and a Host that can append. Both absences are
      // the same to the user: the control is not offered.
      const canEdit = hostReady && trigger !== null && assistant !== null;
      if (editing) {
        const commit = () => {
          if (draft.trim().length === 0) {
            toast(t('emptyDraft'), true);
            return;
          }
          run(() => editAssistant(trigger, draft, observation), 'editedAssistant', () => setEditing(false));
        };
        return h(
          'div',
          {
            style: { display: 'flex', flexDirection: 'column', gap: '4px', width: '100%' },
            onKeyDown: (event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                setEditing(false);
              }
              if (event.key === 'Enter' && !event.shiftKey && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                commit();
              }
            },
          },
          h('textarea', {
            style: { ...css.editor, minHeight: '64px' },
            rows: 3,
            autoFocus: true,
            value: draft,
            onChange: (event) => setDraft(event.target.value),
          }),
          h(
            'div',
            { style: css.editorRow },
            h('button', { type: 'button', style: css.ghost, onClick: () => setEditing(false) }, t('cancel')),
            h('button', { type: 'button', style: css.primary, disabled: busy, onClick: commit }, t(busy ? 'working' : 'save')),
          ),
        );
      }

      return h(
        'span',
        { style: css.bar },
        canEdit
          ? h(IconButton, {
              icon: IconEdit,
              title: t('editHint'),
              disabled: busy,
              onClick: () => {
                setDraft(assistantText(assistant));
                setEditing(true);
              },
            })
          : null,
        h(IconButton, {
          icon: IconRegenerate,
          title: t('resendHint'),
          disabled: busy || trigger === null,
          onClick: onResend,
        }),
        continuable
          ? h(IconButton, { icon: IconContinueDown, title: t('continueHint'), label: t('continueRun'), disabled: busy, onClick: onContinue })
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

    /**
     * The text an assistant message currently shows.
     *
     * The chat node keeps structured blocks, not a string, so the text has to be
     * reassembled for the editor. Only text blocks are joined: a tool call or a
     * reasoning block is not something the user is being asked to rewrite.
     *
     * @param assistant - the distilled assistant entry, or null
     * @returns its text, or an empty string
     */
    function assistantText(assistant) {
      const blocks = assistant?.data?.blocks;
      if (!Array.isArray(blocks)) return '';
      return blocks
        .filter((block) => block !== null && typeof block === 'object' && block.kind === 'text')
        .map((block) => block.text ?? '')
        .join('\n');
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
      // Rendered but inert while the Host half is missing, rather than absent.
      // An absent control is indistinguishable from a broken plugin; a disabled
      // one with a title explains itself.
      if (!hostReady) {
        return h(IconButton, { icon: IconSendOnly, title: t('hostMissing'), disabled: true, onClick: () => {} });
      }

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

      return h(IconButton, { icon: IconSendOnly, title: t('sendOnlyHint'), disabled: busy, onClick: onSendOnly });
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
        // The hidden set follows the session the user is actually in. Guarded so
        // the many re-renders of this occupant cost one pass per switch.
        if (hiddenFor !== sessionId) {
          hiddenFor = sessionId;
          void hideSiblings(sessionId);
        }
      }, [sessionId, inputActions]);

      if (store !== null) {
        const distilled = distill(store);
        const entry = observations.get(sessionId);
        if (entry !== undefined) {
          entry.users = distilled.users;
          entry.assistants = distilled.assistants;
          entry.turnEnds = distilled.turnEnds;
          entry.truncatedTurns = distilled.truncatedTurns;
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
    /** Row element -> its React root and container, so both can be torn down. */
    const decorated = new Map();
    /** The client workspace service, which owns DSH's own archive set. */
    let workspaces = null;
    /** Sessions this plugin archived, so the removal of the plugin gives them back. */
    const hidden = new Set();

    /**
     * The user row's action bar.
     *
     * The row belongs to DSH, so this renders into its own React root rather than
     * into DSH's tree: a private root can be unmounted the moment the row leaves
     * the DOM, which is what keeps a long, virtualised transcript from collecting
     * detached trees. React — rather than the hand-built elements the first
     * version used — is what lets this bar share one icon set, one button
     * component and one editor with the assistant strip.
     *
     * @param props - the message, its session observation, and the dictionary
     * @returns the action bar
     */
    function UserRowActions({ user, observation, t }) {
      /** `null` while idle, otherwise which editor is open. */
      const [editing, setEditing] = React.useState(null);
      const [draft, setDraft] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const [family, setFamily] = React.useState(null);
      const anchor = anchorBefore(observation, user.seq);

      React.useEffect(() => {
        let alive = true;
        if (!hostReady || anchor === null) return undefined;
        void versionsFor(observation.sessionId).then((value) => {
          if (alive && value !== null) setFamily(value);
        });
        return () => {
          alive = false;
        };
      }, [observation.sessionId, hostReady, anchor]);

      /**
       * Run one operation and report its outcome, mapping the status code the
       * helper returned onto a sentence. Failures are reported, never thrown:
       * this bar lives inside DSH's transcript.
       *
       * @param operation - returns a status code
       * @param successKey - dictionary key for the success sentence
       * @param onDone - called with the status once it settles
       */
      const run = (operation, successKey, onDone) => {
        setBusy(true);
        Promise.resolve()
          .then(operation)
          .then((status) => {
            if (status === 'no-anchor') toast(t('noAnchor'), true);
            else if (status === 'no-trigger') toast(t('noTrigger'), true);
            else if (status === 'no-session') toast(t('noSession'), true);
            else if (status === 'host-missing') toast(t('hostMissing'), true);
            else toast(t(successKey));
            onDone?.(status);
          })
          .catch((error) => toast(`${t('failed')}: ${String(error?.message ?? error)}`, true))
          .finally(() => setBusy(false));
      };

      if (editing !== null) {
        const commit = () => {
          const text = draft;
          if (text.trim().length === 0) {
            toast(t('emptyDraft'), true);
            return;
          }
          setBusy(true);
          const operation =
            editing === 'edit'
              ? () => editInNewBranch(user, text, observation)
              : async () => {
                  await callHost('appendAssistantMessage', { sessionId: observation.sessionId, text });
                  return 'ok';
                };
          Promise.resolve()
            .then(operation)
            .then((status) => {
              if (status === 'no-anchor' || status === 'no-session') {
                toast(t(status === 'no-anchor' ? 'noAnchor' : 'noSession'), true);
                return;
              }
              toast(t(editing === 'edit' ? 'edited' : 'fakeAdded'));
              setEditing(null);
              setDraft('');
            })
            .catch((error) => toast(`${t('failed')}: ${String(error?.message ?? error)}`, true))
            .finally(() => setBusy(false));
        };
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '4px', width: '100%' }, onKeyDown: (event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                setEditing(null);
              }
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                commit();
              }
            } },
          h('textarea', {
            style: css.editor,
            rows: 3,
            autoFocus: true,
            value: draft,
            onChange: (event) => setDraft(event.target.value),
          }),
          h(
            'div',
            { style: css.editorRow },
            h('button', { type: 'button', style: css.ghost, onClick: () => setEditing(null) }, t('cancel')),
            h('button', { type: 'button', style: css.primary, disabled: busy, onClick: commit }, t(busy ? 'working' : 'save')),
          ),
        );
      }

      return h(
        'div',
        { style: css.bar },
        h(IconButton, {
          icon: IconEdit,
          title: t('editHint'),
          disabled: busy,
          onClick: () => {
            setDraft(user.text);
            setEditing('edit');
          },
        }),
        h(IconButton, {
          icon: IconRegenerate,
          title: t('resendHint'),
          disabled: busy,
          onClick: () => run(() => resend(user, observation), 'resent'),
        }),
        h(IconButton, {
          icon: IconBranch ?? IconBranchFallback,
          title: t('branchHint'),
          disabled: busy,
          onClick: () => run(() => branchFrom(user.seq, observation), 'branched'),
        }),
        hostReady
          ? h(IconButton, {
              icon: IconPlus,
              title: t('fakeReplyHint'),
              disabled: busy,
              onClick: () => {
                setDraft('');
                setEditing('fake');
              },
            })
          : null,
        anchor === null || family === null
          ? null
          : h(VersionSwitch, {
              family,
              anchorSeq: anchor,
              sessionId: observation.sessionId,
              t,
              onOpen: (id) => {
                openVersion(id);
                void versionsFor(id, true);
              },
            }),
      );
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
     * @returns whether the row was decorated
     */
    function decorateRow(element, t) {
      if (element.getAttribute(DECORATED) === '1') return true;
      const key = element.getAttribute('data-chat-anchor-key');
      if (key === null) return false;
      const observation = currentSessionId === null ? null : observations.get(currentSessionId);
      if (observation === undefined || observation === null) return false;
      const user = observation.users?.find((candidate) => candidate.key === key);
      if (user === undefined) return false;

      let container;
      let root;
      try {
        container = document.createElement('div');
        container.setAttribute('data-dsh-ce-bar', '1');
        container.style.cssText = 'display:flex;justify-content:flex-end;padding:2px 4px;opacity:0;transition:opacity .12s ease;';
        element.setAttribute(DECORATED, '1');
        element.style.position = 'relative';
        element.appendChild(container);
        root = require('react-dom/client').createRoot(container);
        root.render(h(UserRowActions, { user, observation, t }));
        decorated.set(element, { container, root });
      } catch {
        // Decoration is best-effort: a composition without react-dom, or a row
        // that refused the node, must cost the bar and nothing else.
        container?.remove();
        element.removeAttribute(DECORATED);
        return false;
      }
      const reveal = () => {
        container.style.opacity = '1';
      };
      const hide = () => {
        container.style.opacity = '0';
      };
      element.addEventListener('mouseenter', reveal);
      element.addEventListener('mouseleave', hide);
      element.addEventListener('focusin', reveal);
      element.addEventListener('focusout', hide);
      return true;
    }

    /**
     * Unmount one injected bar and clear the row's marker.
     *
     * @param element - the decorated row
     * @param entry - the root and container recorded for it
     */
    function undecorate(element, entry) {
      try {
        entry.root.unmount();
      } catch {
        /* an already-unmounted root is not an error */
      }
      entry.container.remove();
      element.removeAttribute(DECORATED);
      decorated.delete(element);
    }

    /**
     * Scan the document for undecorated user rows, and retire the bars whose rows
     * have gone.
     *
     * Retirement matters because the transcript is virtualised: rows come and go
     * as the user scrolls, and a React root left behind would keep its closure —
     * and its copy of a message — alive.
     *
     * @param t - dictionary lookup
     */
    function scanRows(t) {
      try {
        if (decoratedFor !== currentSessionId) {
          decoratedFor = currentSessionId;
          for (const [element, entry] of [...decorated]) undecorate(element, entry);
        }
        for (const [element, entry] of [...decorated]) {
          if (!element.isConnected) undecorate(element, entry);
        }
        for (const element of document.querySelectorAll('[data-chat-flow-kind="user"][data-chat-anchor-key]')) {
          decorateRow(element, t);
        }
      } catch {
        /* decoration is best-effort */
      }
    }

    /**
     * Hide this plugin's forked siblings from the sidebar, leaving the session
     * the user is actually in as the visible one.
     *
     * Archiving is DSH's own mechanism — the sidebar excludes archived sessions
     * from every grouping surface — so nothing here touches its rendering, and a
     * virtualised list never sees a row disappear underneath it. The family root
     * is deliberately left alone: it is the user's own session rather than a fork
     * this plugin made, and keeping it visible means every forked child stays
     * reachable from the version switcher even while it is hidden.
     *
     * Anything this function archives is recorded, so {@link restoreHidden} can
     * undo it when the plugin goes away.
     *
     * @param sessionId - the session currently on screen
     */
    async function hideSiblings(sessionId) {
      if (workspaces === null || sessionId === null) return;
      const family = await versionsFor(sessionId, true);
      if (family === null || !Array.isArray(family.anchors)) return;
      const forsaken = [];
      for (const anchor of family.anchors) {
        for (const id of anchor.siblings ?? []) {
          if (id === sessionId) continue;
          forsaken.push(id);
        }
      }
      if (HIDE_ROOT && typeof family.familyRoot === 'string' && family.familyRoot !== sessionId) {
        forsaken.push(family.familyRoot);
      }
      for (const id of forsaken) {
        if (hidden.has(id)) continue;
        try {
          await workspaces.archiveSession(id);
          hidden.add(id);
        } catch {
          /* one session that refused to be hidden must not stop the others */
        }
      }
      // The session in front of the user must never be archived: DSH clears an
      // archived current selection, which would throw the user out of it.
      if (hidden.has(sessionId)) {
        try {
          await workspaces.unarchiveSession(sessionId);
          hidden.delete(sessionId);
        } catch {
          /* reported above if it mattered */
        }
      }
    }

    /**
     * Unarchive everything this plugin hid.
     *
     * Bound to the plugin's own lifetime, so removing or reloading the bundle
     * gives the sessions back instead of leaving them invisible.
     */
    async function restoreHidden() {
      if (workspaces === null) return;
      for (const id of [...hidden]) {
        try {
          await workspaces.unarchiveSession(id);
          hidden.delete(id);
        } catch {
          /* best-effort: a failed restore is retried on the next load */
        }
      }
    }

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
      workspaces = typeof ctx.get === 'function' ? ctx.get('workspaces') : undefined;
      if (workspaces === undefined) workspaces = null;

      // Probe the Host half, retrying briefly. A bundle installed while the page
      // is already open becomes live before its client half can talk to it, so a
      // single failed probe would hide two working buttons for the whole session.
      // Until the Host answers, those buttons are simply absent — a half-installed
      // plugin stays usable.
      const probeHost = () => {
        if (connection === null || connection === undefined || typeof connection.rpc?.call !== 'function') return;
        void callHost('hello', {})
          .then(() => {
            hostReady = true;
          })
          .catch(() => {
            hostReady = false;
            if (hostAttempts < 10) {
              hostAttempts += 1;
              setTimeout(probeHost, 2000);
            }
          });
      };
      probeHost();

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
            for (const [element, entry] of [...decorated]) undecorate(element, entry);
            for (const stale of document.querySelectorAll('[data-dsh-ce-bar]')) stale.remove();
          };
        } catch {
          return () => {};
        }
      }, `${PACKAGE_NAME}: user row decoration`);

      // Opening a session changes which bars belong on screen and which sibling
      // should be the visible one.
      try {
        ctx.on?.('session/changed', () => {
          decoratedFor = null;
        });
      } catch {
        /* the event may not exist in every composition */
      }

      // Hiding is bound to the plugin's lifetime: removing or reloading the bundle
      // gives back every session it archived, rather than leaving them invisible.
      ctx.effect(() => () => {
        void restoreHidden();
      }, `${PACKAGE_NAME}: restore hidden sessions`);
    }

    return {
      inject: ['slots', 'sessions', 'connection', 'workspaces', 'locale'],
      apply,
    };
  },
});
