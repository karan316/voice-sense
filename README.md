# Voice Sense

A general-purpose, voice-activated audio recorder powered by Voice Activity Detection (VAD). Records only when speech is detected, automatically filtering out silence and background noise. Exports clean, speech-only audio as a 16-bit mono WAV file.

## Features

- **Voice Activity Detection** — It detects speech in real time; silence and noise are discarded
- **Crash-safe persistence** — Speech segments are saved to IndexedDB immediately; an interrupted session can be recovered on next load
- **Clean WAV export** — All detected speech segments are merged and exported as a single 16-bit mono WAV at 16 kHz
- **Background pause** — Recording automatically pauses when the tab/app is backgrounded and resumes on return
- **iOS Safari compatible** — AudioContext unlocked via user gesture; no auto-start

## Getting Started

```bash
pnpm install
pnpm dev
```

## Building for Production

```bash
pnpm build
```

## How It Works

1. Click **START SESSION** to initialise the microphone and VAD engine
2. Speak — the VAD meter shows real-time speech probability; segments are saved to disk as you talk
3. Click **FINALIZE & EXPORT WAV** to merge all segments and download the WAV file
4. The session is cleared automatically after a successful export
