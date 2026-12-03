<!-- Research date: 2026-12-03. Sources cited inline; items marked UNVERIFIED were not confirmed. -->

# RVT Jotbox: Wispr Flow, Time Limits and Speaker Plan

## 1) Can Wispr Flow be integrated?

**No. It cannot be the transcription engine.** Three reasons:

- **No usable API.** Wispr's developer API is invite-only for approved partners (https://api-docs.wisprflow.ai/quickstart). An unofficial SDK exists (https://github.com/ThisisShashwat/wisprflow-sdk), but it was built by reverse engineering. Wispr's Terms (Aug 19, 2026, §3A) ban reverse engineering and any access outside publicly supported interfaces (https://wisprflow.ai/terms).
- **It can't take recorded audio or system audio.** Flow only transcribes live speech from your microphone. It cannot import audio files on any plan (https://docs.wisprflow.ai/articles/7689167034-can-i-upload-audio-files-to-wispr-flow-for-transcription).
- **Nothing on your Mac can be hooked into.** Version 1.6.1689 is installed. It has no AppleScript support, no command-line tool and no local network port. Its `wispr-flow://` links only start or stop dictation, and nothing returns text to another app. Source: read-only inspection of `/Applications/Wispr Flow.app` (Info.plist, `lsof`).

**Wispr's meeting recorder ("Notetaker") is not an option either.** It does label speakers and lets you rename them, but it competes with Jotbox rather than plugging into it. It is also switched off for your account by your organization: `notetaker_org_disabled`, disabled 2026-09-09, in `~/Library/Application Support/Wispr Flow/config.json`.

**What does work:** Flow types into whatever text box has focus. You can dictate meeting notes, speaker names or summary edits straight into Jotbox today, with no code changes.

## 2) Time limits

**Wispr Flow**
- Desktop dictation stops after 20 minutes per session. You can't change this, and it warns you at 19 minutes (https://docs.wisprflow.ai/articles/4841123325-longer-dictation-sessions-now-up-to-20-minutes).
- Notetaker allows up to 3 hours, which really stops at about 2 h 58 min. It doesn't apply to you because it's disabled (https://docs.wisprflow.ai/articles/9319084321-notetaker-settings-explained-beta).
- **Takeaway:** Flow alone can't capture an hour-long meeting.

**RVT Jotbox**
- **There is no maximum recording length** (codebase search found none).
- After you press Stop, the app waits **up to 10 minutes** for transcription to finish (`frontend/src-tauri/src/audio/recording_commands.rs:991-992`).
- Saving the audio file is capped at **5 minutes** (`recording_commands.rs:1224-1225`).
- The screen waits **60 seconds** for transcription status (`frontend/src/hooks/useRecordingStop.ts:152`).
- Live transcription runs on **one worker with no limit on its backlog** (`frontend/src-tauri/src/audio/transcription/worker.rs:202-203`).

**What this means for an hour-long meeting:**
- **Recording is safe.** Audio is saved in 30-second chunks and joined into `audio.mp4`.
- **The live transcript can lose its ending.** If your Mac transcribes slower than real time, the backlog grows. Anything still waiting after the 10-minute cutoff is dropped from the live transcript.
- **You can recover it.** Re-transcribing from the saved file is already supported (`retranscription.rs:142-145`).
- **UNVERIFIED:** whether this cutoff actually happens on your Mac. A one-off 60–90 minute test would answer it.

## 3) Recommended approach: speaker separation and naming

**Key fact from the code:**
- Microphone and system audio are recorded as separate streams, then mixed into one track before transcription (`pipeline.rs:1130-1178`).
- After mixing, every chunk is labelled as microphone (`pipeline.rs:1152,1174`).
- The database already has an unused `speaker` column (`migrations/20251110000001_add_speaker_field.sql`).
- Speaker identification is a paid feature in upstream Meetily and is not in this open-source code (README; `frontend/src/app/feedback/page.tsx:36`).

**Phase 1: "Me vs Others" (Size: M)**
- **Scope:** Detect speech on the mic and system streams separately, before they are mixed. Save `mic` or `system` in each transcript line and show a "Me" / "Others" tag. This follows the approach in upstream PR #661 and issue #642.
- **Files:**
  - `audio/pipeline.rs`, `transcription/worker.rs`
  - `database/repositories/transcript.rs`, `retranscription.rs`, `import.rs`
  - `src/types/index.ts`, `VirtualizedTranscriptView.tsx`
- **Risks:**
  - Sound from your speakers leaking into the mic can be tagged as "Me". Echo removal (PR #853) or headphones avoids this.
  - Only the mixed audio is saved, so re-transcribing an old meeting can't recover the split unless the separate tracks are also saved (issue #241).

**Phase 2: count speakers locally after the meeting (Size: L)**
- **Scope:** Add an "Identify speakers" step that runs **speakrs** on the saved audio. speakrs is written in Rust, Apache-2.0 licensed, and uses Apple's CoreML, so it doesn't clash with the ONNX Runtime the app already uses (https://github.com/avencera/speakrs). Each line is labelled Speaker 1…N. You can optionally set the number of speakers. The upstream maintainer called this approach "promising" (issue #230).
- **Fallback:** sherpa-onnx.
- **Files:** `retranscription.rs`, `Cargo.toml`, a new `audio/diarization/` module, the transcript screen.
- **Risks:**
  - Models download on first use and need CC-BY-4.0 attribution. Their sizes are UNVERIFIED.
  - Accuracy drops when people talk over each other.
  - The new dependency adds build risk.

**Phase 3: name speakers and remember them (Size: M)**
- **Scope:** Click a speaker tag to rename it, for example Speaker 2 → a person's name.
  - Names are stored in a new `meeting_speakers` table in the database, not in browser storage.
  - Names carry into exports and into the transcript sent to Ollama or Claude for summaries.
  - Optional later step: remember voices across meetings (PR #511 shows how).
- **Files:** a new migration, `database/repositories/`, transcript UI components, summary prompt building.
- **Risks:** Names need to update correctly in summaries already created, and matching past voices raises privacy questions.

## 4) Decisions needed from you

1. **Local only, or allow cloud?** Local keeps audio on the Mac. Cloud services with speaker labels cost roughly $0.20–0.26 per hour (UNVERIFIED) and send audio off the device.
2. **Ask IT to re-enable Wispr Notetaker?** Only worth it if you'd use Wispr instead of Jotbox for meetings. It sends audio to Wispr's cloud.
3. **Save the mic and system tracks as separate files?** This uses more disk space but lets Phase 1 work on old meetings too.
4. **Fixed speaker count, or let the app guess?** Should you be able to enter the number of speakers per meeting?
5. **Remember voices across meetings?** Phase 3 can work with or without it.
6. **Run a 90-minute test recording first?** It would show whether the 10-minute cutoff affects your Mac.
