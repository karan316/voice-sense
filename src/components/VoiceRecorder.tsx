
/**
 *
 * Acoustic tuning:
 *   positiveSpeechThreshold: 0.85  (high sensitivity, filters background noise)
 *   preSpeechPadFrames: ~25        (≈500 ms pre-roll @ 20 ms/frame)
 *   redemptionFrames:   ~75        (≈1500 ms post-speech hold)
 */

import { useMicVAD } from "@ricky0123/vad-react";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  clearAllSegments,
  countSegments,
  encodeWav,
  loadAllSegments,
  saveSegment,
  type SpeechSegment,
} from "./db";


const SAMPLE_RATE = 16_000; // VAD native rate
const VAD_THRESHOLD = 0.85;
const PRE_SPEECH_PAD_MS = 500; // 500 ms pre-roll
const REDEMPTION_MS = 1500; // 1500 ms post-speech hold

// ─── State Machine ───────────────────────────────────────────────────────────

type AppStatus =
  | "idle" // First load, no session
  | "recovering" // Segments found in IndexedDB on mount
  | "recording" // VAD actively running
  | "paused" // Page hidden / manually paused
  | "finalizing" // Merging + encoding WAV
  | "done"; // WAV downloaded

interface AppState {
  status: AppStatus;
  segmentCount: number;
  wallMs: number; // Elapsed real time in ms
  audioMs: number; // Total captured speech in ms
  vadProb: number; // Latest VAD probability [0, 1]
  isSpeaking: boolean;
  log: string[]; // Debug event log (last N entries)
  error: string | null;
}

type Action =
  | { type: "START" }
  | { type: "PAUSE" }
  | { type: "RESUME" }
  | { type: "SPEECH_START" }
  | { type: "SPEECH_END"; durationMs: number }
  | { type: "VAD_PROB"; prob: number }
  | { type: "TICK"; wallMs: number }
  | { type: "SEGMENT_SAVED"; count: number }
  | { type: "RECOVER_FOUND"; count: number }
  | { type: "FINALIZING" }
  | { type: "DONE" }
  | { type: "CLEAR" }
  | { type: "ERROR"; msg: string }
  | { type: "LOG"; msg: string };

function addLog(logs: string[], msg: string): string[] {
  const ts = new Date().toLocaleTimeString("en-US", { hour12: false });
  return [`[${ts}] ${msg}`, ...logs].slice(0, 40);
}

function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "START":
      return {
        ...state,
        status: "recording",
        error: null,
        log: addLog(state.log, "Session started"),
      };
    case "PAUSE":
      return {
        ...state,
        status: "paused",
        log: addLog(state.log, "Recording paused — app backgrounded"),
      };
    case "RESUME":
      return {
        ...state,
        status: "recording",
        log: addLog(state.log, "Recording resumed"),
      };
    case "SPEECH_START":
      return {
        ...state,
        isSpeaking: true,
        log: addLog(state.log, "▶ Speech detected"),
      };
    case "SPEECH_END":
      return {
        ...state,
        isSpeaking: false,
        audioMs: state.audioMs + action.durationMs,
        log: addLog(
          state.log,
          `■ Speech ended (${(action.durationMs / 1000).toFixed(2)}s)`,
        ),
      };
    case "VAD_PROB":
      return { ...state, vadProb: action.prob };
    case "TICK":
      return { ...state, wallMs: action.wallMs };
    case "SEGMENT_SAVED":
      return { ...state, segmentCount: action.count };
    case "RECOVER_FOUND":
      return {
        ...state,
        status: "recovering",
        segmentCount: action.count,
        log: addLog(
          state.log,
          `⚠ Recovered ${action.count} segments from disk`,
        ),
      };
    case "FINALIZING":
      return {
        ...state,
        status: "finalizing",
        log: addLog(state.log, "Finalizing WAV…"),
      };
    case "DONE":
      return {
        ...state,
        status: "done",
        log: addLog(state.log, "✓ WAV exported & segments cleared"),
      };
    case "CLEAR":
      return {
        ...state,
        status: "idle",
        segmentCount: 0,
        wallMs: 0,
        audioMs: 0,
        vadProb: 0,
        isSpeaking: false,
        log: addLog(state.log, "Session cleared"),
      };
    case "ERROR":
      return {
        ...state,
        error: action.msg,
        log: addLog(state.log, `✗ Error: ${action.msg}`),
      };
    case "LOG":
      return { ...state, log: addLog(state.log, action.msg) };
    default:
      return state;
  }
}

const initialState: AppState = {
  status: "idle",
  segmentCount: 0,
  wallMs: 0,
  audioMs: 0,
  vadProb: 0,
  isSpeaking: false,
  log: [],
  error: null,
};


function fmtTime(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}


/** The animated waveform / VAD probability bar */
function VadMeter({ prob, isSpeaking }: { prob: number; isSpeaking: boolean }) {
  const pct = Math.round(prob * 100);
  const aboveThreshold = prob >= 0.8;

  return (
    <div className='vad-meter-wrapper'>
      <div className='vad-label-row'>
        <span className='vad-label'>VAD PROBABILITY</span>
        <span
          className={`vad-value ${aboveThreshold ? "vad-value--active" : ""}`}>
          {pct.toString().padStart(3, "0")}%
        </span>
      </div>
      <div className='vad-track'>
        <div
          className={`vad-fill ${aboveThreshold ? "vad-fill--speech" : "vad-fill--noise"}`}
          style={{ width: `${pct}%` }}
        />
        {/* Threshold marker */}
        <div className='vad-threshold-line' style={{ left: "80%" }} />
      </div>
      <div className='vad-threshold-label'>THRESHOLD 80%</div>

      {/* LED indicator */}
      <div className={`led-row`}>
        <div className={`led ${isSpeaking ? "led--speech" : "led--idle"}`} />
        <span className={`led-text ${isSpeaking ? "led-text--speech" : ""}`}>
          {isSpeaking ? "SPEECH DETECTED" : "MONITORING"}
        </span>
      </div>
    </div>
  );
}

/** Dual timer display */
function Timers({ wallMs, audioMs }: { wallMs: number; audioMs: number }) {
  const savings = wallMs > 0 ? Math.round(100 - (audioMs / wallMs) * 100) : 0;

  return (
    <div className='timers-grid'>
      <div className='timer-cell'>
        <div className='timer-sublabel'>WALL TIME</div>
        <div className='timer-value timer-value--wall'>{fmtTime(wallMs)}</div>
      </div>
      <div className='timer-divider' />
      <div className='timer-cell'>
        <div className='timer-sublabel'>AUDIO CAPTURED</div>
        <div className='timer-value timer-value--audio'>{fmtTime(audioMs)}</div>
      </div>
      <div className='timer-cell timer-cell--savings'>
        <div className='timer-sublabel'>NOISE STRIPPED</div>
        <div className='timer-value timer-value--savings'>{savings}%</div>
      </div>
    </div>
  );
}


export default function VoiceRecorder() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [vadEnabled, setVadEnabled] = useState(false);

  // Refs hold mutable state that must NOT trigger re-renders on write
  const segmentBufferRef = useRef<Float32Array[]>([]); // Current in-flight speech
  const speechStartRef = useRef<number>(0); // Timestamp for duration calc
  const wallStartRef = useRef<number>(0); // Wall clock start
  const wallTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // ── Crash Recovery: scan IndexedDB on mount
  useEffect(() => {
    (async () => {
      const count = await countSegments();
      if (count > 0) {
        dispatch({ type: "RECOVER_FOUND", count });
      }
    })();
  }, []);

  // ── Page Visibility API: pause on background 
  useEffect(() => {
    const onVisibilityChange = () => {
      if (
        document.visibilityState === "hidden" &&
        state.status === "recording"
      ) {
        dispatch({ type: "PAUSE" });
      } else if (
        document.visibilityState === "visible" &&
        state.status === "paused"
      ) {
        dispatch({ type: "RESUME" });
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [state.status]);

  // ── Wall-clock ticker 
  const startWallTimer = useCallback(() => {
    wallStartRef.current = Date.now() - state.wallMs;
    wallTimerRef.current = setInterval(() => {
      dispatch({ type: "TICK", wallMs: Date.now() - wallStartRef.current });
    }, 500);
  }, [state.wallMs]);

  const stopWallTimer = useCallback(() => {
    if (wallTimerRef.current) {
      clearInterval(wallTimerRef.current);
      wallTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (state.status === "recording") startWallTimer();
    else stopWallTimer();
    return stopWallTimer;
  }, [state.status]);

  // ── VAD setup (hook must always be called, enabled flag gates it) 
  const vad = useMicVAD({
    startOnLoad: false, // iOS: never auto-start
    positiveSpeechThreshold: VAD_THRESHOLD,
    negativeSpeechThreshold: VAD_THRESHOLD - 0.15,
    preSpeechPadMs: PRE_SPEECH_PAD_MS,
    redemptionMs: REDEMPTION_MS,
    onnxWASMBasePath:
      "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/",
    baseAssetPath:
      "https://cdn.jsdelivr.net/npm/@ricky0123/vad-web@0.0.27/dist/",
    onSpeechStart: () => {
      speechStartRef.current = Date.now();
      segmentBufferRef.current = [];
      dispatch({ type: "SPEECH_START" });
    },

    onFrameProcessed: (probs) => {
      dispatch({ type: "VAD_PROB", prob: probs.isSpeech });
    },

    onSpeechEnd: async (rawAudio: Float32Array) => {
      const durationMs = Date.now() - speechStartRef.current;

      // Build segment
      const segment: SpeechSegment = {
        id: `seg_${Date.now()}`,
        timestamp: Date.now(),
        sampleRate: SAMPLE_RATE,
        pcm: rawAudio,
        durationMs,
      };

      // Persist immediately
      try {
        await saveSegment(segment);
        const count = await countSegments();
        dispatch({ type: "SEGMENT_SAVED", count });
      } catch (e) {
        dispatch({
          type: "ERROR",
          msg: `IndexedDB write failed: ${(e as Error).message}`,
        });
      }

      dispatch({ type: "SPEECH_END", durationMs });
    },

    onVADMisfire: () => {
      dispatch({
        type: "LOG",
        msg: "VAD misfire (below threshold) — discarded",
      });
    },
  });

  // ── Start (must be inside a click handler for iOS AudioContext unlock) 
  const handleStart = useCallback(async () => {
    dispatch({ type: "START" });
    setVadEnabled(true);
    vad.start();
  }, [vad]);

  // ── Finalize pipeline 
  const handleFinalize = useCallback(async () => {
    dispatch({ type: "FINALIZING" });
    vad.pause();

    try {
      const segments = await loadAllSegments();
      if (segments.length === 0) {
        dispatch({ type: "ERROR", msg: "No segments found to export." });
        return;
      }
      const wav = encodeWav(segments);
      const filename = `voice-session-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.wav`;
      downloadBlob(wav, filename);

      await clearAllSegments();
      dispatch({ type: "DONE" });
    } catch (e) {
      dispatch({ type: "ERROR", msg: (e as Error).message });
    }
  }, [vad]);

  const handleClear = useCallback(async () => {
    vad.pause();
    setVadEnabled(false);
    await clearAllSegments();
    dispatch({ type: "CLEAR" });
  }, [vad]);

  const {
    status,
    segmentCount,
    wallMs,
    audioMs,
    vadProb,
    isSpeaking,
    log,
    error,
  } = state;
  const isActive = status === "recording";
  const canFinalize = segmentCount > 0 && status !== "finalizing";

  return (
    <>
      <div className='ir-root'>
        <header className='ir-header'>
          <div className='ir-logo-mark'>▣</div>
          <div className='ir-header-text'>
            <h1 className='ir-title'>VOICE SENSE</h1>
            <p className='ir-subtitle'>
              VOICE-ACTIVATED SPEECH CAPTURE
            </p>
          </div>
          <div className={`ir-status-badge ir-status-badge--${status}`}>
            {status.toUpperCase()}
          </div>
        </header>

        {status === "recovering" && (
          <div className='recovery-banner'>
            <span className='recovery-icon'>⚠</span>
            <span>
              <strong>{segmentCount} SEGMENTS</strong> recovered from previous
              session.
            </span>
            <div className='recovery-actions'>
              <button className='btn btn--amber' onClick={handleFinalize}>
                EXPORT RECOVERED
              </button>
              <button className='btn btn--ghost' onClick={handleClear}>
                DISCARD
              </button>
            </div>
          </div>
        )}

        <div className='ir-grid'>
          <section className='ir-panel ir-panel--meters'>
            <div className='panel-label'>LIVE SIGNAL</div>
            <VadMeter prob={vadProb} isSpeaking={isSpeaking} />

            <div className='divider' />

            <Timers wallMs={wallMs} audioMs={audioMs} />

            <div className='divider' />

            <div className='seg-counter'>
              <span className='seg-counter-num'>
                {String(segmentCount).padStart(4, "0")}
              </span>
              <span className='seg-counter-label'>
                SPEECH CHUNKS SAVED TO DISK
              </span>
            </div>
          </section>

          <section className='ir-panel ir-panel--controls'>
            <div className='panel-label'>CONTROLS</div>

            <div className='controls-grid'>
              {status === "idle" || status === "recovering" ? (
                <button className='btn btn--start' onClick={handleStart}>
                  <span className='btn-icon'>◉</span> START SESSION
                </button>
              ) : status === "paused" ? (
                <div className='paused-notice'>
                  <span>⏸</span> APP BACKGROUNDED
                  <br />
                  <small>Return to resume recording</small>
                </div>
              ) : (
                <button className='btn btn--stop' onClick={handleClear}>
                  <span className='btn-icon'>◼</span> STOP & CLEAR
                </button>
              )}

              <button
                className='btn btn--finalize'
                disabled={!canFinalize}
                onClick={handleFinalize}>
                <span className='btn-icon'>⬇</span>
                {status === "finalizing"
                  ? "ENCODING…"
                  : "FINALIZE & EXPORT WAV"}
              </button>
            </div>

            <div className='config-table'>
              <div className='panel-label' style={{ marginBottom: "0.5rem" }}>
                VAD CONFIG
              </div>
              {[
                ["THRESHOLD", `${(VAD_THRESHOLD * 100).toFixed(0)}%`],
                ["PRE-ROLL", `${PRE_SPEECH_PAD_MS} ms`],
                ["HOLD-OFF", `${REDEMPTION_MS} ms`],
                ["SAMPLE RATE", `${SAMPLE_RATE / 1000} kHz`],
              ].map(([k, v]) => (
                <div className='config-row' key={k}>
                  <span className='config-key'>{k}</span>
                  <span className='config-val'>{v}</span>
                </div>
              ))}
            </div>

            {error && <div className='error-banner'>✗ {error}</div>}

            <div
              className='panel-label'
              style={{ marginTop: "auto", marginBottom: "0.5rem" }}>
              EVENT LOG
            </div>
            <div className='event-log'>
              {log.length === 0 ? (
                <span className='log-empty'>Waiting for activity…</span>
              ) : (
                log.map((entry, i) => (
                  <div className='log-entry' key={i}>
                    {entry}
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      </div>
    </>
  );
}