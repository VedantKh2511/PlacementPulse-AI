"use client";

/**
 * Real-time Voice Mock Interview Studio (`/interview`).
 *
 * Key architecture:
 * - Audio-only mic capture via `getUserMedia({ audio: ... })` resampled to 16 kHz Int16 mono PCM
 *   (100 ms / 1,600-sample chunks) via `StreamingPcm16Resampler` and streamed over `WS /ws/interview`.
 * - Downstream 24 kHz Int16 mono PCM scheduled seamlessly on a playback `AudioContext` queue;
 *   immediately flushed on `interrupted` signals for low-latency barge-in.
 * - Manual Turn Mode (default ON) uses explicit `activity_start`/`activity_end` (Spacebar shortcut);
 *   Auto VAD mode falls back to server-side endpointing + `audio_stream_end`.
 * - Unnumbered free-choice topic tabs let candidates start directly on or switch freely between
 *   Resume Deep-Dive, Technical & Aptitude, Live Coding (with Monaco problem sync), and HR & Behavioral.
 * - Gracefully handles upstream inactivity closes (`session_paused` + `resumption_handle`).
 * - Syncs transcript & `code_snapshots` to `sessionStorage` so `End Interview` hands off to `/results`.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  AudioLines,
  BrainCircuit,
  ChevronDown,
  ChevronUp,
  CircleUserRound,
  Code2,
  Loader2,
  MessageSquareText,
  Mic,
  MicOff,
  PhoneCall,
  PhoneOff,
  Radio,
  Send,
  Sparkles,
  Volume2,
} from "lucide-react";
import {
  AgentStateDrawer,
  AgentStatePanelBody,
  type AgentLiveStatus,
  type RecordedCodeSnapshot,
} from "@/components/AgentStateDrawer";
import {
  LiveCodingArena,
  type CodingLanguage,
  type CodingProblem,
} from "@/components/LiveCodingArena";
import codingProblemsData from "@/data/codingProblems.json";
import {
  computeRms,
  getWebSocketUrl,
  int16PcmToFloat32,
  StreamingPcm16Resampler,
} from "@/lib/audio";
import type { FitAnalysis } from "@/lib/sessions";

type RoundId =
  | "Resume Deep-Dive"
  | "Technical & Aptitude"
  | "Live Coding"
  | "HR & Behavioral";

const INTERVIEW_ROUNDS: ReadonlyArray<{
  id: RoundId;
  deskLabel: string;
  short: string;
}> = [
  { id: "Resume Deep-Dive", deskLabel: "Resume Deep-Dive", short: "Resume" },
  {
    id: "Technical & Aptitude",
    deskLabel: "Technical & Aptitude",
    short: "Technical",
  },
  { id: "Live Coding", deskLabel: "Live Coding", short: "Live Coding" },
  { id: "HR & Behavioral", deskLabel: "HR & Behavioral", short: "HR" },
];

const CODING_PROBLEMS = codingProblemsData as CodingProblem[];

const BACKEND_URL =
  process.env.NEXT_PUBLIC_BACKEND_URL?.replace(/\/$/, "") ||
  "http://localhost:8000";

type ConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "paused"
  | "ended"
  | "error";
type VisualMode = "waveform" | "avatar";
type MobileTab = "session" | "code" | "transcript" | "agent";

interface StoredBlueprint {
  analysis: FitAnalysis;
  resumeFilename?: string;
  jobDescription?: string;
  sessionId?: string | null;
}

interface TranscriptEntry {
  id: string;
  speaker: "arjun" | "user" | "system";
  text: string;
  round: RoundId;
  timestamp: string;
  finalized: boolean;
  interim?: boolean;
  interrupted?: boolean;
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function getTimeLabel(): string {
  return new Date().toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Reactive 40-bar canvas waveform synced to Arjun's playback AnalyserNode (teal/emerald)
 * and the candidate's microphone RMS level (indigo/violet). Supports Light and Dark themes live.
 */
function AudioWaveformCanvas({
  aiLevelRef,
  userLevelRef,
  status,
  isMuted,
  compact = false,
}: {
  aiLevelRef: React.MutableRefObject<number>;
  userLevelRef: React.MutableRefObject<number>;
  status: ConnectionStatus;
  isMuted: boolean;
  compact?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let rafId = 0;
    const barCount = 40;
    const smoothBars = new Float32Array(barCount);
    let phase = 0;

    const render = () => {
      const isDark = document.documentElement.classList.contains("dark");
      const dpr = window.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      const targetW = Math.max(1, Math.floor(rect.width * dpr));
      const targetH = Math.max(1, Math.floor(rect.height * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      const w = rect.width;
      const h = rect.height;
      ctx.clearRect(0, 0, w, h);

      const ai = aiLevelRef.current;
      const usr = isMuted ? 0 : userLevelRef.current;
      const activeSpeaker =
        status !== "connected"
          ? "idle"
          : ai > 0.04 && ai >= usr * 0.8
          ? "arjun"
          : usr > 0.04
          ? "user"
          : "idle";

      const energy =
        activeSpeaker === "arjun"
          ? ai
          : activeSpeaker === "user"
          ? usr
          : status === "connected"
          ? 0.06
          : 0.02;

      phase += activeSpeaker === "idle" ? 0.025 : 0.095;

      const gap = 5;
      const totalGap = gap * (barCount - 1);
      const barW = Math.max(2, (w - totalGap - 16) / barCount);
      const startX = (w - (barW * barCount + totalGap)) / 2;
      const centerY = h / 2;

      for (let i = 0; i < barCount; i += 1) {
        const norm = (i / (barCount - 1)) * 2 - 1;
        const envelope = Math.cos(norm * Math.PI * 0.5);
        const wave =
          0.5 +
          0.5 *
            Math.sin(phase * 1.4 + i * 0.42) *
            Math.cos(phase * 0.7 - i * 0.18);
        const targetAmp = Math.max(
          0.06,
          envelope * (0.12 + energy * 0.92 * (0.45 + 0.55 * wave))
        );
        smoothBars[i] = (smoothBars[i] ?? 0) * 0.74 + targetAmp * 0.26;
        const barH = Math.min(h - 20, smoothBars[i] * (h - 20));
        const x = startX + i * (barW + gap);
        const y = centerY - barH / 2;

        const grad = ctx.createLinearGradient(0, y, 0, y + barH);
        if (activeSpeaker === "arjun") {
          if (isDark) {
            grad.addColorStop(0, "rgba(34, 211, 238, 0.95)");
            grad.addColorStop(0.5, "rgba(16, 185, 129, 0.9)");
            grad.addColorStop(1, "rgba(6, 182, 212, 0.75)");
          } else {
            grad.addColorStop(0, "rgba(13, 148, 136, 0.95)");
            grad.addColorStop(0.5, "rgba(5, 150, 105, 0.9)");
            grad.addColorStop(1, "rgba(15, 118, 110, 0.85)");
          }
        } else if (activeSpeaker === "user") {
          if (isDark) {
            grad.addColorStop(0, "rgba(167, 139, 250, 0.95)");
            grad.addColorStop(0.5, "rgba(99, 102, 241, 0.9)");
            grad.addColorStop(1, "rgba(139, 92, 246, 0.75)");
          } else {
            grad.addColorStop(0, "rgba(79, 70, 229, 0.95)");
            grad.addColorStop(0.5, "rgba(99, 102, 241, 0.88)");
            grad.addColorStop(1, "rgba(67, 56, 202, 0.82)");
          }
        } else if (isDark) {
          grad.addColorStop(0, "rgba(100, 116, 139, 0.7)");
          grad.addColorStop(1, "rgba(45, 212, 191, 0.3)");
        } else {
          grad.addColorStop(0, "rgba(13, 148, 136, 0.42)");
          grad.addColorStop(1, "rgba(100, 116, 139, 0.55)");
        }

        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.roundRect(x, y, barW, barH, barW / 2);
        ctx.fill();
      }

      ctx.restore();
      rafId = window.requestAnimationFrame(render);
    };

    rafId = window.requestAnimationFrame(render);
    return () => window.cancelAnimationFrame(rafId);
  }, [aiLevelRef, userLevelRef, status, isMuted]);

  return (
    <div
      className={`relative flex w-full items-center justify-center rounded-2xl border border-slate-200 bg-slate-50/90 p-3 dark:border-slate-800/80 dark:bg-slate-950/60 ${
        compact ? "h-40" : "h-48 sm:h-52"
      }`}
    >
      <canvas ref={canvasRef} className="h-full w-full" />
    </div>
  );
}

/** Alternative pulsing AI Avatar visualizer scaled directly from Arjun's smoothed audio volume. */
function AnimatedAvatarStage({
  aiLevelRef,
  userLevelRef,
  status,
  isMuted,
  compact = false,
}: {
  aiLevelRef: React.MutableRefObject<number>;
  userLevelRef: React.MutableRefObject<number>;
  status: ConnectionStatus;
  isMuted: boolean;
  compact?: boolean;
}) {
  const outerRingRef = useRef<HTMLDivElement>(null);
  const midRingRef = useRef<HTMLDivElement>(null);
  const coreRef = useRef<HTMLDivElement>(null);
  const [label, setLabel] = useState("Ready to connect");

  useEffect(() => {
    let rafId = 0;
    let smoothAi = 0;
    let lastLabel = "";

    const tick = () => {
      smoothAi = smoothAi * 0.78 + aiLevelRef.current * 0.22;
      const usr = isMuted ? 0 : userLevelRef.current;

      if (outerRingRef.current) {
        const s1 = 1 + smoothAi * 0.55;
        outerRingRef.current.style.transform = `scale(${s1.toFixed(3)})`;
        outerRingRef.current.style.opacity = String(
          Math.min(0.8, 0.14 + smoothAi * 0.7)
        );
      }
      if (midRingRef.current) {
        const s2 = 1 + smoothAi * 0.3;
        midRingRef.current.style.transform = `scale(${s2.toFixed(3)})`;
        midRingRef.current.style.opacity = String(
          Math.min(0.9, 0.22 + smoothAi * 0.65)
        );
      }
      if (coreRef.current) {
        const s3 = 1 + smoothAi * 0.08;
        coreRef.current.style.transform = `scale(${s3.toFixed(3)})`;
      }

      const nextLabel =
        status === "connecting"
          ? "Connecting to Arjun..."
          : status === "paused"
          ? "Session paused"
          : status === "ended"
          ? "Interview ended"
          : status === "error"
          ? "Connection issue"
          : status !== "connected"
          ? "Ready to connect"
          : smoothAi > 0.05
          ? "Arjun is speaking..."
          : usr > 0.05
          ? "Listening to you..."
          : isMuted
          ? "Mic muted"
          : "Listening...";

      if (nextLabel !== lastLabel) {
        lastLabel = nextLabel;
        setLabel(nextLabel);
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [aiLevelRef, userLevelRef, status, isMuted]);

  return (
    <div
      className={`relative flex w-full flex-col items-center justify-center overflow-hidden rounded-2xl border border-slate-200 bg-slate-50/90 dark:border-slate-800/80 dark:bg-slate-950/60 ${
        compact ? "h-40" : "h-48 sm:h-52"
      }`}
    >
      <div
        className={`relative flex items-center justify-center ${
          compact ? "h-24 w-24" : "h-32 w-32"
        }`}
      >
        <div
          ref={outerRingRef}
          className="absolute inset-0 rounded-full border border-teal-500/40 bg-teal-500/10 blur-[1px] transition-[opacity] dark:border-cyan-400/40 dark:bg-cyan-500/10"
        />
        <div
          ref={midRingRef}
          className="absolute inset-3 rounded-full border border-emerald-500/50 bg-gradient-to-br from-teal-500/15 to-emerald-500/15 dark:border-emerald-400/50 dark:from-cyan-500/15"
        />
        <div
          ref={coreRef}
          className={`relative flex items-center justify-center rounded-full bg-gradient-to-br from-teal-600 via-emerald-600 to-cyan-600 shadow-lg shadow-teal-600/25 dark:from-cyan-500 dark:via-teal-500 dark:to-emerald-500 dark:shadow-[0_0_40px_rgba(6,182,212,0.35)] ${
            compact ? "h-16 w-16" : "h-20 w-20"
          }`}
        >
          <span
            className={`font-bold tracking-tight text-white dark:text-slate-950 ${
              compact ? "text-xl" : "text-2xl"
            }`}
          >
            A
          </span>
        </div>
      </div>
      <div className="mt-2 inline-flex items-center gap-2 text-xs font-medium text-slate-600 dark:text-slate-300">
        {status === "connected" && (
          <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse dark:bg-emerald-400" />
        )}
        <span>{label}</span>
      </div>
    </div>
  );
}

export default function InterviewRoomPage() {
  const router = useRouter();

  const [blueprintLoaded, setBlueprintLoaded] = useState(false);
  const [blueprint, setBlueprint] = useState<StoredBlueprint | null>(null);

  const [roundIndex, setRoundIndex] = useState(0);
  const [visualMode, setVisualMode] = useState<VisualMode>("waveform");
  const [mobileTab, setMobileTab] = useState<MobileTab>("session");
  const [isDesktop, setIsDesktop] = useState(false);
  const [status, setStatus] = useState<ConnectionStatus>("disconnected");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [activeModel, setActiveModel] = useState<string | null>(null);
  const [micSampleRate, setMicSampleRate] = useState<number | null>(null);
  const [manualTurnMode, setManualTurnMode] = useState<boolean>(true);
  const [isSpeaking, setIsSpeaking] = useState<boolean>(false);
  const [isMuted, setIsMuted] = useState(false);
  const [doneSendingPulse, setDoneSendingPulse] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [bargeInNotice, setBargeInNotice] = useState(false);

  const [codeSnapshots, setCodeSnapshots] = useState<RecordedCodeSnapshot[]>([]);
  const [selectedProblemIndex, setSelectedProblemIndex] = useState<number>(0);
  const [agentDrawerOpen, setAgentDrawerOpen] = useState<boolean>(false);
  const [transcriptCollapsed, setTranscriptCollapsed] = useState<boolean>(false);
  const [isArjunSpeaking, setIsArjunSpeaking] = useState<boolean>(false);
  const [analyzingSnapshot, setAnalyzingSnapshot] = useState<boolean>(false);
  const [sessionSavedAt, setSessionSavedAt] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const isMutedRef = useRef(false);
  const manualTurnModeRef = useRef(true);
  const isSpeakingRef = useRef(false);
  const roundRef = useRef<RoundId>(INTERVIEW_ROUNDS[0].id);
  const resumptionHandleRef = useRef<string | null>(null);
  const intentionalCloseRef = useRef<boolean>(false);

  // Audio capture refs (16 kHz PCM upstream, 100 ms chunks)
  const micStreamRef = useRef<MediaStream | null>(null);
  const captureCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const captureSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const resamplerRef = useRef<StreamingPcm16Resampler | null>(null);

  // Audio playback refs (24 kHz PCM downstream + barge-in queue)
  const playbackCtxRef = useRef<AudioContext | null>(null);
  const playbackGainRef = useRef<GainNode | null>(null);
  const playbackAnalyserRef = useRef<AnalyserNode | null>(null);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const nextPlayTimeRef = useRef<number>(0);

  const aiLevelRef = useRef<number>(0);
  const userLevelRef = useRef<number>(0);
  const transcriptEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)");
    const sync = () => setIsDesktop(mq.matches);
    const t = window.setTimeout(sync, 0);
    mq.addEventListener("change", sync);
    return () => {
      window.clearTimeout(t);
      mq.removeEventListener("change", sync);
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        const raw = sessionStorage.getItem("placementpulse_active_blueprint");
        if (raw) {
          const parsed = JSON.parse(raw) as StoredBlueprint;
          if (parsed?.analysis?.candidate_name) {
            setBlueprint(parsed);
          }
        }
      } catch {
        setBlueprint(null);
      } finally {
        setBlueprintLoaded(true);
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    isMutedRef.current = isMuted;
  }, [isMuted]);

  useEffect(() => {
    manualTurnModeRef.current = manualTurnMode;
  }, [manualTurnMode]);

  useEffect(() => {
    isSpeakingRef.current = isSpeaking;
  }, [isSpeaking]);

  useEffect(() => {
    roundRef.current = INTERVIEW_ROUNDS[roundIndex]?.id ?? "Resume Deep-Dive";
  }, [roundIndex]);

  useEffect(() => {
    if (status !== "connected") return;
    const id = window.setInterval(() => {
      setElapsedSeconds((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [status]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [transcript]);

  // Continuously sample Arjun's playback AnalyserNode into aiLevelRef
  useEffect(() => {
    let rafId = 0;
    let timeData: Float32Array<ArrayBuffer> | null = null;
    let prevSpeaking = false;

    const sampleAi = () => {
      const analyser = playbackAnalyserRef.current;
      const playing = Boolean(analyser && activeSourcesRef.current.size > 0);
      if (playing && analyser) {
        if (!timeData || timeData.length !== analyser.fftSize) {
          timeData = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
        }
        analyser.getFloatTimeDomainData(timeData);
        aiLevelRef.current = computeRms(timeData);
      } else {
        aiLevelRef.current = aiLevelRef.current * 0.85;
      }
      if (playing !== prevSpeaking) {
        prevSpeaking = playing;
        setIsArjunSpeaking(playing);
      }
      userLevelRef.current = userLevelRef.current * 0.88;
      rafId = window.requestAnimationFrame(sampleAi);
    };

    rafId = window.requestAnimationFrame(sampleAi);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  /** Immediately halt and discard every queued AI audio chunk for responsive barge-in interruption. */
  const stopAiPlayback = useCallback(() => {
    activeSourcesRef.current.forEach((source) => {
      try {
        source.onended = null;
        source.stop();
        source.disconnect();
      } catch {
        // ignore
      }
    });
    activeSourcesRef.current.clear();
    nextPlayTimeRef.current = 0;
    aiLevelRef.current = 0;
  }, []);

  /** Tear down Web Audio nodes, mic tracks, and the WebSocket safely on end/pause/unmount. */
  const cleanupMediaAndSocket = useCallback(() => {
    stopAiPlayback();

    if (processorRef.current) {
      try {
        processorRef.current.onaudioprocess = null;
        processorRef.current.disconnect();
      } catch {
        // ignore
      }
      processorRef.current = null;
    }

    if (captureSourceRef.current) {
      try {
        captureSourceRef.current.disconnect();
      } catch {
        // ignore
      }
      captureSourceRef.current = null;
    }

    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((track) => track.stop());
      micStreamRef.current = null;
    }

    if (captureCtxRef.current) {
      void captureCtxRef.current.close().catch(() => {});
      captureCtxRef.current = null;
    }

    if (playbackCtxRef.current) {
      void playbackCtxRef.current.close().catch(() => {});
      playbackCtxRef.current = null;
      playbackGainRef.current = null;
      playbackAnalyserRef.current = null;
    }

    if (wsRef.current) {
      const ws = wsRef.current;
      wsRef.current = null;
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "end" }));
        }
        ws.close();
      } catch {
        // ignore
      }
    }

    resamplerRef.current?.reset();
    resamplerRef.current = null;
    isSpeakingRef.current = false;
    setIsSpeaking(false);
    userLevelRef.current = 0;
    aiLevelRef.current = 0;
    setMicSampleRate(null);
  }, [stopAiPlayback]);

  useEffect(() => {
    return () => {
      cleanupMediaAndSocket();
    };
  }, [cleanupMediaAndSocket]);

  const enqueueAiAudioChunk = useCallback((pcmBuffer: ArrayBuffer) => {
    const ctx = playbackCtxRef.current;
    const gainNode = playbackGainRef.current;
    if (!ctx || !gainNode || pcmBuffer.byteLength < 2) return;

    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }

    const float32 = int16PcmToFloat32(pcmBuffer);
    if (float32.length === 0) return;

    const audioBuffer = ctx.createBuffer(1, float32.length, 24000);
    audioBuffer.getChannelData(0).set(float32);

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(gainNode);

    // Schedule each 24 kHz chunk sequentially; clamp against currentTime to avoid stale buffer lag
    const now = ctx.currentTime;
    nextPlayTimeRef.current = Math.max(now, nextPlayTimeRef.current);
    const startAt = nextPlayTimeRef.current;
    nextPlayTimeRef.current = startAt + audioBuffer.duration;

    activeSourcesRef.current.add(source);
    source.onended = () => {
      activeSourcesRef.current.delete(source);
    };

    source.start(startAt);
  }, []);

  const appendTranscriptChunk = useCallback(
    (
      speaker: "arjun" | "user",
      text: string,
      finished: boolean,
      interim = false
    ) => {
      if (!text) return;

      setTranscript((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.speaker === speaker && !last.finalized) {
          const nextText = interim || last.interim ? text : last.text + text;
          return [
            ...prev.slice(0, -1),
            {
              ...last,
              text: nextText,
              interim,
              finalized: finished,
            },
          ];
        }
        return [
          ...prev,
          {
            id: `${speaker}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            speaker,
            text,
            round: roundRef.current,
            timestamp: getTimeLabel(),
            interim,
            finalized: finished,
          },
        ];
      });
    },
    []
  );

  const finalizeOpenTurns = useCallback((markInterrupted = false) => {
    setTranscript((prev) => {
      if (prev.length === 0) return prev;
      return prev.map((entry, idx) => {
        if (entry.finalized) return entry;
        const isLastArjun =
          markInterrupted && idx === prev.length - 1 && entry.speaker === "arjun";
        return {
          ...entry,
          finalized: true,
          interrupted: isLastArjun ? true : entry.interrupted,
        };
      });
    });
  }, []);

  const persistSessionRecord = useCallback(
    (
      nextTranscript: TranscriptEntry[],
      nextSnapshots: RecordedCodeSnapshot[],
      endedAt: string | null = null
    ) => {
      if (!blueprint) return;
      try {
        const cleanTranscript = nextTranscript
          .filter((entry) => entry.speaker !== "system")
          .map(({ speaker, round, text, timestamp }) => ({
            speaker,
            round,
            text,
            timestamp,
          }));
        sessionStorage.setItem(
          "placementpulse_session_record",
          JSON.stringify({
            analysis: blueprint.analysis,
            resumeFilename: blueprint.resumeFilename,
            jobDescription: blueprint.jobDescription,
            sessionId: blueprint.sessionId ?? null,
            transcript: cleanTranscript,
            code_snapshots: nextSnapshots,
            endedAt,
          })
        );
      } catch {
        // ignore
      }
    },
    [blueprint]
  );

  useEffect(() => {
    if (!blueprint) return;
    if (transcript.length === 0 && codeSnapshots.length === 0) return;
    persistSessionRecord(transcript, codeSnapshots, sessionSavedAt);
  }, [blueprint, transcript, codeSnapshots, sessionSavedAt, persistSessionRecord]);

  const addSystemNote = useCallback((text: string) => {
    setTranscript((prev) => [
      ...prev,
      {
        id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        speaker: "system",
        text,
        round: roundRef.current,
        timestamp: getTimeLabel(),
        finalized: true,
      },
    ]);
  }, []);

  /**
   * Open the audio-only mic stream (16 kHz PCM via `StreamingPcm16Resampler`),
   * initialize the 24 kHz playback `AudioContext`, connect `WS /ws/interview`,
   * and send the `init` handshake with `initial_round` (plus optional `initial_coding_problem`).
   */
  const startCall = async (overrideManualMode?: boolean, isResume = false) => {
    if (!blueprint) return;
    const useManualMode =
      typeof overrideManualMode === "boolean"
        ? overrideManualMode
        : manualTurnModeRef.current;

    intentionalCloseRef.current = true;
    cleanupMediaAndSocket();
    intentionalCloseRef.current = false;
    setErrorMessage(null);
    setStatus("connecting");
    setIsMuted(false);
    isMutedRef.current = false;
    setIsSpeaking(false);
    isSpeakingRef.current = false;
    setAnalyzingSnapshot(false);
    setDoneSendingPulse(false);

    if (!isResume) {
      setElapsedSeconds(0);
      setActiveModel(null);
      setTranscript([]);
      setCodeSnapshots([]);
      setSessionSavedAt(null);
      resumptionHandleRef.current = null;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      micStreamRef.current = stream;
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : "Microphone access denied. Allow mic permissions to start the voice interview.";
      setErrorMessage(msg);
      setStatus("error");
      return;
    }

    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;

      let playbackCtx: AudioContext;
      try {
        playbackCtx = new AudioCtx({ sampleRate: 24000 });
      } catch {
        playbackCtx = new AudioCtx();
      }
      const gainNode = playbackCtx.createGain();
      const analyser = playbackCtx.createAnalyser();
      analyser.fftSize = 512;
      gainNode.connect(analyser);
      analyser.connect(playbackCtx.destination);
      if (playbackCtx.state === "suspended") {
        await playbackCtx.resume();
      }
      playbackCtxRef.current = playbackCtx;
      playbackGainRef.current = gainNode;
      playbackAnalyserRef.current = analyser;

      const captureCtx = new AudioCtx();
      if (captureCtx.state === "suspended") {
        await captureCtx.resume();
      }
      captureCtxRef.current = captureCtx;
      setMicSampleRate(captureCtx.sampleRate);

      const resampler = new StreamingPcm16Resampler(
        captureCtx.sampleRate,
        16000,
        1600
      );
      resamplerRef.current = resampler;
      console.info(
        `[PlacementPulse Audio] Mic capture ${captureCtx.sampleRate} Hz -> streaming 16,000 Hz Int16 mono PCM (100 ms / 1,600-sample chunks)`
      );

      const source = captureCtx.createMediaStreamSource(stream);
      const processor = captureCtx.createScriptProcessor(2048, 1, 1);
      const silentSink = captureCtx.createGain();
      silentSink.gain.value = 0;

      processor.onaudioprocess = (event) => {
        const inputData = event.inputBuffer.getChannelData(0);
        if (isMutedRef.current) {
          userLevelRef.current = 0;
          return;
        }
        if (manualTurnModeRef.current && !isSpeakingRef.current) {
          userLevelRef.current = 0;
          return;
        }
        userLevelRef.current = computeRms(inputData);
        const ws = wsRef.current;
        if (!ws || ws.readyState !== WebSocket.OPEN) return;

        const chunks = resampler.push(inputData);
        for (const pcm16 of chunks) {
          ws.send(pcm16);
        }
      };

      source.connect(processor);
      processor.connect(silentSink);
      silentSink.connect(captureCtx.destination);

      captureSourceRef.current = source;
      processorRef.current = processor;
    } catch (err) {
      cleanupMediaAndSocket();
      setErrorMessage(
        err instanceof Error
          ? `Audio setup failed: ${err.message}`
          : "Failed to initialize Web Audio."
      );
      setStatus("error");
      return;
    }

    const wsUrl = getWebSocketUrl(BACKEND_URL, "/ws/interview");
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;

    // Send initial_round (and active Monaco problem if starting on Live Coding) in the WS handshake
    ws.onopen = () => {
      const selectedRound = roundRef.current;
      const initPayload: Record<string, unknown> = {
        type: "init",
        blueprint: blueprint.analysis,
        initial_round: selectedRound,
        current_round: selectedRound,
        manual_turn_mode: useManualMode,
        is_resume: isResume,
        resumption_handle: isResume ? resumptionHandleRef.current : null,
      };
      if (selectedRound === "Live Coding") {
        const activeProblem =
          CODING_PROBLEMS[selectedProblemIndex] ?? CODING_PROBLEMS[0];
        if (activeProblem) {
          initPayload.initial_coding_problem = {
            title: activeProblem.title,
            prompt: activeProblem.prompt,
          };
        }
      }
      ws.send(JSON.stringify(initPayload));
    };

    ws.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        setDoneSendingPulse(false);
        setAnalyzingSnapshot(false);
        enqueueAiAudioChunk(event.data);
        return;
      }

      if (typeof event.data !== "string") return;
      try {
        const msg = JSON.parse(event.data) as {
          type?: string;
          model?: string;
          round?: string;
          speaker?: "user" | "arjun";
          text?: string;
          interim?: boolean;
          finished?: boolean;
          status?: string;
          problem?: string;
          language?: string;
          count?: number;
          handle?: string;
          resumption_handle?: string | null;
          resumed?: boolean;
          message?: string;
        };

        switch (msg.type) {
          case "ready":
            setStatus("connected");
            setActiveModel(msg.model ?? null);
            addSystemNote(
              msg.resumed
                ? `Session resumed • Round: ${msg.round ?? roundRef.current}`
                : `Connected to Arjun • ${
                    useManualMode ? "Manual Turn Mode" : "Auto VAD Mode"
                  } • Round: ${msg.round ?? roundRef.current}`
            );
            break;
          case "resumption_handle":
            if (msg.handle) {
              resumptionHandleRef.current = msg.handle;
            }
            break;
          case "session_paused":
            if (msg.resumption_handle) {
              resumptionHandleRef.current = msg.resumption_handle;
            }
            setStatus("paused");
            setAnalyzingSnapshot(false);
            setIsSpeaking(false);
            isSpeakingRef.current = false;
            addSystemNote(
              "Session paused due to inactivity — click Resume to continue with full context."
            );
            intentionalCloseRef.current = true;
            cleanupMediaAndSocket();
            intentionalCloseRef.current = false;
            break;
          case "agent_status":
            if (msg.status === "Analyzing Code Snapshot") {
              setAnalyzingSnapshot(true);
            }
            break;
          case "code_snapshot_ack":
            if (msg.problem) {
              addSystemNote(
                `Code snapshot #${msg.count ?? 1} shared (${msg.problem} • ${
                  msg.language ?? "code"
                })`
              );
            }
            break;
          case "transcript":
            if (msg.speaker && msg.text) {
              appendTranscriptChunk(
                msg.speaker,
                msg.text,
                Boolean(msg.finished),
                Boolean(msg.interim)
              );
            }
            break;
          case "interrupted":
            stopAiPlayback();
            finalizeOpenTurns(true);
            setBargeInNotice(true);
            window.setTimeout(() => setBargeInNotice(false), 1600);
            break;
          case "turn_complete":
            finalizeOpenTurns(false);
            break;
          case "round_changed":
            if (msg.round) {
              addSystemNote(`Transitioned to round: ${msg.round}`);
            }
            break;
          case "error":
            setErrorMessage(msg.message ?? "Live interview error occurred.");
            setStatus("error");
            break;
          default:
            break;
        }
      } catch {
        // ignore
      }
    };

    ws.onerror = () => {
      setErrorMessage(
        "WebSocket connection failed. Ensure the FastAPI backend is running on port 8000."
      );
      setStatus("error");
    };

    ws.onclose = () => {
      if (!intentionalCloseRef.current) {
        setStatus((prev) => {
          if (prev === "error" || prev === "ended" || prev === "paused") {
            return prev;
          }
          return "paused";
        });
      }
      stopAiPlayback();
    };
  };

  const handleStartSpeaking = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || isMutedRef.current) return;
    if (isSpeakingRef.current) return;

    stopAiPlayback();
    finalizeOpenTurns(true);
    resamplerRef.current?.reset();
    isSpeakingRef.current = true;
    setIsSpeaking(true);
    setDoneSendingPulse(false);

    ws.send(JSON.stringify({ type: "activity_start" }));
  }, [stopAiPlayback, finalizeOpenTurns]);

  const handleDoneSpeaking = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;

    if (manualTurnModeRef.current) {
      if (!isSpeakingRef.current) return;
      isSpeakingRef.current = false;
      setIsSpeaking(false);
      userLevelRef.current = 0;

      const tail = resamplerRef.current?.flush();
      if (tail && tail.byteLength > 0) {
        ws.send(tail);
      }
      ws.send(JSON.stringify({ type: "activity_end" }));

      setDoneSendingPulse(true);
      window.setTimeout(() => setDoneSendingPulse(false), 1800);
      return;
    }

    const tail = resamplerRef.current?.flush();
    if (tail && tail.byteLength > 0) {
      ws.send(tail);
    }
    ws.send(JSON.stringify({ type: "audio_stream_end" }));
    setDoneSendingPulse(true);
    window.setTimeout(() => setDoneSendingPulse(false), 1800);
  }, []);

  const handleToggleSpeaking = useCallback(() => {
    if (manualTurnModeRef.current) {
      if (isSpeakingRef.current) {
        handleDoneSpeaking();
      } else {
        handleStartSpeaking();
      }
    } else {
      handleDoneSpeaking();
    }
  }, [handleDoneSpeaking, handleStartSpeaking]);

  const handleSwitchTurnMode = (nextManual: boolean) => {
    if (nextManual === manualTurnMode) return;
    setManualTurnMode(nextManual);
    manualTurnModeRef.current = nextManual;
    setIsSpeaking(false);
    isSpeakingRef.current = false;

    if (status === "connected" || status === "connecting") {
      void startCall(nextManual, true);
    }
  };

  useEffect(() => {
    if (status !== "connected") return;
    // Ignore Spacebar inside text inputs, buttons, or Monaco so typing code never triggers voice turns
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.repeat || e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toUpperCase() ?? "";
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        tag === "BUTTON" ||
        tag === "A" ||
        target?.isContentEditable ||
        Boolean(target?.closest?.(".monaco-editor"))
      ) {
        return;
      }
      e.preventDefault();
      if (!isMutedRef.current) {
        handleToggleSpeaking();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [status, handleToggleSpeaking]);

  const handleToggleMute = () => {
    setIsMuted((prev) => {
      const next = !prev;
      isMutedRef.current = next;
      if (next && wsRef.current?.readyState === WebSocket.OPEN) {
        if (manualTurnModeRef.current) {
          if (isSpeakingRef.current) {
            isSpeakingRef.current = false;
            setIsSpeaking(false);
            const tail = resamplerRef.current?.flush();
            if (tail && tail.byteLength > 0) {
              wsRef.current.send(tail);
            }
            wsRef.current.send(JSON.stringify({ type: "activity_end" }));
          }
        } else {
          const tail = resamplerRef.current?.flush();
          if (tail && tail.byteLength > 0) {
            wsRef.current.send(tail);
          }
          wsRef.current.send(JSON.stringify({ type: "audio_stream_end" }));
        }
      }
      return next;
    });
  };

  const handleShareCodeSnapshot = useCallback(
    (payload: { language: CodingLanguage; problem: string; code: string }) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;

      if (manualTurnModeRef.current && isSpeakingRef.current) {
        isSpeakingRef.current = false;
        setIsSpeaking(false);
        userLevelRef.current = 0;
      }

      const snap: RecordedCodeSnapshot = {
        id: `snap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        problem: payload.problem,
        language: payload.language,
        code: payload.code,
        round: roundRef.current,
        timestamp: getTimeLabel(),
      };
      setCodeSnapshots((prev) => [...prev, snap]);
      setAnalyzingSnapshot(true);

      ws.send(
        JSON.stringify({
          type: "code_snapshot",
          language: payload.language,
          problem: payload.problem,
          code: payload.code,
        })
      );
    },
    []
  );

  /** Stop capturing, persist final transcript & code snapshots to `sessionStorage`, and open `/results`. */
  const finalizeAndGoToResults = useCallback(() => {
    const endedAt = new Date().toISOString();
    intentionalCloseRef.current = true;
    setStatus("ended");
    setSessionSavedAt(endedAt);
    setAnalyzingSnapshot(false);
    const finalized: TranscriptEntry[] = [
      ...transcript.map((entry) =>
        entry.finalized ? entry : { ...entry, finalized: true }
      ),
      {
        id: `sys-${Date.now()}-end`,
        speaker: "system",
        text: "Interview call ended. Opening scorecard...",
        round: roundRef.current,
        timestamp: getTimeLabel(),
        finalized: true,
      },
    ];
    setTranscript(finalized);
    persistSessionRecord(finalized, codeSnapshots, endedAt);
    cleanupMediaAndSocket();
    router.push("/results");
  }, [transcript, codeSnapshots, persistSessionRecord, cleanupMediaAndSocket, router]);

  /** Switch freely between any of the 4 unnumbered topics both before and during an active call. */
  const handleSelectRound = (targetIdx: number) => {
    if (targetIdx < 0 || targetIdx >= INTERVIEW_ROUNDS.length) return;
    if (targetIdx === roundIndex) return;

    const targetRound = INTERVIEW_ROUNDS[targetIdx];
    setRoundIndex(targetIdx);
    if (targetRound.id === "Live Coding") {
      setMobileTab("code");
    }

    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      const payload: Record<string, unknown> = {
        type: "change_round",
        round: targetRound.id,
      };
      if (targetRound.id === "Live Coding") {
        const activeProblem =
          CODING_PROBLEMS[selectedProblemIndex] ?? CODING_PROBLEMS[0];
        if (activeProblem) {
          payload.problem = {
            title: activeProblem.title,
            prompt: activeProblem.prompt,
          };
        }
      }
      wsRef.current.send(JSON.stringify(payload));
    }
  };

  if (!blueprintLoaded) {
    return (
      <div className="mx-auto flex max-w-4xl items-center justify-center px-4 py-24 text-sm text-slate-500 dark:text-slate-400">
        <Loader2 className="mr-2 h-4 w-4 animate-spin text-teal-600 dark:text-cyan-400" />
        <span>Loading interview blueprint...</span>
      </div>
    );
  }

  if (!blueprint) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16 text-center sm:py-20">
        <div className="rounded-2xl border border-slate-200 bg-white p-8 shadow-sm dark:border-slate-800 dark:bg-slate-900/70 dark:shadow-xl">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-amber-50 text-amber-600 ring-1 ring-amber-200 dark:bg-amber-500/15 dark:text-amber-400 dark:ring-amber-500/30">
            <AlertTriangle className="h-6 w-6" />
          </div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white">
            No active interview blueprint found
          </h1>
          <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
            Run the Resume + JD Gap &amp; Grill analyzer first so Arjun knows
            your strengths, claims to probe, and skill gaps.
          </p>
          <Link
            href="/"
            className="mt-6 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-teal-600 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-teal-700 dark:bg-gradient-to-r dark:from-cyan-500 dark:to-emerald-500 dark:text-slate-950"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>Back to Blueprint Setup</span>
          </Link>
        </div>
      </div>
    );
  }

  const currentRoundObj = INTERVIEW_ROUNDS[roundIndex] ?? INTERVIEW_ROUNDS[0];
  const isCodingRound = currentRoundObj.id === "Live Coding";
  const isLive = status === "connected";
  const isConnecting = status === "connecting";

  const agentLiveStatus: AgentLiveStatus =
    status === "disconnected"
      ? "Disconnected"
      : status === "connecting"
      ? "Connecting"
      : status === "paused"
      ? "Paused"
      : status === "ended"
      ? "Ended"
      : status === "error"
      ? "Error"
      : analyzingSnapshot
      ? "Analyzing Code Snapshot"
      : isArjunSpeaking
      ? "Speaking"
      : manualTurnMode
      ? isSpeaking
        ? "Listening"
        : "Waiting for Next Turn"
      : isMuted
      ? "Waiting for Next Turn"
      : "Listening";

  const agentDotColor: Record<AgentLiveStatus, string> = {
    Disconnected: "bg-slate-400",
    Connecting: "bg-amber-500 animate-pulse",
    Paused: "bg-amber-500",
    Listening: "bg-indigo-500 animate-pulse dark:bg-violet-400",
    Speaking: "bg-teal-500 animate-pulse dark:bg-cyan-400",
    "Analyzing Code Snapshot": "bg-emerald-500 animate-pulse",
    "Waiting for Next Turn": "bg-sky-500",
    Ended: "bg-slate-400",
    Error: "bg-rose-500",
  };

  const statusBadge = {
    disconnected: {
      dot: "bg-slate-400",
      text: "Ready",
      cls: "border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-900/80 dark:text-slate-300",
    },
    connecting: {
      dot: "bg-amber-500 animate-pulse",
      text: "Connecting…",
      cls: "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300",
    },
    connected: {
      dot: "bg-emerald-500 animate-pulse",
      text: "Live • Connected",
      cls: "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300",
    },
    paused: {
      dot: "bg-amber-500",
      text: "Session Paused — Click Resume",
      cls: "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-200",
    },
    ended: {
      dot: "bg-slate-400",
      text: "Ended",
      cls: "border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-900/80 dark:text-slate-300",
    },
    error: {
      dot: "bg-rose-500",
      text: "Connection Error",
      cls: "border-rose-300 bg-rose-50 text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300",
    },
  }[status];

  const turnCount = transcript.filter((t) => t.speaker !== "system").length;

  const renderTranscriptMessages = (compactText = false) =>
    transcript.length === 0 ? (
      <div className="flex h-full min-h-[140px] flex-col items-center justify-center px-6 text-center">
        <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-slate-100 text-slate-400 dark:bg-slate-800/80">
          <Mic className="h-5 w-5" />
        </div>
        <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
          Transcript will appear here live
        </p>
        <p className="mt-1 text-xs text-slate-500">
          Click{" "}
          <span className="font-semibold text-slate-700 dark:text-slate-300">
            Start Call
          </span>{" "}
          to connect with Arjun.
        </p>
      </div>
    ) : (
      <>
        {transcript.map((entry) => {
          if (entry.speaker === "system") {
            return (
              <div
                key={entry.id}
                className="flex items-center justify-center py-0.5"
              >
                <span className="rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-[10px] text-slate-600 dark:border-slate-800 dark:bg-slate-950/70 dark:text-slate-400">
                  {entry.text}
                </span>
              </div>
            );
          }

          const isArjun = entry.speaker === "arjun";
          return (
            <div
              key={entry.id}
              className={`flex flex-col ${isArjun ? "items-start" : "items-end"}`}
            >
              <div className="mb-1 flex items-center gap-1.5 text-[11px] text-slate-500">
                <span
                  className={`font-semibold ${
                    isArjun
                      ? "text-teal-700 dark:text-cyan-400"
                      : "text-indigo-700 dark:text-violet-400"
                  }`}
                >
                  {isArjun ? "Arjun" : "You"}
                </span>
                <span className="tabular-nums">{entry.timestamp}</span>
                {entry.interrupted && (
                  <span className="text-amber-600 dark:text-amber-400">
                    (interrupted)
                  </span>
                )}
              </div>
              <div
                className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 leading-relaxed ${
                  compactText ? "text-xs" : "text-sm"
                } ${
                  isArjun
                    ? "rounded-tl-sm border border-teal-200 bg-teal-50/70 text-slate-900 dark:border-cyan-500/20 dark:bg-cyan-500/10 dark:text-slate-100"
                    : entry.interim
                    ? "rounded-tr-sm border border-indigo-200 bg-indigo-50/50 italic text-slate-600 dark:border-violet-500/20 dark:bg-violet-500/10 dark:text-slate-300"
                    : "rounded-tr-sm border border-indigo-200 bg-indigo-50/90 text-slate-900 dark:border-violet-500/25 dark:bg-violet-500/15 dark:text-slate-100"
                }`}
              >
                {entry.text}
              </div>
            </div>
          );
        })}
        <div ref={transcriptEndRef} />
      </>
    );

  const renderModeSwitches = () => (
    <div className="flex flex-wrap items-center gap-1.5">
      <div
        className="inline-flex rounded-xl border border-slate-200 bg-slate-100/90 p-0.5 dark:border-slate-800 dark:bg-slate-950/80"
        title="Manual Mode eliminates server-side VAD delay using explicit Start/Done Speaking"
      >
        <button
          type="button"
          onClick={() => handleSwitchTurnMode(true)}
          className={`cursor-pointer whitespace-nowrap rounded-lg px-2.5 py-1 text-xs font-bold transition ${
            manualTurnMode
              ? "border border-brand-border bg-brand-strong text-brand-ink shadow-2xs"
              : "border border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
          }`}
        >
          Manual
        </button>
        <button
          type="button"
          onClick={() => handleSwitchTurnMode(false)}
          className={`cursor-pointer whitespace-nowrap rounded-lg px-2.5 py-1 text-xs font-bold transition ${
            !manualTurnMode
              ? "border border-tech-border bg-tech-strong text-tech-ink shadow-2xs"
              : "border border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
          }`}
        >
          Auto
        </button>
      </div>

      <div className="inline-flex rounded-xl border border-slate-200 bg-slate-100/90 p-0.5 dark:border-slate-800 dark:bg-slate-950/80">
        <button
          type="button"
          onClick={() => setVisualMode("waveform")}
          title="Voice Waveform"
          className={`inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
            visualMode === "waveform"
              ? "bg-white text-slate-900 shadow-2xs ring-1 ring-slate-200 dark:bg-slate-800 dark:text-white dark:ring-slate-700"
              : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
          }`}
        >
          <AudioLines className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Wave</span>
        </button>
        <button
          type="button"
          onClick={() => setVisualMode("avatar")}
          title="AI Avatar"
          className={`inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
            visualMode === "avatar"
              ? "bg-white text-slate-900 shadow-2xs ring-1 ring-slate-200 dark:bg-slate-800 dark:text-white dark:ring-slate-700"
              : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
          }`}
        >
          <CircleUserRound className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Avatar</span>
        </button>
      </div>
    </div>
  );

  return (
    <div className="mx-auto flex min-h-[calc(100dvh-3.5rem)] w-full max-w-[1680px] flex-col gap-3.5 px-3 py-3.5 pb-28 sm:px-6 lg:min-h-dvh lg:gap-4 lg:px-8 lg:py-4 lg:pb-6">
      {/* ---------------- TWO-ROW LOW-PROFILE HEADER & FREE-CHOICE TOPIC BAR ---------------- */}
      <div className="space-y-2.5 rounded-2xl border border-slate-200 bg-white p-3 shadow-xs sm:p-4 dark:border-slate-800/90 dark:bg-slate-900/70 dark:backdrop-blur-sm">
        {/* Row 1: Slim Context Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Link
              href="/"
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-600 transition hover:border-slate-300 hover:text-slate-900 dark:border-slate-700/80 dark:bg-slate-950/70 dark:text-slate-300 dark:hover:text-white"
              title="Back to Blueprint Setup"
            >
              <ArrowLeft className="h-4 w-4" />
            </Link>
            <div className="min-w-0">
              <h1 className="truncate text-sm font-bold text-slate-900 sm:text-base dark:text-white">
                Voice Interview with Arjun
              </h1>
              <p className="truncate text-xs text-slate-500 tabular-nums dark:text-slate-400">
                {blueprint.analysis.candidate_name} &middot; Match{" "}
                {blueprint.analysis.match_score}/100 &middot; {currentRoundObj.id}
              </p>
            </div>
          </div>

          {/* Right Context Pills */}
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`hidden items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] font-semibold sm:inline-flex ${statusBadge.cls}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${statusBadge.dot}`} />
              <span>{statusBadge.text}</span>
            </span>

            <span className="hidden rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-600 md:inline-flex dark:border-slate-700 dark:bg-slate-950/70 dark:text-slate-300">
              {manualTurnMode ? "Manual Turn" : "Auto VAD"}
            </span>

            <button
              type="button"
              onClick={() => setAgentDrawerOpen((prev) => !prev)}
              className={`hidden cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-xl border px-3 py-1.5 text-xs font-semibold transition sm:inline-flex ${
                agentDrawerOpen
                  ? "border-tech-solid bg-tech-strong text-tech-ink shadow-2xs"
                  : "border-tech-border bg-tech-surface text-tech-ink hover:bg-tech-strong"
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${agentDotColor[agentLiveStatus]}`}
              />
              <BrainCircuit className="h-3.5 w-3.5 text-tech-solid" />
              <span>Agent State</span>
            </button>
          </div>
        </div>

        {/* Row 2: Desktop Full-Width 4-Column Free-Choice Topic Selector (zero scrolling/clipping) */}
        <div
          className="hidden grid-cols-4 gap-2 border-t border-slate-100 pt-2.5 lg:grid dark:border-slate-800/70"
          role="tablist"
          aria-label="Interview focus topics"
        >
          {INTERVIEW_ROUNDS.map((r, idx) => {
            const isActive = idx === roundIndex;
            return (
              <button
                key={r.id}
                type="button"
                role="tab"
                title={r.id}
                aria-selected={isActive}
                onClick={() => handleSelectRound(idx)}
                className={`flex min-w-0 cursor-pointer items-center justify-center gap-2 rounded-xl border px-3 py-2 text-center text-xs font-semibold transition ${
                  isActive
                    ? "border-brand-border border-b-[3px] border-b-brand-solid bg-brand-strong text-brand-ink shadow-2xs"
                    : "border-slate-300/80 bg-slate-50 text-slate-700 hover:border-brand-border hover:bg-brand-surface hover:text-brand-ink dark:border-slate-700/80 dark:bg-slate-900/70 dark:text-slate-300 dark:hover:border-brand-border dark:hover:text-brand-ink"
                }`}
              >
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    isActive
                      ? "bg-brand-solid"
                      : "bg-slate-400 dark:bg-slate-500"
                  }`}
                />
                <span className="truncate whitespace-nowrap">{r.deskLabel}</span>
              </button>
            );
          })}
        </div>

        {/* Mobile Compact Horizontally-Scrollable Topic Chip Strip (< 1024px) */}
        <div className="no-scrollbar flex snap-x items-center gap-1.5 overflow-x-auto border-t border-slate-100 pt-2 lg:hidden dark:border-slate-800/70">
          {INTERVIEW_ROUNDS.map((r, idx) => {
            const isActive = idx === roundIndex;
            return (
              <button
                key={r.id}
                type="button"
                title={r.id}
                onClick={() => handleSelectRound(idx)}
                className={`inline-flex min-h-[38px] shrink-0 snap-start cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${
                  isActive
                    ? "border-brand-border bg-brand-strong text-brand-ink shadow-2xs"
                    : "border-slate-300 bg-white text-slate-700 hover:border-brand-border dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    isActive ? "bg-brand-solid" : "bg-slate-400 dark:bg-slate-500"
                  }`}
                />
                <span>{r.short}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Mobile Native-Style Stacked Segmented Tab Switcher (< 1024px) — ZERO ellipsis down to 360px */}
      <div
        className="grid grid-cols-4 gap-1 rounded-xl border border-slate-200 bg-slate-100 p-1 lg:hidden dark:border-slate-800 dark:bg-slate-950/80"
        role="tablist"
        aria-label="Interview workspace views"
      >
        {(
          [
            { id: "session", label: "Session", icon: Radio },
            { id: "code", label: "Code", icon: Code2 },
            { id: "transcript", label: "Transcript", icon: MessageSquareText },
            { id: "agent", label: "Agent", icon: BrainCircuit },
          ] as const
        ).map(({ id, label, icon: Icon }) => {
          const active = mobileTab === id;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setMobileTab(id)}
              className={`relative flex min-h-[48px] cursor-pointer flex-col items-center justify-center gap-0.5 whitespace-nowrap rounded-lg px-1 py-2 text-[11px] font-medium transition ${
                active
                  ? "bg-white text-slate-900 shadow-2xs ring-1 ring-slate-200 dark:bg-slate-800 dark:text-white dark:ring-slate-700"
                  : "text-slate-600 hover:text-slate-900 dark:text-slate-400"
              }`}
            >
              <Icon className="h-[14px] w-[14px] shrink-0" />
              <span>{label}</span>
              {id === "code" && isCodingRound && !active && (
                <span className="absolute right-2 top-1.5 h-1.5 w-1.5 rounded-full bg-teal-600 dark:bg-cyan-400" />
              )}
              {id === "transcript" && turnCount > 0 && !active && (
                <span className="absolute right-1.5 top-1 text-[9px] font-bold tabular-nums text-teal-700 dark:text-cyan-400">
                  {turnCount}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {errorMessage && (
        <div className="flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:border-rose-500/30 dark:bg-rose-950/50 dark:text-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
          <span className="break-words">{errorMessage}</span>
        </div>
      )}

      {/* ---------------- MAIN WORKSPACE GRID (Rebalanced without camera) ---------------- */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-12 lg:gap-5">
        {/* LEFT COLUMN (Desktop: Voice Stage OR Monaco Arena; Mobile: Session / Code tabs) */}
        <div
          className={`flex min-w-0 flex-col gap-4 lg:col-span-7 ${
            !isDesktop && mobileTab !== "session" && mobileTab !== "code"
              ? "hidden"
              : ""
          }`}
        >
          {/* Live Coding Arena (shown on desktop coding round OR mobile Code tab) */}
          <div
            className={
              isDesktop
                ? isCodingRound
                  ? "block"
                  : "hidden"
                : mobileTab === "code"
                ? "block"
                : "hidden"
            }
          >
            <LiveCodingArena
              isConnected={isLive}
              snapshotCount={codeSnapshots.length}
              selectedProblemIndex={selectedProblemIndex}
              onSelectProblemIndex={setSelectedProblemIndex}
              onShareSnapshot={handleShareCodeSnapshot}
            />
          </div>

          {/* Standard Voice Stage (shown on desktop voice rounds OR mobile Session tab) */}
          <div
            className={`flex flex-col gap-4 ${
              isDesktop
                ? isCodingRound
                  ? "hidden"
                  : "flex"
                : mobileTab === "session"
                ? "flex"
                : "hidden"
            }`}
          >
            <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs sm:p-5 dark:border-slate-800/90 dark:bg-slate-900/70 dark:shadow-xl">
              <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex items-center gap-2.5">
                  <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-teal-50 text-teal-700 ring-1 ring-teal-200 dark:bg-cyan-500/15 dark:text-cyan-400 dark:ring-cyan-500/30">
                    <Radio className="h-4 w-4" />
                  </div>
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                      Arjun &middot; Senior Technical Interviewer
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      {currentRoundObj.id} &middot; {agentLiveStatus}
                    </p>
                  </div>
                </div>
                {renderModeSwitches()}
              </div>

              {visualMode === "waveform" ? (
                <AudioWaveformCanvas
                  aiLevelRef={aiLevelRef}
                  userLevelRef={userLevelRef}
                  status={status}
                  isMuted={isMuted}
                />
              ) : (
                <AnimatedAvatarStage
                  aiLevelRef={aiLevelRef}
                  userLevelRef={userLevelRef}
                  status={status}
                  isMuted={isMuted}
                />
              )}

              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                <div className="flex items-center gap-3">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-teal-600 dark:bg-cyan-400" />
                    Arjun (24 kHz)
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-indigo-600 dark:bg-violet-400" />
                    You (16 kHz)
                  </span>
                </div>
                {bargeInNotice ? (
                  <span className="inline-flex items-center gap-1.5 font-medium text-amber-700 dark:text-amber-300">
                    <Volume2 className="h-3.5 w-3.5" />
                    Barge-in detected — Arjun paused
                  </span>
                ) : manualTurnMode ? (
                  <span
                    className={
                      isSpeaking
                        ? "font-medium text-indigo-700 dark:text-violet-300"
                        : "text-slate-500"
                    }
                  >
                    {isSpeaking
                      ? "Streaming mic — Done Speaking (Space)"
                      : "Manual Turn — Start Speaking (Space)"}
                  </span>
                ) : (
                  <span className="text-slate-500">Auto VAD active</span>
                )}
              </div>
            </div>

            {/* Desktop Blueprint Cues underneath Voice Stage */}
            <div className="hidden grid-cols-2 gap-4 lg:grid">
              <div className="overflow-hidden rounded-2xl border border-probe-border border-t-[3px] border-t-probe-solid bg-white shadow-sm dark:bg-slate-900/75">
                <div className="flex items-center gap-2 border-b border-probe-border/60 bg-probe-surface px-4 py-2.5 text-xs font-bold text-probe-ink">
                  <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-probe-solid text-white dark:text-slate-950">
                    <Sparkles className="h-3.5 w-3.5" />
                  </span>
                  <span>Claims to Probe</span>
                </div>
                <ul className="space-y-2 p-4 text-xs leading-relaxed text-slate-800 dark:text-slate-200">
                  {blueprint.analysis.resume_claims_to_probe
                    .slice(0, 3)
                    .map((c, idx) => (
                      <li key={idx} className="flex gap-2">
                        <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-probe-solid" />
                        <span className="line-clamp-2">{c}</span>
                      </li>
                    ))}
                </ul>
              </div>
              <div className="overflow-hidden rounded-2xl border border-gap-border border-t-[3px] border-t-gap-solid bg-white shadow-sm dark:bg-slate-900/75">
                <div className="flex items-center gap-2 border-b border-gap-border/60 bg-gap-surface px-4 py-2.5 text-xs font-bold text-gap-ink">
                  <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-gap-solid text-white dark:text-slate-950">
                    <AlertTriangle className="h-3.5 w-3.5" />
                  </span>
                  <span>JD Skill Gaps</span>
                </div>
                <ul className="space-y-2 p-4 text-xs leading-relaxed text-slate-800 dark:text-slate-200">
                  {blueprint.analysis.jd_skill_gaps
                    .slice(0, 3)
                    .map((g, idx) => (
                      <li key={idx} className="flex gap-2">
                        <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-gap-solid" />
                        <span className="line-clamp-2">{g}</span>
                      </li>
                    ))}
                </ul>
              </div>
            </div>
          </div>
        </div>

        {/* RIGHT COLUMN (Compact Arjun card in Live Coding + full-height Live Transcript) */}
        <div className="flex min-w-0 flex-col gap-4 lg:col-span-5">
          {/* Desktop Coding Round Compact Arjun Controls */}
          {isDesktop && isCodingRound && (
            <div className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-xs dark:border-slate-800/90 dark:bg-slate-900/70">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-teal-50 text-teal-700 ring-1 ring-teal-200 dark:bg-cyan-500/15 dark:text-cyan-400 dark:ring-cyan-500/30">
                    <Radio className="h-3.5 w-3.5" />
                  </div>
                  <div>
                    <h2 className="text-xs font-semibold text-slate-900 dark:text-white">
                      Arjun &middot; Coding Reviewer
                    </h2>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      {agentLiveStatus}
                    </p>
                  </div>
                </div>
                {renderModeSwitches()}
              </div>
              {visualMode === "waveform" ? (
                <AudioWaveformCanvas
                  aiLevelRef={aiLevelRef}
                  userLevelRef={userLevelRef}
                  status={status}
                  isMuted={isMuted}
                  compact
                />
              ) : (
                <AnimatedAvatarStage
                  aiLevelRef={aiLevelRef}
                  userLevelRef={userLevelRef}
                  status={status}
                  isMuted={isMuted}
                  compact
                />
              )}
            </div>
          )}

          {/* Live Transcript Panel (Desktop: fills right column cleanly; Mobile: Transcript tab) */}
          <div
            className={`flex flex-1 flex-col rounded-2xl border border-slate-200 bg-white shadow-xs dark:border-slate-800/90 dark:bg-slate-900/70 dark:shadow-xl ${
              !isDesktop && mobileTab !== "transcript" ? "hidden" : ""
            } ${
              isDesktop && !isCodingRound
                ? "min-h-[420px] max-h-[calc(100dvh-270px)]"
                : isDesktop
                ? "min-h-[280px] max-h-[calc(100dvh-430px)]"
                : "min-h-[300px]"
            }`}
          >
            {isDesktop && isCodingRound ? (
              <button
                type="button"
                onClick={() => setTranscriptCollapsed((prev) => !prev)}
                className="flex cursor-pointer items-center justify-between border-b border-slate-200 px-4 py-3 text-left transition hover:bg-slate-50 dark:border-slate-800/80 dark:hover:bg-slate-800/40"
              >
                <div className="flex items-center gap-2">
                  <MessageSquareText className="h-4 w-4 text-teal-600 dark:text-cyan-400" />
                  <h2 className="text-xs font-semibold text-slate-900 tabular-nums dark:text-white">
                    Live Transcript ({turnCount})
                  </h2>
                </div>
                {transcriptCollapsed ? (
                  <ChevronDown className="h-4 w-4 text-slate-400" />
                ) : (
                  <ChevronUp className="h-4 w-4 text-slate-400" />
                )}
              </button>
            ) : (
              <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800/80">
                <div className="flex items-center gap-2">
                  <MessageSquareText className="h-4 w-4 text-teal-600 dark:text-cyan-400" />
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                    Live Transcript
                  </h2>
                </div>
                <span className="text-xs font-medium text-slate-500 tabular-nums">
                  {turnCount} turns
                </span>
              </div>
            )}

            {!(isDesktop && isCodingRound && transcriptCollapsed) && (
              <div className="flex-1 space-y-3 overflow-y-auto p-4">
                {renderTranscriptMessages(isDesktop && isCodingRound)}
              </div>
            )}
          </div>

          {/* Mobile Agent Tab Panel (< 1024px) */}
          {!isDesktop && mobileTab === "agent" && (
            <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900/70">
              <AgentStatePanelBody
                activeRound={currentRoundObj.id}
                manualTurnMode={manualTurnMode}
                liveStatus={agentLiveStatus}
                activeModel={activeModel}
                micSampleRate={micSampleRate}
                analysis={blueprint.analysis}
                snapshots={codeSnapshots}
              />
            </div>
          )}
        </div>
      </div>

      {/* Desktop Agent State Inspector Drawer */}
      <AgentStateDrawer
        open={agentDrawerOpen}
        onClose={() => setAgentDrawerOpen(false)}
        activeRound={currentRoundObj.id}
        manualTurnMode={manualTurnMode}
        liveStatus={agentLiveStatus}
        activeModel={activeModel}
        micSampleRate={micSampleRate}
        analysis={blueprint.analysis}
        snapshots={codeSnapshots}
      />

      {/* Voice Control Bar — Fixed safe-area dock on mobile, sleek bottom bar on desktop */}
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-slate-200 bg-white/95 px-3 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-xl lg:static lg:inset-auto lg:rounded-2xl lg:border lg:px-5 lg:py-3 lg:shadow-xs dark:border-slate-800/90 dark:bg-[#080d18]/95 dark:lg:bg-slate-900/80 dark:lg:shadow-2xl">
        <div className="flex flex-wrap items-center justify-between gap-2 sm:gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold sm:hidden ${statusBadge.cls}`}
            >
              <span className={`h-2 w-2 shrink-0 rounded-full ${statusBadge.dot}`} />
              <span className="truncate whitespace-nowrap">
                {status === "paused" ? "Paused" : statusBadge.text}
              </span>
            </div>

            <span className="font-mono text-xs font-semibold text-slate-700 tabular-nums sm:text-sm dark:text-slate-300">
              {formatDuration(elapsedSeconds)}
            </span>

            {micSampleRate && isLive && (
              <span className="hidden rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-[10px] text-emerald-700 xl:inline dark:border-emerald-500/25 dark:bg-emerald-500/10 dark:text-emerald-300">
                {Math.round(micSampleRate / 100) / 10}kHz → 16kHz PCM
              </span>
            )}

            {activeModel && (
              <span className="hidden rounded-md border border-slate-200 bg-slate-100 px-2 py-0.5 font-mono text-[10px] text-slate-600 2xl:inline dark:border-slate-800 dark:bg-slate-950/70 dark:text-slate-400">
                {activeModel}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {status === "paused" ? (
              <>
                <button
                  type="button"
                  onClick={() => void startCall(manualTurnMode, true)}
                  className="inline-flex min-h-[48px] cursor-pointer items-center gap-2 whitespace-nowrap rounded-xl bg-amber-500 px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-amber-600 lg:min-h-[42px] dark:bg-amber-400 dark:text-slate-950"
                >
                  <PhoneCall className="h-4 w-4" />
                  <span>Resume</span>
                </button>
                <button
                  type="button"
                  onClick={finalizeAndGoToResults}
                  className="inline-flex min-h-[48px] cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-xl bg-rose-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-rose-500 lg:min-h-[42px]"
                >
                  <PhoneOff className="h-4 w-4" />
                  <span className="hidden sm:inline">End Interview</span>
                  <span className="sm:hidden">End</span>
                </button>
              </>
            ) : !isLive && !isConnecting ? (
              <button
                type="button"
                onClick={() => void startCall()}
                className="inline-flex min-h-[48px] cursor-pointer items-center gap-2 whitespace-nowrap rounded-xl bg-teal-600 px-6 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-teal-700 lg:min-h-[42px] dark:bg-gradient-to-r dark:from-cyan-500 dark:to-emerald-500 dark:text-slate-950"
              >
                <PhoneCall className="h-4 w-4" />
                <span>{status === "ended" ? "Start New Call" : "Start Call"}</span>
              </button>
            ) : isConnecting ? (
              <button
                type="button"
                disabled
                className="inline-flex min-h-[48px] items-center gap-2 whitespace-nowrap rounded-xl bg-slate-200 px-6 py-2.5 text-sm font-semibold text-slate-600 lg:min-h-[42px] dark:bg-slate-800 dark:text-slate-300"
              >
                <Loader2 className="h-4 w-4 animate-spin text-teal-600 dark:text-cyan-400" />
                <span>Connecting…</span>
              </button>
            ) : (
              <>
                {manualTurnMode ? (
                  <button
                    type="button"
                    onClick={handleToggleSpeaking}
                    disabled={isMuted}
                    title={
                      isSpeaking
                        ? "Stop streaming mic and send activity_end immediately (Space)"
                        : "Send activity_start and stream mic audio (Space)"
                    }
                    className={`inline-flex min-h-[48px] cursor-pointer items-center gap-2 whitespace-nowrap rounded-xl border px-4 py-2.5 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-40 sm:px-5 lg:min-h-[42px] ${
                      isSpeaking
                        ? "border-indigo-500 bg-indigo-600 text-white shadow-sm dark:border-violet-400 dark:bg-violet-500/25 dark:text-violet-100"
                        : doneSendingPulse
                        ? "border-emerald-500 bg-emerald-600 text-white dark:border-emerald-400 dark:bg-emerald-500/20 dark:text-emerald-200"
                        : "border-teal-600/40 bg-teal-600/10 text-teal-800 hover:bg-teal-600/20 dark:border-cyan-500/50 dark:bg-cyan-500/15 dark:text-cyan-200"
                    }`}
                  >
                    {isSpeaking ? (
                      <>
                        <Send className="h-4 w-4" />
                        <span>Done Speaking</span>
                      </>
                    ) : (
                      <>
                        <Mic className="h-4 w-4" />
                        <span>{doneSendingPulse ? "Sent!" : "Start Speaking"}</span>
                      </>
                    )}
                    <kbd className="hidden rounded border border-current/25 px-1.5 py-0.5 font-mono text-[10px] opacity-80 md:inline">
                      Space
                    </kbd>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleDoneSpeaking}
                    disabled={isMuted}
                    className="inline-flex min-h-[48px] cursor-pointer items-center gap-2 whitespace-nowrap rounded-xl border border-teal-600/40 bg-teal-600/10 px-4 py-2.5 text-sm font-semibold text-teal-800 transition hover:bg-teal-600/20 disabled:opacity-40 lg:min-h-[42px] dark:border-cyan-500/40 dark:bg-cyan-500/10 dark:text-cyan-300"
                  >
                    <Send className="h-4 w-4" />
                    <span>{doneSendingPulse ? "Sent!" : "Done"}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleToggleMute}
                  aria-label={isMuted ? "Unmute mic" : "Mute mic"}
                  className={`inline-flex min-h-[48px] min-w-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-xl border px-3 py-2.5 text-sm font-medium transition lg:min-h-[42px] ${
                    isMuted
                      ? "border-amber-400 bg-amber-50 text-amber-800 dark:border-amber-500/50 dark:bg-amber-500/15 dark:text-amber-300"
                      : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  }`}
                >
                  {isMuted ? (
                    <MicOff className="h-4 w-4" />
                  ) : (
                    <Mic className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                  )}
                  <span className="hidden xl:inline">
                    {isMuted ? "Unmute" : "Mute"}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={finalizeAndGoToResults}
                  className="inline-flex min-h-[48px] cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-xl bg-rose-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-rose-500 lg:min-h-[42px]"
                >
                  <PhoneOff className="h-4 w-4" />
                  <span className="hidden sm:inline">End Interview</span>
                  <span className="sm:hidden">End</span>
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
