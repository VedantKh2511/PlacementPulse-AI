"use client";

/**
 * Live "Agent State" inspector drawer (and reusable `AgentStatePanelBody` for mobile tabs).
 * Displays the active focus topic, turn mode, Gemini Live model, live connection/speaking status,
 * targeted `resume_claims_to_probe` / `jd_skill_gaps`, and submitted `code_snapshots`.
 */
import {
  Activity,
  AlertTriangle,
  BrainCircuit,
  Code2,
  Mic,
  Radio,
  ShieldAlert,
  Target,
  X,
} from "lucide-react";
import type { FitAnalysis } from "@/lib/sessions";

export type AgentLiveStatus =
  | "Disconnected"
  | "Connecting"
  | "Paused"
  | "Listening"
  | "Speaking"
  | "Analyzing Code Snapshot"
  | "Waiting for Next Turn"
  | "Ended"
  | "Error";

export interface RecordedCodeSnapshot {
  id: string;
  problem: string;
  language: string;
  code: string;
  round: string;
  timestamp: string;
}

const STATUS_STYLES: Record<AgentLiveStatus, { pill: string; dot: string }> = {
  Disconnected: {
    pill: "border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300",
    dot: "bg-slate-400",
  },
  Connecting: {
    pill: "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300",
    dot: "bg-amber-500 animate-pulse",
  },
  Paused: {
    pill: "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/35 dark:bg-amber-500/15 dark:text-amber-200",
    dot: "bg-amber-500",
  },
  Listening: {
    pill: "border-indigo-300 bg-indigo-50 text-indigo-800 dark:border-violet-500/35 dark:bg-violet-500/15 dark:text-violet-200",
    dot: "bg-indigo-500 animate-pulse dark:bg-violet-400",
  },
  Speaking: {
    pill: "border-teal-300 bg-teal-50 text-teal-800 dark:border-cyan-500/35 dark:bg-cyan-500/15 dark:text-cyan-200",
    dot: "bg-teal-500 animate-pulse dark:bg-cyan-400",
  },
  "Analyzing Code Snapshot": {
    pill: "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-200",
    dot: "bg-emerald-500 animate-pulse",
  },
  "Waiting for Next Turn": {
    pill: "border-sky-300 bg-sky-50 text-sky-800 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-200",
    dot: "bg-sky-500",
  },
  Ended: {
    pill: "border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300",
    dot: "bg-slate-400",
  },
  Error: {
    pill: "border-rose-300 bg-rose-50 text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300",
    dot: "bg-rose-500",
  },
};

export function AgentStatePanelBody({
  activeRound,
  manualTurnMode,
  liveStatus,
  activeModel,
  micSampleRate,
  analysis,
  snapshots,
}: Omit<AgentStateDrawerProps, "open" | "onClose">) {
  const style = STATUS_STYLES[liveStatus];

  return (
    <div className="space-y-5">
      {/* Live Status Pill */}
      <div className="rounded-xl border border-slate-200 bg-slate-50/90 p-3.5 dark:border-slate-800/90 dark:bg-slate-950/60">
        <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
          Live Agent Status
        </div>
        <div
          className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-semibold ${style.pill}`}
        >
          <span className={`h-2 w-2 rounded-full ${style.dot}`} />
          <span>{liveStatus}</span>
        </div>

        <div className="mt-3.5 grid grid-cols-2 gap-2.5 text-xs">
          <div className="rounded-lg border border-slate-200 bg-white p-2.5 dark:border-slate-800/80 dark:bg-slate-900/60">
            <div className="flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-slate-500">
              <Radio className="h-3 w-3 text-teal-600 dark:text-cyan-400" />
              <span>Round</span>
            </div>
            <div className="mt-1 font-semibold text-slate-900 dark:text-slate-100">
              {activeRound}
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-2.5 dark:border-slate-800/80 dark:bg-slate-900/60">
            <div className="flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-slate-500">
              <Mic className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
              <span>Turn Mode</span>
            </div>
            <div className="mt-1 font-semibold text-slate-900 dark:text-slate-100">
              {manualTurnMode ? "Manual Turn" : "Auto VAD"}
            </div>
          </div>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-600 dark:text-slate-400">
          <span className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 font-mono dark:border-slate-800 dark:bg-slate-900/70">
            <Activity className="h-3 w-3 text-teal-600 dark:text-cyan-400" />
            {activeModel ?? "Pending connect"}
          </span>
          {micSampleRate && (
            <span className="rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-emerald-700 dark:border-emerald-500/25 dark:bg-emerald-500/10 dark:text-emerald-300">
              {Math.round(micSampleRate / 100) / 10}kHz → 16kHz
            </span>
          )}
        </div>
      </div>

      {/* Claims to Probe */}
      <div>
        <div className="mb-2 flex items-center gap-2 text-xs font-bold text-probe-ink">
          <span className="flex h-5 w-5 items-center justify-center rounded-md bg-probe-solid text-white dark:text-slate-950">
            <ShieldAlert className="h-3.5 w-3.5" />
          </span>
          <span>Claims to Probe ({analysis.resume_claims_to_probe.length})</span>
        </div>
        <ul className="space-y-2">
          {analysis.resume_claims_to_probe.map((claim, idx) => (
            <li
              key={idx}
              className="rounded-xl border border-probe-border border-l-[3px] border-l-probe-solid bg-probe-surface px-3 py-2 text-xs leading-relaxed text-slate-900 dark:text-slate-100"
            >
              {claim}
            </li>
          ))}
        </ul>
      </div>

      {/* JD Skill Gaps */}
      <div>
        <div className="mb-2 flex items-center gap-2 text-xs font-bold text-gap-ink">
          <span className="flex h-5 w-5 items-center justify-center rounded-md bg-gap-solid text-white dark:text-slate-950">
            <Target className="h-3.5 w-3.5" />
          </span>
          <span>JD Skill Gaps ({analysis.jd_skill_gaps.length})</span>
        </div>
        <ul className="space-y-2">
          {analysis.jd_skill_gaps.map((gap, idx) => (
            <li
              key={idx}
              className="rounded-xl border border-gap-border border-l-[3px] border-l-gap-solid bg-gap-surface px-3 py-2 text-xs leading-relaxed text-slate-900 dark:text-slate-100"
            >
              {gap}
            </li>
          ))}
        </ul>
      </div>

      {/* Submitted Code Snapshots */}
      <div>
        <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
          <Code2 className="h-3.5 w-3.5" />
          <span>Code Snapshots Shared ({snapshots.length})</span>
        </div>
        {snapshots.length === 0 ? (
          <div className="flex items-start gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs text-slate-600 dark:border-slate-800/80 dark:bg-slate-950/50 dark:text-slate-400">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400 dark:text-slate-500" />
            <span>
              No code snapshots shared yet. Open{" "}
              <span className="font-semibold text-slate-900 dark:text-slate-200">
                Live Coding
              </span>{" "}
              and click{" "}
              <span className="font-semibold text-slate-900 dark:text-slate-200">
                Share Code Snapshot
              </span>
              .
            </span>
          </div>
        ) : (
          <ul className="space-y-2">
            {snapshots.map((snap, idx) => (
              <li
                key={snap.id}
                className="rounded-xl border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs dark:border-emerald-500/20 dark:bg-emerald-500/5"
              >
                <div className="flex items-center justify-between gap-2 font-semibold text-slate-900 dark:text-slate-100">
                  <span className="truncate">
                    #{idx + 1} {snap.problem}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] uppercase text-emerald-700 dark:text-emerald-300">
                    {snap.language}
                  </span>
                </div>
                <div className="mt-1 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                  <span>{snap.code.length} chars</span>
                  <span>{snap.timestamp}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

interface AgentStateDrawerProps {
  open: boolean;
  onClose: () => void;
  activeRound: string;
  manualTurnMode: boolean;
  liveStatus: AgentLiveStatus;
  activeModel: string | null;
  micSampleRate: number | null;
  analysis: FitAnalysis;
  snapshots: RecordedCodeSnapshot[];
}

export function AgentStateDrawer({
  open,
  onClose,
  ...rest
}: AgentStateDrawerProps) {
  if (!open) return null;

  return (
    <aside
      aria-label="Agent State Inspector"
      className="fixed inset-y-0 right-0 z-50 flex w-full max-w-sm flex-col border-l border-slate-200 bg-white/95 shadow-2xl backdrop-blur-xl dark:border-slate-800 dark:bg-[#0b101d]/95"
    >
      {/* Header */}
      <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4 dark:border-slate-800/80">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-tech-solid text-white shadow-xs dark:text-slate-950">
            <BrainCircuit className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Agent State
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Live context injected into Arjun
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="cursor-pointer rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
          aria-label="Close Agent State drawer"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-5 py-4">
        <AgentStatePanelBody {...rest} />
      </div>
    </aside>
  );
}
