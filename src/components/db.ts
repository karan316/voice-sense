
import localforage from "localforage";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SpeechSegment {
  id: string;
  timestamp: number;      // Unix ms — used as the sort key
  sampleRate: number;     // Hz of the captured audio (e.g. 16000)
  pcm: Float32Array;      // Raw mono PCM samples
  durationMs: number;     // Computed: (pcm.length / sampleRate) * 1000
}

// ─── Store Instance ──────────────────────────────────────────────────────────

const store = localforage.createInstance({
  name: "VoiceSense",
  storeName: "speech_segments",
  description: "Persisted VAD speech segments for crash recovery",
});


/** Persist a single speech segment immediately after VAD fires onSpeechEnd. */
export async function saveSegment(segment: SpeechSegment): Promise<void> {
  const key = `segment:${segment.timestamp}`;
  // localforage cannot natively serialize Float32Array across all drivers,
  // so we convert to a plain Array for safe round-trip storage.
  await store.setItem(key, {
    ...segment,
    pcm: Array.from(segment.pcm),
  });
}

/** Load every saved segment, sorted chronologically. */
export async function loadAllSegments(): Promise<SpeechSegment[]> {
  const segments: SpeechSegment[] = [];

  await store.iterate<Record<string, unknown>, void>((raw) => {
    segments.push({
      ...(raw as Omit<SpeechSegment, "pcm">),
      // Re-hydrate the plain Array back into a typed Float32Array
      pcm: new Float32Array(raw.pcm as number[]),
    } as SpeechSegment);
  });

  return segments.sort((a, b) => a.timestamp - b.timestamp);
}

/** Count segments without loading PCM data (cheap UI check). */
export async function countSegments(): Promise<number> {
  return store.length();
}

export async function clearAllSegments(): Promise<void> {
  await store.clear();
}

/**
 * Merge all segments in chronological order and encode as a 16-bit mono WAV.
 *
 * The merged output preserves each segment at its native sample rate.
 * All segments MUST share the same sample rate (guaranteed because we use a
 * single AudioContext throughout the session).
 */
export function encodeWav(segments: SpeechSegment[]): Blob {
  if (segments.length === 0) throw new Error("No segments to encode.");

  const sampleRate = segments[0].sampleRate;
  const totalSamples = segments.reduce((acc, s) => acc + s.pcm.length, 0);

  // Interleave all segment PCM into one contiguous Float32Array
  const merged = new Float32Array(totalSamples);
  let offset = 0;
  for (const seg of segments) {
    merged.set(seg.pcm, offset);
    offset += seg.pcm.length;
  }

  // Convert Float32 [-1, 1] → Int16 PCM
  const int16 = float32ToInt16(merged);

  // Build WAV container
  const dataBytes = int16.buffer.byteLength;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeString = (off: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);        // PCM sub-chunk size
  view.setUint16(20, 1, true);         // PCM format
  view.setUint16(22, 1, true);         // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true);         // Block align
  view.setUint16(34, 16, true);        // Bits per sample
  writeString(36, "data");
  view.setUint32(40, dataBytes, true);

  // Copy int16 samples
  new Int16Array(buffer, 44).set(int16);

  return new Blob([buffer], { type: "audio/wav" });
}

function float32ToInt16(float32: Float32Array): Int16Array {
  const int16 = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const clamped = Math.max(-1, Math.min(1, float32[i]));
    int16[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return int16;
}
