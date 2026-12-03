import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

// Drive OnboardingContext through Tauri's REAL JS API wired to a simulated page.
// Other test files mock '@tauri-apps/api/*' and those mocks can still be active
// when files interleave, so right before the test we point both modules at the
// real CommonJS builds (separate files nobody mocks), which read
// window.__TAURI_INTERNALS__ on every call.
const requireFromHere = createRequire(import.meta.url);
const tauriApiDir = dirname(requireFromHere.resolve('@tauri-apps/api/package.json'));
const realCore = requireFromHere(join(tauriApiDir, 'core.cjs'));
const realEvent = requireFromHere(join(tauriApiDir, 'event.cjs'));
const useRealTauriModules = () => {
  mock.module('@tauri-apps/api/core', () => realCore);
  mock.module('@tauri-apps/api/event', () => realEvent);
};
const SAVED_MODEL = 'qwen3.5:4b';

type Listener = { event: string; eventId: number; handlerId: number };
const listeners: Listener[] = [];
const unlistenedIds: number[] = [];
const callbacks = new Map<number, (eventData: unknown) => void>();
let nextCallbackId = 1;
let nextEventId = 1;

const fakePage = {
  __TAURI_INTERNALS__: {
    transformCallback: (cb: (eventData: unknown) => void) => {
      const id = nextCallbackId++;
      callbacks.set(id, cb);
      return id;
    },
    unregisterCallback: (id: number) => { callbacks.delete(id); },
    invoke: async (command: string, args: any) => {
      switch (command) {
        case 'plugin:event|listen': {
          const eventId = nextEventId++;
          listeners.push({ event: args.event, eventId, handlerId: args.handler });
          return eventId;
        }
        case 'plugin:event|unlisten':
          unlistenedIds.push(args.eventId);
          return null;
        case 'get_onboarding_status':
          return {
            version: '1.0',
            completed: true,
            current_step: 4,
            model_status: { parakeet: 'downloaded', summary: 'not_downloaded', selected_summary_model: SAVED_MODEL },
            last_updated: '2026-12-03T00:00:00Z',
          };
        case 'check_first_launch':
          return false;
        default:
          return null;
      }
    },
  },
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
};

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
beforeEach(() => {
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: fakePage });
  useRealTauriModules();
});
afterAll(() => {
  if (originalWindowDescriptor) Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
  else Reflect.deleteProperty(globalThis, 'window');
  useRealTauriModules();
});

useRealTauriModules();
const { OnboardingProvider, useOnboarding } = await import('../../src/contexts/OnboardingContext');

test('summary download listener subscribes once and follows the selected model as it changes', async () => {
  let onboarding: ReturnType<typeof useOnboarding>;
  function Probe() {
    onboarding = useOnboarding();
    return null;
  }

  let view: ReactTestRenderer;
  await act(async () => { view = create(<OnboardingProvider><Probe /></OnboardingProvider>); });
  await act(async () => {});
  await act(async () => {});

  // The selected model changes after mount (saved model loads at startup, user picks another).
  // Previously each change tore down and re-created the listener; now it subscribes once.
  await act(async () => { onboarding!.setSelectedSummaryModel('first-model'); });
  await act(async () => { onboarding!.setSelectedSummaryModel(SAVED_MODEL); });
  expect(onboarding!.selectedSummaryModel).toBe(SAVED_MODEL);

  const progressListeners = listeners.filter(l => l.event === 'builtin-ai-download-progress');
  expect(progressListeners).toHaveLength(1);
  const progress = progressListeners[0];
  expect(unlistenedIds).not.toContain(progress.eventId);

  const emit = (payload: any) => act(async () => {
    callbacks.get(progress.handlerId)!({ event: 'builtin-ai-download-progress', id: progress.eventId, payload });
  });

  // Progress for a model that is no longer selected is ignored.
  const progressBefore = onboarding!.summaryModelProgress;
  await emit({ model: 'first-model', progress: 90, status: 'downloading' });
  expect(onboarding!.summaryModelProgress).toBe(progressBefore);

  // Progress for the currently selected model is applied.
  await emit({ model: SAVED_MODEL, progress: 40, downloaded_mb: 400, total_mb: 1000, speed_mbps: 12, status: 'downloading' });
  expect(onboarding!.summaryModelProgress).toBe(40);
  expect(onboarding!.summaryModelProgressInfo.downloadedMb).toBe(400);

  await emit({ model: SAVED_MODEL, progress: 100, status: 'completed' });
  expect(onboarding!.summaryModelDownloaded).toBe(true);

  await act(async () => { view!.unmount(); });
  await act(async () => {});
  expect(unlistenedIds.filter(id => id === progress.eventId)).toHaveLength(1);
});
