import { afterEach, expect, mock, test } from 'bun:test';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { installTauriUnlistenGuard, TAURI_LISTENERS_OBJECT, UNLISTEN_RETRY_DELAYS_MS } from '../../src/lib/tauriUnlistenGuard';

// Use Tauri's real event API. Load the CommonJS build directly so module mocks of
// '@tauri-apps/api/event' in other test files cannot replace it.
const requireFromHere = createRequire(import.meta.url);
const tauriApiDir = dirname(requireFromHere.resolve('@tauri-apps/api/package.json'));
const { listen } = requireFromHere(join(tauriApiDir, 'event.cjs')) as typeof import('@tauri-apps/api/event');

/**
 * Simulates the parts of a Tauri 2.11 webview that the event API touches.
 * `plugin:event|listen` replies with an id immediately, but the script that
 * registers the listener in the page is queued (like Webview::listen_js posting
 * an eval to the main thread) and only runs on `flushRegistrations()`.
 * `unregisterListener` mirrors tauri-2.11.1 `unlisten_js_script`.
 */
function createFakeTauriPage() {
  const callbacks = new Map<number, (payload: unknown) => void>();
  const pendingRegistrations: Array<() => void> = [];
  const invoked: Array<{ cmd: string; args: any }> = [];
  let nextCallbackId = 1;
  let nextEventId = 1;

  const page: any = {
    __TAURI_INTERNALS__: {
      transformCallback: (cb: (payload: unknown) => void) => {
        const id = nextCallbackId++;
        callbacks.set(id, cb);
        return id;
      },
      unregisterCallback: (id: number) => {
        callbacks.delete(id);
      },
      invoke: async (cmd: string, args: any) => {
        invoked.push({ cmd, args });
        if (cmd === 'plugin:event|listen') {
          const id = nextEventId++;
          pendingRegistrations.push(() => {
            const table = (page[TAURI_LISTENERS_OBJECT] ??= {});
            (table[args.event] ??= {})[id] = { handlerId: args.handler };
          });
          return id;
        }
        return null;
      },
    },
  };
  page.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: (event: string, eventId: number) => {
      const eventListeners = (page[TAURI_LISTENERS_OBJECT] || {})[event];
      if (eventListeners) {
        page.__TAURI_INTERNALS__.unregisterCallback(eventListeners[eventId].handlerId);
      }
    },
  };

  const flushRegistrations = () => {
    while (pendingRegistrations.length) pendingRegistrations.shift()!();
  };
  const rustUnlistenCalls = (eventId: number) =>
    invoked.filter((c) => c.cmd === 'plugin:event|unlisten' && c.args.eventId === eventId).length;

  return { page, callbacks, flushRegistrations, rustUnlistenCalls };
}

/** Manual timer queue so tests control when retries run. */
function createManualScheduler() {
  const queue: Array<{ fn: () => void; delayMs: number }> = [];
  return {
    schedule: (fn: () => void, delayMs: number) => {
      queue.push({ fn, delayMs });
    },
    runNext: () => queue.shift()?.fn(),
    get pending() {
      return queue.length;
    },
    get delays() {
      return queue.map((q) => q.delayMs);
    },
  };
}

// Other test files may redefine globalThis.window as non-writable, so swap it via
// property descriptors and restore the exact original descriptor afterwards.
const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
function setWindow(page: unknown) {
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: page });
}
afterEach(() => {
  if (originalWindowDescriptor) Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
  else Reflect.deleteProperty(globalThis, 'window');
});

/** Registers one listener whose page registration has landed, so listeners[event] exists. */
async function seedEvent(fake: ReturnType<typeof createFakeTauriPage>, event: string) {
  await listen(event, () => {});
  fake.flushRegistrations();
}

test('without the guard, unlistening before registration lands throws and leaks the Rust listener', async () => {
  const fake = createFakeTauriPage();
  setWindow(fake.page);
  await seedEvent(fake, 'recording-stop-complete');

  const unlisten = await listen('recording-stop-complete', () => {});
  const eventId = 2;

  await expect(unlisten()).rejects.toThrow(TypeError);
  expect(fake.rustUnlistenCalls(eventId)).toBe(0);
});

test('with the guard, the same race resolves, removes the Rust listener and later the page callback', async () => {
  const fake = createFakeTauriPage();
  setWindow(fake.page);
  const scheduler = createManualScheduler();
  expect(installTauriUnlistenGuard(fake.page, scheduler.schedule)).toBe(true);
  await seedEvent(fake, 'recording-stop-complete');

  const handler = mock(() => {});
  const unlisten = await listen('recording-stop-complete', handler);
  const eventId = 2;
  const handlerId = [...fake.callbacks.keys()].at(-1)!;

  await expect(unlisten()).resolves.toBeUndefined();
  expect(fake.rustUnlistenCalls(eventId)).toBe(1);
  expect(fake.callbacks.has(handlerId)).toBe(true);
  expect(scheduler.delays).toEqual([UNLISTEN_RETRY_DELAYS_MS[0]]);

  // Registration script lands, then the retry unregisters the page callback.
  fake.flushRegistrations();
  scheduler.runNext();
  expect(fake.callbacks.has(handlerId)).toBe(false);
  expect(scheduler.pending).toBe(0);
});

test('the guard keeps retrying with backoff until the registration lands', async () => {
  const fake = createFakeTauriPage();
  setWindow(fake.page);
  const scheduler = createManualScheduler();
  installTauriUnlistenGuard(fake.page, scheduler.schedule);
  await seedEvent(fake, 'evt');

  await listen('evt', () => {});
  const handlerId = [...fake.callbacks.keys()].at(-1)!;
  fake.page.__TAURI_EVENT_PLUGIN_INTERNALS__.unregisterListener('evt', 2);

  scheduler.runNext(); // attempt 1: still not registered
  scheduler.runNext(); // attempt 2: still not registered
  expect(scheduler.delays).toEqual([UNLISTEN_RETRY_DELAYS_MS[2]]);
  expect(fake.callbacks.has(handlerId)).toBe(true);

  fake.flushRegistrations();
  scheduler.runNext();
  expect(fake.callbacks.has(handlerId)).toBe(false);
  expect(scheduler.pending).toBe(0);
});

test('the guard gives up quietly after the last retry', async () => {
  const fake = createFakeTauriPage();
  const scheduler = createManualScheduler();
  installTauriUnlistenGuard(fake.page, scheduler.schedule);
  setWindow(fake.page);
  await seedEvent(fake, 'evt');

  const warn = mock(() => {});
  const originalWarn = console.warn;
  console.warn = warn;
  try {
    expect(() => fake.page.__TAURI_EVENT_PLUGIN_INTERNALS__.unregisterListener('evt', 999)).not.toThrow();
    for (let i = 0; i < UNLISTEN_RETRY_DELAYS_MS.length; i++) scheduler.runNext();
    expect(scheduler.pending).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    console.warn = originalWarn;
  }
});

test('the guard also releases the page callback when no listener for the event has registered yet', async () => {
  const fake = createFakeTauriPage();
  setWindow(fake.page);
  const scheduler = createManualScheduler();
  installTauriUnlistenGuard(fake.page, scheduler.schedule);
  await seedEvent(fake, 'some-other-event'); // the page table exists, but not for 'first-event'

  await listen('first-event', () => {});
  const eventId = 2;
  const handlerId = [...fake.callbacks.keys()].at(-1)!;

  // Tauri's original returns silently here (no table for 'first-event'), so nothing throws.
  fake.page.__TAURI_EVENT_PLUGIN_INTERNALS__.unregisterListener('first-event', eventId);
  expect(scheduler.pending).toBe(1);

  scheduler.runNext(); // registration still pending: retry again, without calling the original
  expect(fake.callbacks.has(handlerId)).toBe(true);
  fake.flushRegistrations();
  scheduler.runNext();
  expect(fake.callbacks.has(handlerId)).toBe(false);
  expect(scheduler.pending).toBe(0);
});

test('the guard passes through normal unregisters and re-throws unexpected errors', () => {
  const unregisterCallback = mock((_event: string, _eventId: number) => {});
  const page: any = {
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener: (event: string, eventId: number) => {
        if (event === 'boom') throw new RangeError('unexpected');
        unregisterCallback(event, eventId);
      },
    },
  };
  const scheduler = createManualScheduler();
  installTauriUnlistenGuard(page, scheduler.schedule);

  page.__TAURI_EVENT_PLUGIN_INTERNALS__.unregisterListener('ok', 1);
  expect(unregisterCallback).toHaveBeenCalledTimes(1);
  expect(scheduler.pending).toBe(0);
  expect(() => page.__TAURI_EVENT_PLUGIN_INTERNALS__.unregisterListener('boom', 1)).toThrow(RangeError);
});

test('installing twice does not double-wrap, and outside Tauri it is a no-op', () => {
  const page: any = { __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} } };
  expect(installTauriUnlistenGuard(page)).toBe(true);
  const firstWrapper = page.__TAURI_EVENT_PLUGIN_INTERNALS__.unregisterListener;
  expect(installTauriUnlistenGuard(page)).toBe(true);
  expect(page.__TAURI_EVENT_PLUGIN_INTERNALS__.unregisterListener).toBe(firstWrapper);

  expect(installTauriUnlistenGuard(undefined)).toBe(false);
  expect(installTauriUnlistenGuard({})).toBe(false);
  const frozen = { __TAURI_EVENT_PLUGIN_INTERNALS__: Object.freeze({ unregisterListener: () => {} }) };
  expect(installTauriUnlistenGuard(frozen)).toBe(false);
});
