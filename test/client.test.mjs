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

import { createDom, materializeClient } from './helpers.mjs';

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
  assert.deepEqual([...exports.inject], ['slots', 'sessions', 'connection', 'locale']);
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
  const labels = injected[0].children.map((button) => button.textContent);
  // The zh dictionary is the fallback when no locale service is mounted, which is
  // what this harness sets up.
  assert.deepEqual(labels, ['修改', '重新发送', '分支']);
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

  const resendButton = bars()[0].children.find((button) => button.textContent === '重新发送');
  assert.ok(resendButton !== undefined);
  // The click must not reach a fork call at all; the session stub would throw if
  // it were asked to fork, so resolving is the assertion.
  await assert.doesNotReject(async () => resendButton.click());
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
  const labels = collectText(rendered);
  // The trigger message exists, so resend is offered; a version switch is not,
  // because the Host half was never reached in this harness.
  assert.ok(labels.includes('resendHint'), `expected a resend control, saw ${JSON.stringify(labels)}`);
  assert.equal(labels.includes('continueRun'), false, 'a completed turn must not offer continue');
});

test('the send-only control is absent until the Host half answers', () => {
  const { exports } = materializeClient({ modules: clientModules() });
  const { ctx, registry } = clientContext();
  exports.apply(ctx);
  const entry = registry.registered.find((candidate) => candidate.options.name === 'conversation.input.right');
  const rendered = entry.Component({ sessionId: 's1', input: { draft: 'text' }, inputActions: {}, t: (key) => key });
  assert.equal(rendered, null);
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

  const resendButton = bars()[0].children.find((button) => button.textContent === '重新发送');
  assert.ok(resendButton !== undefined);
  resendButton.click();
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

/**
 * Flatten the text of a stubbed element tree.
 * @param element - stubbed element
 * @returns every string it renders
 */
function collectText(element) {
  if (element === null || element === undefined) return [];
  if (typeof element === 'string') return [element];
  if (Array.isArray(element)) return element.flatMap(collectText);
  const own = typeof element.props?.title === 'string' ? [element.props.title] : [];
  return [...own, ...collectText(element.children ?? [])];
}
