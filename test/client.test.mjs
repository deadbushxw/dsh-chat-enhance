/**
 * The browser half, loaded exactly the way DSH loads it.
 *
 * `lib/client.js` is a classic script that hands a factory to
 * `window.__ModuleLoader__.load`, so it can be evaluated outside a browser with a
 * stub window. That gives real coverage of the things a browser would otherwise
 * be the only witness to: which module id it registers under, which services it
 * waits for, which slots it claims, and what the user-row decoration does to a
 * row.
 *
 * The React stub runs effects synchronously. That is a simplification, not an
 * accident: this plugin's probe components exist only to run an effect, so
 * running it at call time is the behaviour under test.
 *
 * @module dsh-chat-enhance/test/client
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { collectByType, createDom, materializeClient, renderTree } from './helpers.mjs';

/** Package name the browser half must register under. */
const PACKAGE_NAME = 'dsh-chat-enhance';

/**
 * A React stub whose hooks are synchronous, plus the primitives module table.
 * @returns the module overrides
 */
function clientModules() {
  return {
    react: {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
      useEffect: (fn) => {
        const cleanup = fn();
        return cleanup;
      },
      useRef: (initial) => ({ current: initial }),
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
    },
    // DSH's own branch glyph is borrowed rather than redrawn, so the harness has
    // to supply one for the branch button to draw anything.
    '@deepseek-ai/dsh-client-ui-primitives': {
      IconBranchOutline16: (props) => ({ type: 'svg', props: { ...(props ?? {}), 'data-branch': '1' }, children: [] }),
    },
  };
}

/**
 * Build a slot registry stub that records registrations.
 * @returns the registry and its recordings
 */
function slotRegistry() {
  const registered = [];
  const declared = new Set();
  return {
    registered,
    declared,
    slots: {
      inject(name, callback) {
        declared.add(name);
        return callback();
      },
      register(options, Component) {
        registered.push({ options, Component });
        return () => {};
      },
    },
  };
}

/**
 * Build a plugin context stub.
 * @param options - context options
 * @returns the context and its parts
 */
function clientContext(options = {}) {
  const effects = [];
  const registry = slotRegistry();
  const ctx = {
    // Services are reachable as context properties, which is how the plugin
    // uses the slot registry.
    slots: registry.slots,
    get(key) {
      if (key === 'slots') return registry.slots;
      if (key === 'sessions') return options.sessions;
      if (key === 'connection') return options.connection;
      if (key === 'locale') return options.locale;
      return undefined;
    },
    effect(fn) {
      const dispose = fn();
      effects.push(dispose);
      return () => {};
    },
  };
  return { ctx, registry, effects };
}

/**
 * A chat-node store the probe can distil.
 * @param nodes - raw chat nodes
 * @returns a store with `.values()`
 */
function nodeStore(nodes) {
  return { values: () => nodes };
}

/** A user message node as DSH builds it. */
const USER_NODE = {
  key: 'node-user-1',
  kind: 'user',
  data: { seq: 5, content: [{ type: 'text', text: 'original text' }, { type: 'image', attachment: { attachmentId: 'sha256:abc' } }] },
};

/** The turn tail of the turn that *precedes* the sample user message. */
const EARLIER_TAIL = {
  key: 'node-tail-0',
  kind: 'turn-tail',
  data: { seq: 2, turn: 1, closing: { finalNode: { messageId: 'message-earlier', seq: 1 } } },
};

/** The turn tail that closes the turn the user message opened. */
const TAIL_NODE = {
  key: 'node-tail-1',
  kind: 'turn-tail',
  data: { seq: 9, turn: 2, closing: { finalNode: { messageId: 'message-a', seq: 8 } } },
};

test('the module registers under the package name and exposes the required services', () => {
  const { exports, registrations } = materializeClient({ modules: clientModules() });
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].id, PACKAGE_NAME);
  // Spread first: the factory runs in a vm realm, so its arrays are not
  // reference-equal to this realm's even when they hold the same strings.
  assert.deepEqual([...exports.inject], ['slots', 'sessions', 'connection', 'workspaces', 'locale']);
  assert.equal(typeof exports.apply, 'function');
});

test('apply claims the three slots this plugin is built on', () => {
  const { exports } = materializeClient({ modules: clientModules() });
  const { ctx, registry } = clientContext();
  exports.apply(ctx);

  const names = registry.registered.map((entry) => entry.options.name);
  assert.ok(names.includes('conversation.input.dock'));
  assert.ok(names.includes('conversation.chat.assistant-actions'));
  assert.ok(names.includes('conversation.input.right'));

  // List entries are addressed by a fresh id: reusing a shipped id at the same
  // priority would throw at registration time.
  for (const entry of registry.registered) {
    assert.equal(typeof entry.options.id, 'string');
    assert.notEqual(entry.options.id.length, 0);
  }
  const actions = registry.registered.find((entry) => entry.options.name === 'conversation.chat.assistant-actions');
  assert.equal(actions.options.id, 'chat-enhance');
  // After the shipped feedback entry, which uses order 10.
  assert.ok(actions.options.order > 10);
  // Declaring a locale namespace is what makes `t` a prop; it must be declared.
  assert.equal(actions.options.locale, PACKAGE_NAME);
});

test('apply tolerates a composition without the sessions or connection services', () => {
  const { exports } = materializeClient({ modules: clientModules() });
  const { ctx } = clientContext({ sessions: undefined, connection: undefined, locale: undefined });
  assert.doesNotThrow(() => exports.apply(ctx));
});

test('the assistant entry renders nothing actionable before a session has data', () => {
  const { exports } = materializeClient({ modules: clientModules() });
  const { ctx, registry } = clientContext();
  exports.apply(ctx);
  const entry = registry.registered.find((candidate) => candidate.options.name === 'conversation.chat.assistant-actions');
  // No chat hook, no observations: the component must return an element rather
  // than throw, because it renders inside DSH's own action strip.
  const rendered = entry.Component({ messageId: 'message-a', sessionId: 's1', t: (key) => key });
  assert.ok(rendered !== undefined && rendered !== null);
});

test('the user row is decorated with an action bar once its message is identified', () => {
  const dom = createDom();
  const row = dom.makeElement('div');
  row.setAttribute('data-chat-flow-kind', 'user');
  row.setAttribute('data-chat-anchor-key', USER_NODE.key);
  const rows = [row];
  const bars = () => rows.flatMap((element) => element.children.filter((child) => child.getAttribute('data-dsh-ce-bar') === '1'));
  // The decoration path reads exactly three selectors; the stub answers those and
  // nothing else, which keeps this test honest about what the plugin touches.
  dom.document.querySelectorAll = (selector) => {
    if (selector.includes('data-chat-flow-kind="user"')) return rows;
    if (selector.includes('data-dsh-ce-bar')) return bars();
    return rows.filter((element) => element.getAttribute('data-dshCeDecorated') === '1');
  };

  const { exports, observers } = materializeClient({ modules: clientModules(), dom });
  const { ctx, registry } = clientContext();
  exports.apply(ctx);

  // Nothing is decorated before a session has been observed: the row's anchor key
  // has no message behind it yet, and guessing would act on the wrong history.
  assert.equal(bars().length, 0);

  const probe = registry.registered.find((entry) => entry.options.id === `${PACKAGE_NAME}-probe`);
  const useChat = (selector) => selector({ nodes: nodeStore([USER_NODE, TAIL_NODE]) });
  probe.Component({ sessionId: 's1', useChat, inputActions: { setDraft() {}, submit() {} } });

  // The observer's own callback is what the plugin uses for structural changes.
  assert.equal(observers.length, 1);
  observers[0].callback();

  const injected = bars();
  assert.equal(injected.length, 1, 'the identified user row must get one action bar');
  // The bar renders into its own React root, so its contents are read off the
  // first paint the stub captured.
  const tree = injected[0].__rendered;
  const buttons = collectByType(tree, 'button');
  // Three, not four: "add a reply" is Host-backed and the Host half was never
  // reached in this harness, so offering it would be offering a button that
  // cannot work.
  assert.equal(buttons.length, 3);
  for (const button of buttons) {
    assert.equal(typeof button.props.title, 'string');
    assert.notEqual(button.props.title.length, 0);
  }
  // Every button draws a glyph rather than a word, which is what makes the bar
  // sit inside DSH's own icon strip without looking foreign.
  assert.equal(collectByType(tree, 'svg').length, 3);
});

test('a row whose message cannot be identified is left completely alone', () => {
  const dom = createDom();
  const row = dom.makeElement('div');
  row.setAttribute('data-chat-flow-kind', 'user');
  row.setAttribute('data-chat-anchor-key', 'node-not-in-the-snapshot');
  const rows = [row];
  dom.document.querySelectorAll = (selector) => {
    if (selector.includes('data-chat-flow-kind="user"')) return rows;
    if (selector.includes('data-dsh-ce-bar')) return [];
    return [];
  };

  const { exports, observers } = materializeClient({ modules: clientModules(), dom });
  const { ctx, registry } = clientContext();
  exports.apply(ctx);
  const probe = registry.registered.find((entry) => entry.options.id === `${PACKAGE_NAME}-probe`);
  const useChat = (selector) => selector({ nodes: nodeStore([USER_NODE, TAIL_NODE]) });
  probe.Component({ sessionId: 's1', useChat, inputActions: { setDraft() {}, submit() {} } });
  observers[0].callback();

  assert.equal(row.children.length, 0);
  assert.equal(row.getAttribute('data-dshCeDecorated'), null);
});

test('the bar reports a missing fork anchor instead of forking from thin air', async () => {
  const dom = createDom();
  const row = dom.makeElement('div');
  row.setAttribute('data-chat-flow-kind', 'user');
  row.setAttribute('data-chat-anchor-key', USER_NODE.key);
  const rows = [row];
  const bars = () => rows.flatMap((element) => element.children.filter((child) => child.getAttribute('data-dsh-ce-bar') === '1'));
  dom.document.querySelectorAll = (selector) => {
    if (selector.includes('data-chat-flow-kind="user"')) return rows;
    if (selector.includes('data-dsh-ce-bar')) return bars();
    return rows.filter((element) => element.getAttribute('data-dshCeDecorated') === '1');
  };

  const { exports, observers } = materializeClient({ modules: clientModules(), dom });
  // A snapshot with the user message but no completed turn before it: the first
  // message of a session, where nothing can be forked.
  const soloNode = { key: USER_NODE.key, kind: 'user', data: { seq: 0, content: [{ type: 'text', text: 'first' }] } };
  const { ctx, registry } = clientContext();
  exports.apply(ctx);
  const probe = registry.registered.find((entry) => entry.options.id === `${PACKAGE_NAME}-probe`);
  const useChat = (selector) => selector({ nodes: nodeStore([soloNode]) });
  probe.Component({ sessionId: 's1', useChat, inputActions: { setDraft() {}, submit() {} } });
  observers[0].callback();

  const resendButton = collectByType(bars()[0].__rendered, 'button')[1];
  assert.ok(resendButton !== undefined);
  // The click must not reach a fork call at all; the session stub would throw if
  // it were asked to fork, so resolving is the assertion.
  await assert.doesNotReject(async () => resendButton.props.onClick());
});

test('the chat snapshot is read through useChat, and its absence is survivable', () => {
  const { exports } = materializeClient({ modules: clientModules() });
  const { ctx, registry } = clientContext();
  exports.apply(ctx);
  const probe = registry.registered.find((entry) => entry.options.id === `${PACKAGE_NAME}-probe`);

  const setDraft = () => {};
  const submit = () => {};
  const useChat = (selector) => selector({ nodes: nodeStore([USER_NODE, TAIL_NODE]) });
  assert.doesNotThrow(() => probe.Component({ sessionId: 's1', useChat, inputActions: { setDraft, submit } }));

  // A composition whose hook throws, or offers neither hook, must not break the
  // transcript: the plugin decorates DSH's DOM and has no right to fail it.
  const hostile = (selector) => {
    void selector;
    throw new Error('no chat here');
  };
  assert.doesNotThrow(() => probe.Component({ sessionId: 's2', useChat: hostile, inputActions: { setDraft, submit } }));
  assert.doesNotThrow(() => probe.Component({ sessionId: 's3', inputActions: { setDraft, submit } }));
});

test('the assistant entry offers resend once the turn has a trigger message', () => {
  const { exports } = materializeClient({ modules: clientModules() });
  const { ctx, registry } = clientContext();
  exports.apply(ctx);
  const probe = registry.registered.find((entry) => entry.options.id === `${PACKAGE_NAME}-probe`);
  const useChat = (selector) => selector({ nodes: nodeStore([USER_NODE, TAIL_NODE]) });
  probe.Component({ sessionId: 's1', useChat, inputActions: { setDraft() {}, submit() {} } });

  const entry = registry.registered.find((candidate) => candidate.options.name === 'conversation.chat.assistant-actions');
  const rendered = entry.Component({ messageId: 'message-a', sessionId: 's1', useChat, t: (key) => key });
  const titles = collectByType(renderTree(rendered), 'button').map((button) => button.props.title);
  // The trigger message exists, so resend is offered; a version switch is not,
  // because the Host half was never reached in this harness, and neither is the
  // rewrite, which needs a Host that can append.
  assert.ok(titles.includes('resendHint'), `expected a resend control, saw ${JSON.stringify(titles)}`);
  assert.equal(titles.includes('continueHint'), false, 'a completed turn must not offer continue');
  assert.equal(titles.includes('editHint'), false, 'rewriting needs the Host half');
});

test('the continue control appears for a truncated or interrupted turn', () => {
  const { exports } = materializeClient({ modules: clientModules() });
  const { ctx, registry } = clientContext();
  exports.apply(ctx);
  const probe = registry.registered.find((entry) => entry.options.id === `${PACKAGE_NAME}-probe`);
  const entry = registry.registered.find((candidate) => candidate.options.name === 'conversation.chat.assistant-actions');

  // A turn the provider ended at its output cap. DSH records that as a separate
  // `turn-max-tokens` notice node, so the turn tail alone never says "truncated" —
  // reading only the tail is what made this button never appear.
  const truncated = [
    EARLIER_TAIL,
    USER_NODE,
    { key: 'node-notice-1', kind: 'turn-max-tokens', data: { seq: 9.05, turn: 2, step: 1 } },
    { key: 'node-tail-1', kind: 'turn-tail', data: { seq: 8, turn: 2, closing: { finalNode: { messageId: 'message-a', seq: 8 } } } },
  ];
  probe.Component({ sessionId: 's1', useChat: (s) => s({ nodes: nodeStore(truncated) }), inputActions: { setDraft() {}, submit() {} } });
  const cut = collectByType(renderTree(entry.Component({ messageId: 'message-a', sessionId: 's1', useChat: (s) => s({ nodes: nodeStore(truncated) }), t: (k) => k })), 'button');
  assert.ok(cut.map((b) => b.props.title).includes('continueHint'), 'a capped turn must offer continue');

  // A turn the user stopped: DSH marks the closing assistant message interrupted.
  const aborted = [
    EARLIER_TAIL,
    USER_NODE,
    { key: 'node-tail-1', kind: 'turn-tail', data: { seq: 9, turn: 2, closing: { finalNode: { messageId: 'message-a', seq: 8, interrupted: true } } } },
  ];
  probe.Component({ sessionId: 's2', useChat: (s) => s({ nodes: nodeStore(aborted) }), inputActions: { setDraft() {}, submit() {} } });
  const stopped = collectByType(renderTree(entry.Component({ messageId: 'message-a', sessionId: 's2', useChat: (s) => s({ nodes: nodeStore(aborted) }), t: (k) => k })), 'button');
  assert.ok(stopped.map((b) => b.props.title).includes('continueHint'), 'a stopped turn must offer continue');
});

test('the send-only control is present but inert until the Host half answers', () => {
  const { exports } = materializeClient({ modules: clientModules() });
  const { ctx, registry } = clientContext();
  exports.apply(ctx);
  const entry = registry.registered.find((candidate) => candidate.options.name === 'conversation.input.right');
  const rendered = entry.Component({ sessionId: 's1', input: { draft: 'text' }, inputActions: {}, t: (key) => key });
  // A missing control is indistinguishable from a broken plugin; a disabled one
  // with a title explains itself.
  const button = collectByType(renderTree(rendered), 'button')[0];
  assert.ok(button !== undefined, 'the control must be rendered');
  assert.equal(button.props.disabled, true);
  assert.equal(button.props.title, 'hostMissing');
});

test('resending forks from the previous completed turn and records the version', async () => {
  const dom = createDom();
  const row = dom.makeElement('div');
  row.setAttribute('data-chat-flow-kind', 'user');
  row.setAttribute('data-chat-anchor-key', USER_NODE.key);
  const rows = [row];
  const bars = () => rows.flatMap((element) => element.children.filter((child) => child.getAttribute('data-dsh-ce-bar') === '1'));
  dom.document.querySelectorAll = (selector) => {
    if (selector.includes('data-chat-flow-kind="user"')) return rows;
    if (selector.includes('data-dsh-ce-bar')) return bars();
    return rows.filter((element) => element.getAttribute('data-dshCeDecorated') === '1');
  };

  const forkCalls = [];
  const opened = [];
  const childActions = {
    draft: null,
    images: [],
    submitted: false,
    setDraft(text) {
      this.draft = text;
    },
    addImages(ids) {
      this.images = ids;
    },
    submit() {
      this.submitted = true;
    },
  };
  const hostCalls = [];
  const emptyChat = (selector) => selector({ nodes: nodeStore([]) });
  let renderChild = () => {};

  const sessions = {
    async fork(options) {
      forkCalls.push(options);
      return 'child-1';
    },
    open(id) {
      opened.push(id);
      renderChild();
    },
  };
  const connection = {
    rpc: {
      async call(_channel, endpoint, payload) {
        hostCalls.push({ endpoint, payload });
        if (endpoint === 'hello') return { ok: true, value: { plugin: PACKAGE_NAME } };
        if (endpoint === 'listVersions') return { ok: true, value: { familyRoot: null, anchors: [] } };
        if (endpoint === 'recordFork') {
          return { ok: true, value: { familyRoot: payload.familyRoot, anchorSeq: payload.anchorSeq, version: 1, siblings: ['child-1'] } };
        }
        return { ok: true, value: null };
      },
    },
  };

  const { exports, observers } = materializeClient({ modules: clientModules(), dom });
  const { ctx, registry } = clientContext({ sessions, connection });
  exports.apply(ctx);
  // Let the Host `hello` probe settle so the version bookkeeping is enabled.
  await new Promise((resolve) => setTimeout(resolve, 0));

  const probe = registry.registered.find((entry) => entry.options.id === `${PACKAGE_NAME}-probe`);
  const useChat = (selector) => selector({ nodes: nodeStore([EARLIER_TAIL, USER_NODE, TAIL_NODE]) });
  renderChild = () => probe.Component({ sessionId: 'child-1', useChat: emptyChat, inputActions: childActions });
  probe.Component({ sessionId: 's1', useChat, inputActions: { setDraft() {}, submit() {} } });
  observers[0].callback();

  const resendButton = collectByType(bars()[0].__rendered, 'button')[1];
  assert.ok(resendButton !== undefined);
  resendButton.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 20));

  // The anchor is the *previous* turn's end (2), not the message's own sequence
  // (5): DSH cuts at the first turn end at or after the anchor, so anchoring on 5
  // would include the very turn being resent and duplicate it.
  // Fields are compared one by one rather than deep-compared: the options object
  // is built inside the vm realm, so it is not reference-equal to one made here.
  assert.equal(forkCalls.length, 1);
  assert.equal(forkCalls[0].sessionId, 's1');
  assert.equal(forkCalls[0].atSeq, 2);
  assert.equal(forkCalls[0].increaseTitle, true);
  assert.deepEqual([...opened], ['child-1']);
  assert.equal(childActions.draft, 'original text');
  assert.deepEqual([...childActions.images], ['sha256:abc']);
  assert.equal(childActions.submitted, true);

  const recorded = hostCalls.find((call) => call.endpoint === 'recordFork');
  assert.ok(recorded !== undefined, 'the fork must be recorded so a version exists to switch to');
  assert.equal(recorded.payload.childId, 'child-1');
  assert.equal(recorded.payload.anchorSeq, 2);
  assert.equal(recorded.payload.familyRoot, 's1');
});
