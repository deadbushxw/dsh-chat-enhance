/**
 * Shared test scaffolding.
 *
 * Two harnesses live here: one that loads the browser half outside a browser,
 * and one that stands a fake Cordis context up around the Host half. Both are
 * deliberately small — they exist to make the plugin's own rules testable, not
 * to reimplement DSH.
 *
 * The browser harness is the interesting one. `lib/client.js` is a classic
 * script that calls `window.__ModuleLoader__.load`, so evaluating it against a
 * stub `window` captures the module's factory exactly as DSH would. Everything
 * the factory asks for arrives through the `require` table the harness supplies,
 * which is why the plugin has to stay self-contained: a relative import here
 * would fail, just as it would in the browser.
 *
 * @module dsh-chat-enhance/test/helpers
 */

import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

/**
 * Minimal stand-ins for the browser globals the client half touches.
 *
 * The plugin decorates DSH's DOM, so a fake `document` is unavoidable. It
 * implements only what the code calls: `getElementById`, `createElement`,
 * `querySelectorAll`, `body.appendChild`, and the `style`/`setAttribute`/
 * `addEventListener` surface used by the action bars.
 *
 * @returns an object with the fake globals
 */
export function createDom() {
  /**
   * @param tag - element tag name
   * @returns a minimal element
   */
  const makeElement = (tag) => {
    const children = [];
    const attributes = new Map();
    const listeners = new Map();
    const element = {
      tagName: String(tag).toUpperCase(),
      style: { cssText: '' },
      textContent: '',
      value: '',
      type: '',
      title: '',
      disabled: false,
      rows: 0,
      parentElement: null,
      children,
      get childNodes() {
        return children;
      },
      setAttribute(name, value) {
        attributes.set(name, String(value));
      },
      getAttribute(name) {
        return attributes.has(name) ? attributes.get(name) : null;
      },
      removeAttribute(name) {
        attributes.delete(name);
      },
      appendChild(child) {
        children.push(child);
        if (child !== null && typeof child === 'object') child.parentElement = element;
        return child;
      },
      append(...nodes) {
        for (const node of nodes) element.appendChild(node);
      },
      replaceChildren(...nodes) {
        children.length = 0;
        element.append(...nodes);
      },
      remove() {
        if (element.parentElement === null) return;
        const index = element.parentElement.children.indexOf(element);
        if (index >= 0) element.parentElement.children.splice(index, 1);
        element.parentElement = null;
      },
      addEventListener(type, listener) {
        const bucket = listeners.get(type) ?? [];
        bucket.push(listener);
        listeners.set(type, bucket);
      },
      dispatch(type, event = {}) {
        for (const listener of listeners.get(type) ?? []) listener(event);
      },
      closest() {
        return null;
      },
      click() {
        element.dispatch('click', { preventDefault() {}, stopPropagation() {} });
      },
    };
    return element;
  };

  const body = makeElement('body');
  const head = makeElement('head');
  const document = {
    body,
    head,
    getElementById: () => null,
    createElement: makeElement,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  return { makeElement, body, head, document };
}

/**
 * Resolve a stubbed element tree the way a renderer would.
 *
 * The plugin renders its injected action bar into its own React root, so a test
 * that wants to see what the bar says has to run the function components. This is
 * the smallest thing that does that: function components are invoked, host
 * elements keep their type and children, everything else passes through. No
 * reconciliation and no state — the tests only read the first paint.
 *
 * @param element - a stubbed element, an array, or a leaf
 * @returns the resolved tree
 */
export function renderTree(element) {
  if (element === null || element === undefined) return null;
  if (Array.isArray(element)) return element.map(renderTree);
  if (typeof element !== 'object') return element;
  if (typeof element.type === 'function') {
    return renderTree(element.type({ ...(element.props ?? {}), children: element.children ?? [] }));
  }
  return { ...element, children: (element.children ?? []).flatMap((child) => [renderTree(child)]) };
}

/**
 * Collect every node of one host type from a resolved tree.
 *
 * @param element - resolved tree
 * @param type - host element name, e.g. `'button'`
 * @returns the matching nodes, in tree order
 */
export function collectByType(element, type) {
  const found = [];
  const walk = (node) => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (typeof node !== 'object') return;
    if (node.type === type) found.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  walk(element);
  return found;
}

/**
 * Load the browser half and return its factory's exports.
 *
 * @param options - harness options
 * @param options.dom - DOM stub to evaluate against; a fresh one is made when omitted
 * @param options.modules - extra `require` table entries
 * @returns `{ registrations, window, dom, modules, observers }`
 */
export function loadClientHalf(options = {}) {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  const dom = options.dom ?? createDom();
  /** Every `__ModuleLoader__.load` call the script made. */
  const registrations = [];
  /** Every MutationObserver the script constructed, so a test can trigger a scan. */
  const observers = [];
  const window = {
    __ModuleLoader__: {
      load(registration) {
        registrations.push(registration);
      },
    },
  };
  /** The module table the browser shell seeds; the plugin may require only these. */
  const modules = {
    react: {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
      useEffect: () => undefined,
      useRef: (initial) => ({ current: initial }),
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
    },
    '@deepseek-ai/dsh-client-ui-primitives': {},
    /**
     * The plugin mounts its user-row bar into a private React root. The stub
     * resolves the first paint into `container.__rendered`, which is what the
     * tests read; `unmount` clears it so a retired row can be told from a live
     * one.
     */
    'react-dom/client': {
      createRoot(container) {
        return {
          render(element) {
            container.__rendered = renderTree(element);
          },
          unmount() {
            container.__rendered = null;
          },
        };
      },
    },
    ...(options.modules ?? {}),
  };
  const sandbox = {
    window,
    document: dom.document,
    navigator: { language: 'zh-CN' },
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    MutationObserver: class {
      constructor(callback) {
        this.callback = callback;
        observers.push(this);
      }
      observe() {}
      disconnect() {}
    },
  };
  runInContext(source, createContext(sandbox));
  return { registrations, window, dom, modules, observers };
}

/**
 * Materialize the client module's exports through its own factory.
 *
 * @param options - harness options
 * @param options.modules - extra entries for the `require` table
 * @param options.dom - DOM stub to evaluate against
 * @returns `{ exports, dom, registrations, observers }`
 */
export function materializeClient(options = {}) {
  const harness = loadClientHalf(options);
  const registration = harness.registrations[0];
  const table = harness.modules;
  const exports = registration.factory((specifier) => {
    if (Object.prototype.hasOwnProperty.call(table, specifier)) return table[specifier];
    throw new Error(`test harness: the plugin required an unexpected module ${JSON.stringify(specifier)}`);
  });
  return { exports, ...harness };
}

/**
 * Build a fake Cordis host context around the plugin.
 *
 * `effect` runs its body immediately and returns a disposer, which is what the
 * real fiber does; `connection.rpc.handle` records the handler so a test can
 * invoke the Host half exactly as the browser would.
 *
 * @param options - host options
 * @param options.sessions - map of session id to a fake live session
 * @param options.persistence - optional fake `sessionPersistence`
 * @returns `{ ctx, invoke, sessions, disposers }`
 */
export function createHostContext(options = {}) {
  const sessions = new Map(Object.entries(options.sessions ?? {}));
  const disposers = [];
  /** The registered channel handler. */
  let handler = null;

  const ctx = {
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return () => {};
    },
    /**
     * The real Cordis scoped injection: the callback receives a context in which
     * the named services are resolvable. The plugin registers its channel through
     * it, because Connection resolves `webServer` on the *reading* context — a
     * plugin-level `inject` array is not enough, which is what the stub models.
     *
     * @param _names - required service names
     * @param callback - receives the scoped context
     * @returns a disposer
     */
    inject(_names, callback) {
      const scoped = { ...ctx, inject: undefined };
      const dispose = callback(scoped);
      if (typeof dispose === 'function') disposers.push(dispose);
      return () => {};
    },
    get(key) {
      if (key === 'sessionPersistence') return options.persistence;
      if (key === 'typert') return undefined;
      return undefined;
    },
    sessions: {
      get: (id) => sessions.get(id),
      list: () => [...sessions.values()],
      flush: async () => true,
    },
    connection: {
      // The Host Connection service's request fence. The plugin registers its own
      // route with this service, so the stub provides the fence and nothing else.
      requestRejection: () => options.rejection,
    },
    webServer: {
      /**
       * @param route - the route the plugin registers
       * @returns a disposer
       */
      register(route) {
        if (route.kind !== 'prefix') throw new Error(`unexpected route kind ${route.kind}`);
        if (route.path !== '/chat-enhance') throw new Error(`unexpected route path ${route.path}`);
        handler = route.handler;
        return () => {
          handler = null;
        };
      },
    },
  };

  return {
    ctx,
    sessions,
    disposers,
    /**
     * Invoke the Host half the way the browser does: one wire request in, one
     * envelope out. Driving the real route — rather than the dispatch table
     * behind it — is what makes these tests cover the contract the browser
     * depends on.
     *
     * @param endpoint - operation name
     * @param payload - JSON payload
     * @returns the envelope the browser would receive
     */
    async invoke(endpoint, payload) {
      if (handler === null) throw new Error('the plugin did not register its channel route');
      const body = JSON.stringify({ type: 'client-request', rpcId: 'test-rpc', method: endpoint, payload });
      const listeners = new Map();
      /**
       * Collect listeners per event, the way a real request does: the route
       * attaches `data` and `end` separately, and the emit below has to reach
       * every one of them.
       *
       * @param type - event name
       * @param listener - handler
       * @returns the request, for chaining
       */
      const request = {
        method: 'POST',
        url: `/chat-enhance/${endpoint}`,
        headers: { 'content-type': 'application/json' },
        on(type, listener) {
          const bucket = listeners.get(type) ?? [];
          bucket.push(listener);
          listeners.set(type, bucket);
          return request;
        },
        destroy() {},
      };
      let result;
      const response = {
        writeHead(status) {
          result = { status };
        },
        end(text) {
          result = { ...(result ?? {}), body: text ?? '' };
        },
      };
      const pending = handler(request, response);
      queueMicrotask(() => {
        for (const listener of listeners.get('data') ?? []) listener(Buffer.from(body));
        for (const listener of listeners.get('end') ?? []) listener();
      });
      await pending;
      if (result === undefined) throw new Error('the route never answered');
      if (result.status !== 200) {
        const parsed = JSON.parse(result.body);
        return parsed.result;
      }
      return JSON.parse(result.body).result;
    },
  };
}

/**
 * A fake live session that records appends the way DSH does.
 *
 * `seq` is assigned at append time from the log length, exactly as
 * `Session#append` does, and `surfaceOp` is captured because several of this
 * plugin's rules are about that marker.
 *
 * @param events - seed events
 * @param options - behaviour switches
 * @returns a fake session
 */
export function createSession(events = [], options = {}) {
  const log = [...events];
  return {
    id: options.id ?? 'session-test',
    get events() {
      return log;
    },
    /**
     * @param type - event type
     * @param data - event payload
     * @param opts - surface options
     * @returns the logged event
     */
    append(type, data, opts = {}) {
      if (options.failAppend === true) throw new Error('append refused');
      const event = { type, seq: log.length, time: 1, data, ...(opts.surfaceOp === undefined ? {} : { surfaceOp: opts.surfaceOp }) };
      log.push(event);
      return event;
    },
  };
}
