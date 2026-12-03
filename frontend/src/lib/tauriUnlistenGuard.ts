/**
 * Guards against a race in Tauri's event system (observed with tauri 2.11).
 *
 * `listen()` resolves with an event id as soon as the IPC call returns, but the
 * script that registers that listener inside the page (`listen_js_script`) is
 * evaluated later on the main thread. If an unlisten runs in that gap — common
 * when a React effect re-runs quickly at startup — Tauri's injected
 * `unregisterListener` reads `listeners[eventId].handlerId` on a missing entry
 * and throws `TypeError: undefined is not an object`. Because `_unlisten()`
 * throws before it calls `plugin:event|unlisten`, the Rust-side listener is
 * never removed either, so the handler keeps firing (a leak), and the rejected
 * promise surfaces as an unhandled error.
 *
 * A related silent case: if no listener for that event has registered in the
 * page yet, `unregisterListener` finds no table for the event and returns
 * without doing anything, so the page-side callback is never released.
 *
 * The guard wraps `unregisterListener` so a missing entry no longer throws.
 * `_unlisten()` therefore always reaches the Rust unlisten. In both cases the
 * page-side callback is unregistered by retrying shortly after, once the
 * pending registration script has run.
 */

type UnregisterListener = (event: string, eventId: number) => void;

interface EventPluginInternals {
  unregisterListener: UnregisterListener;
}

type Schedule = (fn: () => void, delayMs: number) => void;

/** Backoff between retries; the registration script normally lands within a frame. */
export const UNLISTEN_RETRY_DELAYS_MS = [0, 16, 50, 100, 250, 500, 1000] as const;

const GUARD_MARKER = '__rvtUnlistenGuardInstalled';

/**
 * Name of the page-side listener table Tauri 2.11 writes registrations into
 * (tauri/src/event/listener.rs). Used only to tell whether a registration has
 * landed; if a future Tauri renames it, the guard falls back to retrying on errors.
 */
export const TAURI_LISTENERS_OBJECT = '__internal_unstable_listeners_object_id__';

type ListenersTable = Record<string, Record<string, unknown> | undefined>;

/**
 * Installs the guard on `target.__TAURI_EVENT_PLUGIN_INTERNALS__`.
 * Returns true when the guard is active (newly installed or already present).
 * Safe to call outside Tauri (e.g. during static prerendering): returns false.
 */
export function installTauriUnlistenGuard(
  target: unknown = typeof window !== 'undefined' ? window : undefined,
  schedule: Schedule = (fn, delayMs) => {
    setTimeout(fn, delayMs);
  },
): boolean {
  const internals = (target as { __TAURI_EVENT_PLUGIN_INTERNALS__?: EventPluginInternals } | undefined)
    ?.__TAURI_EVENT_PLUGIN_INTERNALS__;
  if (!internals || typeof internals.unregisterListener !== 'function') return false;
  if ((internals as unknown as Record<string, unknown>)[GUARD_MARKER]) return true;

  const original = internals.unregisterListener;
  const listenersTable = () =>
    (target as Record<string, ListenersTable | undefined>)[TAURI_LISTENERS_OBJECT];
  /** true/false when the table is visible; undefined when it can't be inspected. */
  const isRegistered = (event: string, eventId: number): boolean | undefined => {
    const table = listenersTable();
    return table ? table[event]?.[eventId] !== undefined : undefined;
  };

  const retry = (event: string, eventId: number, attempt: number) => {
    schedule(() => {
      const giveUpOrRetry = () => {
        if (attempt + 1 < UNLISTEN_RETRY_DELAYS_MS.length) {
          retry(event, eventId, attempt + 1);
        } else {
          console.warn(`[tauriUnlistenGuard] Listener ${eventId} for "${event}" never registered in the page; giving up.`);
        }
      };
      if (isRegistered(event, eventId) === false) {
        giveUpOrRetry();
        return;
      }
      try {
        original(event, eventId);
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        giveUpOrRetry();
      }
    }, UNLISTEN_RETRY_DELAYS_MS[attempt]);
  };

  const guarded: UnregisterListener = (event, eventId) => {
    try {
      original(event, eventId);
    } catch (error) {
      // Only the missing-entry race is expected here; surface anything else.
      if (!(error instanceof TypeError)) throw error;
      retry(event, eventId, 0);
      return;
    }
    // The original returns silently when no listener for this event has
    // registered in the page yet; release the callback once it lands.
    if (isRegistered(event, eventId) === false) retry(event, eventId, 0);
  };

  try {
    internals.unregisterListener = guarded;
  } catch {
    return false;
  }
  if (internals.unregisterListener !== guarded) return false;

  Object.defineProperty(internals, GUARD_MARKER, { value: true });
  return true;
}

// Install as soon as this module is imported (first import in app/layout.tsx),
// before any component registers listeners. No-op outside the Tauri webview.
installTauriUnlistenGuard();
