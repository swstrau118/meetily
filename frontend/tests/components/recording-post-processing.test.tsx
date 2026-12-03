import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

// Load originals before mocking, then load the provider after its boundaries are mocked.
const originals = await Promise.all([
  '@tauri-apps/api/event',
  '../../src/hooks/useRecordingStop',
].map(async path => [path, { ...await import(path) }] as const));
afterAll(() => { for (const [path, exports] of originals) mock.module(path, () => exports); });

type Handler = (event: { payload: boolean }) => void;
type Registration = { event: string; handler: Handler; resolve: () => void; unlisten: ReturnType<typeof mock> };

let registrations: Registration[] = [];
let autoResolve = true;

mock.module('@tauri-apps/api/event', () => ({
  listen: (event: string, handler: Handler) => new Promise((resolve) => {
    const unlisten = mock(() => {});
    const registration: Registration = { event, handler, unlisten, resolve: () => resolve(unlisten) };
    registrations.push(registration);
    if (autoResolve) registration.resolve();
  }),
}));

let currentHandleRecordingStop = mock((_callApi?: boolean) => {});
mock.module('../../src/hooks/useRecordingStop', () => ({
  useRecordingStop: () => ({ handleRecordingStop: currentHandleRecordingStop }),
}));

const { RecordingPostProcessingProvider } = await import('../../src/contexts/RecordingPostProcessingProvider');

const stopListeners = () => registrations.filter(r => r.event === 'recording-stop-complete');

beforeEach(() => {
  registrations = [];
  autoResolve = true;
  currentHandleRecordingStop = mock((_callApi?: boolean) => {});
});

test('registers the recording-stop-complete listener once across re-renders', async () => {
  let view: ReactTestRenderer;
  await act(async () => { view = create(<RecordingPostProcessingProvider><span /></RecordingPostProcessingProvider>); });
  for (let i = 0; i < 5; i++) {
    currentHandleRecordingStop = mock((_callApi?: boolean) => {});
    await act(async () => { view!.update(<RecordingPostProcessingProvider><span key={i} /></RecordingPostProcessingProvider>); });
  }
  expect(stopListeners()).toHaveLength(1);
  expect(stopListeners()[0].unlisten).not.toHaveBeenCalled();

  await act(async () => { view!.unmount(); });
  expect(stopListeners()[0].unlisten).toHaveBeenCalledTimes(1);
});

test('the event runs the latest stop handler, exactly once', async () => {
  const firstHandler = currentHandleRecordingStop;
  let view: ReactTestRenderer;
  await act(async () => { view = create(<RecordingPostProcessingProvider><span /></RecordingPostProcessingProvider>); });

  const latestHandler = mock((_callApi?: boolean) => {});
  currentHandleRecordingStop = latestHandler;
  await act(async () => { view!.update(<RecordingPostProcessingProvider><span key="next" /></RecordingPostProcessingProvider>); });

  await act(async () => { stopListeners()[0].handler({ payload: true }); });
  expect(latestHandler).toHaveBeenCalledTimes(1);
  expect(latestHandler).toHaveBeenCalledWith(true);
  expect(firstHandler).not.toHaveBeenCalled();

  await act(async () => { view!.unmount(); });
});

test('unmounting before the listener is registered removes it once registration completes', async () => {
  autoResolve = false;
  let view: ReactTestRenderer;
  await act(async () => { view = create(<RecordingPostProcessingProvider><span /></RecordingPostProcessingProvider>); });
  expect(stopListeners()).toHaveLength(1);

  await act(async () => { view!.unmount(); });
  expect(stopListeners()[0].unlisten).not.toHaveBeenCalled();

  await act(async () => { stopListeners()[0].resolve(); });
  expect(stopListeners()[0].unlisten).toHaveBeenCalledTimes(1);
});
