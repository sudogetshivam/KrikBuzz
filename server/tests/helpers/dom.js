import { JSDOM } from 'jsdom';

const GLOBAL_KEYS = [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLButtonElement',
  'Node',
  'Element',
  'Event',
  'KeyboardEvent',
  'MouseEvent',
  'localStorage',
  'sessionStorage',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
];

function resolveWindowValue(key, window) {
  if (key === 'window') return window;
  if (key === 'document') return window.document;
  if (key === 'navigator') return window.navigator;
  if (key === 'localStorage') return window.localStorage;
  if (key === 'sessionStorage') return window.sessionStorage;
  if (key === 'getComputedStyle') return window.getComputedStyle.bind(window);
  if (key === 'requestAnimationFrame') return window.requestAnimationFrame?.bind(window);
  if (key === 'cancelAnimationFrame') return window.cancelAnimationFrame?.bind(window);
  return window[key];
}

/**
 * Install a JSDOM window/document into globalThis for React DOM tests.
 * Returns a cleanup function that restores every overwritten global.
 */
export function setupDom({ url = 'http://localhost:5173/' } = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url,
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const saved = new Map();

  for (const key of GLOBAL_KEYS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    try {
      Object.defineProperty(globalThis, key, {
        value: resolveWindowValue(key, window),
        configurable: true,
        writable: true,
      });
    } catch {
      // Ignore globals Node refuses to redefine; the tests only need the DOM ones.
    }
  }

  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  return function cleanupDom() {
    for (const [key, descriptor] of saved) {
      try {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      } catch {
        // Ignore cleanup failures for non-configurable Node globals.
      }
    }
    if (previousAct === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
    dom.window.close();
  };
}

export function installFakeWebSocketClass() {
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static instances = [];

    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;
      this.sent = [];
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      FakeWebSocket.instances.push(this);
    }

    send(data) {
      this.sent.push(data);
    }

    close() {
      this.readyState = FakeWebSocket.CLOSED;
    }
  }
  return FakeWebSocket;
}

export function makeJsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(data),
  };
}
