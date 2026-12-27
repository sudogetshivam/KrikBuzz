import React from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installFakeWebSocketClass,
  makeJsonResponse,
  setupDom,
} from './helpers/dom.js';

describe('client UI keyboard and dialog accessibility', () => {
  let cleanupDom;
  let FakeWebSocket;

  beforeEach(() => {
    cleanupDom = setupDom();
    FakeWebSocket = installFakeWebSocketClass();
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url) => {
        const target = String(url);
        if (target.includes('/summaries')) return makeJsonResponse({ summaries: [] });
        if (target.includes('/balls')) return makeJsonResponse({ balls: [] });
        if (target === '/api/matches') return makeJsonResponse({ matches: [] });
        return makeJsonResponse({});
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
  });

  async function flush() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }

  it('moves keyboard focus with selection when arrow keys change tabs', async () => {
    const { createRoot } = await import('react-dom/client');
    const { default: App } = await import('../../client/src/App.jsx');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(React.createElement(App));
    });
    await flush();

    const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'Live',
      'Scorecard',
      'Predict',
      'Chat',
      'Ask',
    ]);

    tabs[0].focus();
    expect(document.activeElement).toBe(tabs[0]);

    await act(async () => {
      tabs[0].dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'ArrowRight',
          bubbles: true,
          cancelable: true,
        })
      );
    });

    expect(document.activeElement.id).toBe('tab-scorecard');
    expect(document.activeElement.getAttribute('aria-selected')).toBe('true');
    expect(tabs[0].getAttribute('aria-selected')).toBe('false');
    expect(tabs[0].tabIndex).toBe(-1);
    expect(tabs[1].tabIndex).toBe(0);

    // ArrowLeft returns focus and selection to the previous tab.
    await act(async () => {
      document.activeElement.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'ArrowLeft',
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(document.activeElement.id).toBe('tab-live');
    expect(document.activeElement.getAttribute('aria-selected')).toBe('true');

    // ArrowLeft from the first tab wraps to the last tab.
    await act(async () => {
      document.activeElement.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'ArrowLeft',
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(document.activeElement.id).toBe('tab-ask');
    expect(document.activeElement.getAttribute('aria-selected')).toBe('true');

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('focuses into the auth dialog, traps Tab/Shift+Tab, closes on Escape, and restores focus', async () => {
    const { createRoot } = await import('react-dom/client');
    const { default: AuthModal } = await import('../../client/src/components/AuthModal.jsx');

    function Harness() {
      const [open, setOpen] = React.useState(false);
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(
          'button',
          { id: 'open-auth', type: 'button', onClick: () => setOpen(true) },
          'Sign in'
        ),
        React.createElement(AuthModal, {
          open,
          onClose: () => setOpen(false),
          onLogin: async () => ({ name: 'Fan' }),
          onSignup: async () => ({ name: 'Fan' }),
        })
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(Harness));
    });

    const trigger = document.getElementById('open-auth');
    trigger.focus();
    await act(async () => {
      trigger.click();
    });

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const email = document.getElementById('auth-email');
    expect(document.activeElement).toBe(email);

    const focusables = Array.from(
      dialog.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    );
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    expect(focusables.length).toBeGreaterThan(2);

    // Tab on the last focusable wraps to the first inside the dialog.
    last.focus();
    await act(async () => {
      last.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Tab',
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(document.activeElement).toBe(first);

    // Shift+Tab on the first focusable wraps to the last inside the dialog.
    await act(async () => {
      first.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Tab',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(document.activeElement).toBe(last);

    // Focus outside the dialog is pulled back in on Tab.
    trigger.focus();
    await act(async () => {
      trigger.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Tab',
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(document.activeElement).toBe(first);

    // Escape closes the dialog and focus returns to the trigger.
    await act(async () => {
      document.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
