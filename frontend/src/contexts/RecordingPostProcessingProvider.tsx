'use client';

import React, { useEffect, useRef } from 'react';
import { listen } from '@tauri-apps/api/event';
import { useRecordingStop } from '@/hooks/useRecordingStop';

// No-op setters: the global RecordingStateContext already handles state updates.
// Module-level so their identity is stable across renders.
const noopSetIsRecording = (_value: boolean) => { };
const noopSetIsRecordingDisabled = (_value: boolean) => { };

/**
 * RecordingPostProcessingProvider
 *
 * This provider handles post-processing when recording stops from any source:
 * - Tray menu stop
 * - Global keyboard shortcut
 * - Overlay stop button
 * - Main UI stop button
 *
 * It listens for the 'recording-stop-complete' event from Rust backend
 * and triggers the full post-processing flow (save to database, navigate, analytics)
 * regardless of which page the user is currently on.
 */
export function RecordingPostProcessingProvider({ children }: { children: React.ReactNode }) {
  const {
    handleRecordingStop,
  } = useRecordingStop(noopSetIsRecording, noopSetIsRecordingDisabled);

  // Always call the latest handler without re-subscribing on every render.
  const handleRecordingStopRef = useRef(handleRecordingStop);
  useEffect(() => {
    handleRecordingStopRef.current = handleRecordingStop;
  }, [handleRecordingStop]);

  // Register the listener exactly once for the provider's lifetime.
  useEffect(() => {
    let cancelled = false;
    let unlistenFn: (() => void) | undefined;

    listen<boolean>('recording-stop-complete', (event) => {
      console.log('[RecordingPostProcessing] Received recording-stop-complete event:', event.payload);

      // Call the post-processing handler
      // event.payload is the callApi boolean (true for normal stops)
      handleRecordingStopRef.current(event.payload);
    })
      .then((fn) => {
        if (cancelled) {
          // Unmounted before registration finished: remove it so no stray listener survives.
          fn();
          return;
        }
        unlistenFn = fn;
        console.log('[RecordingPostProcessing] Event listener set up successfully');
      })
      .catch((error) => {
        console.error('[RecordingPostProcessing] Failed to set up event listener:', error);
      });

    return () => {
      cancelled = true;
      if (unlistenFn) {
        console.log('[RecordingPostProcessing] Cleaning up event listener');
        unlistenFn();
        unlistenFn = undefined;
      }
    };
  }, []);

  return <>{children}</>;
}
