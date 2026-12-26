"use client";

/**
 * Evidence-backed Interview Scorecard route (`/results`).
 * Reads the completed session from `sessionStorage` (or a historical selection from `/history`),
 * calls `POST /api/evaluate`, renders a score-tiered ring, 7-dimension Recharts `RadarChart`
 * (with optional Past Avg overlay), Strongest vs. Better Answer cards, and a 3-step Action Plan.
 * Auto-saves evaluated sessions to Firestore when signed in (guarded against duplicate saves).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Award,
  CheckCircle2,
  History,
  Lightbulb,
  Loader2,
  RefreshCw,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import {
  Legend,
  PolarAngleAxis,
  PolarGrid,
  PolarRadiusAxis,
  Radar,
  RadarChart,
  ResponsiveContainer,
  Tooltip,
} from "recharts";
import { useAuth } from "@/components/AuthProvider";
import { useTheme } from "@/components/ThemeProvider";
import {
  computeAverageMetrics,
  listInterviewSessions,
  loadLocalDemoSessions,
  saveInterviewSession,
  updateSessionEvaluation,
  type EvaluationMetrics,
  type EvaluationReport,
  type FitAnalysis,
  type InterviewSession,
} from "@/lib/sessions";

const BACKEND_URL =
  process.env.NEXT_PUBLIC_BACKEND_URL?.replace(/\/$/, "") ||
  "http://localhost:8000";

interface SessionRecord {
  analysis: FitAnalysis;
  resumeFilename?: string;
  jobDescription?: string;
  sessionId?: string | null;
  transcript: Array<{
    speaker: string;
    round: string;
    text: string;
    timestamp: string;
  }>;
  code_snapshots: Array<{
    problem: string;
    language: string;
    code: string;
    round?: string;
    timestamp?: string;
  }>;
  endedAt?: string | null;
}

const METRIC_LABELS: Array<{
  key: keyof EvaluationMetrics;
  label: string;
  short: string;
}> = [
  { key: "technical_knowledge", label: "Technical Knowledge", short: "Tech" },
  { key: "communication", label: "Communication", short: "Comm" },
  { key: "clarity", label: "Clarity", short: "Clarity" },
  { key: "confidence_delivery", label: "Confidence & Delivery", short: "Delivery" },
  { key: "relevance", label: "Relevance", short: "Relevance" },
  { key: "problem_solving", label: "Problem Solving", short: "Problem" },
  { key: "resume_knowledge", label: "Resume Depth", short: "Resume" },
];

/** Map a 0-10 overall score to semantic ring/badge tokens (Emerald >= 7.5, Amber 5.5-7.4, Rose < 5.5). */
function getScoreTierStyle(score: number, isDark: boolean) {
  if (score >= 7.5) {
    return {
      pill: "border-strength-border bg-strength-strong text-strength-ink",
      stroke: isDark ? "#34d399" : "#059669",
      text: "text-strength-ink",
      track: isDark ? "#1e293b" : "#d1fae5",
    };
  }
  if (score >= 5.5) {
    return {
      pill: "border-probe-border bg-probe-strong text-probe-ink",
      stroke: isDark ? "#fbbf24" : "#d97706",
      text: "text-probe-ink",
      track: isDark ? "#1e293b" : "#fef3c7",
    };
  }
  return {
    pill: "border-gap-border bg-gap-strong text-gap-ink",
    stroke: isDark ? "#fb7185" : "#e11d48",
    text: "text-gap-ink",
    track: isDark ? "#1e293b" : "#ffe4e6",
  };
}

/** Circular SVG gauge rendering the final 0.0-10.0 overall score. */
function OverallScoreRing({
  score,
  stroke,
  track,
  textClass,
}: {
  score: number;
  stroke: string;
  track: string;
  textClass: string;
}) {
  const clamped = Math.max(0, Math.min(10, score));
  const radius = 40;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (clamped / 10) * circumference;

  return (
    <div className="relative flex h-28 w-28 shrink-0 items-center justify-center">
      <svg className="h-28 w-28 -rotate-90" viewBox="0 0 96 96">
        <circle
          cx="48"
          cy="48"
          r={radius}
          fill="none"
          stroke={track}
          strokeWidth="8.5"
        />
        <circle
          cx="48"
          cy="48"
          r={radius}
          fill="none"
          stroke={stroke}
          strokeWidth="8.5"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          className="transition-all duration-700 ease-out"
        />
      </svg>
      <div className="absolute flex flex-col items-center">
        <span
          className={`text-3xl font-bold tracking-tight tabular-nums ${textClass}`}
        >
          {clamped.toFixed(1)}
        </span>
        <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400">
          / 10
        </span>
      </div>
    </div>
  );
}

function formatEvalError(raw: string): string {
  const lower = raw.toLowerCase();
  if (
    lower.includes("503") ||
    lower.includes("busy") ||
    lower.includes("unavailable")
  ) {
    return "The AI evaluation service is temporarily busy. Please wait a moment and click Try Again.";
  }
  const clean = raw.replace(/\{['"]error['"][\s\S]*$/i, "").trim();
  return clean && clean.length < 220
    ? clean
    : "Unable to generate your scorecard right now. Please try again shortly.";
}

export default function ResultsPage() {
  const { user, signIn, isConfigured } = useAuth();
  const { theme } = useTheme();
  const isDark = theme === "dark";

  const [mounted, setMounted] = useState(false);
  const [isNarrow, setIsNarrow] = useState(false);
  const [record, setRecord] = useState<SessionRecord | null>(null);
  const [evaluation, setEvaluation] = useState<EvaluationReport | null>(null);
  const [isHistoricalView, setIsHistoricalView] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [pastSessions, setPastSessions] = useState<InterviewSession[]>([]);
  const [saveState, setSaveState] = useState<
    "idle" | "saving" | "saved" | "error"
  >("idle");
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const savedSignatureRef = useRef<string | null>(null);

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 639px)");
    const update = () => setIsNarrow(mq.matches);
    const timer = window.setTimeout(update, 0);
    mq.addEventListener("change", update);
    return () => {
      window.clearTimeout(timer);
      mq.removeEventListener("change", update);
    };
  }, []);

  /** POST blueprint, transcript, and code snapshots to FastAPI `/api/evaluate` and cache the report in `sessionStorage`. */
  const runEvaluation = useCallback(async (sessionRec: SessionRecord) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`${BACKEND_URL}/api/evaluate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          blueprint: {
            candidate_name: sessionRec.analysis.candidate_name,
            match_score: sessionRec.analysis.match_score,
            jd_skill_gaps: sessionRec.analysis.jd_skill_gaps,
            resume_claims_to_probe: sessionRec.analysis.resume_claims_to_probe,
            verified_strengths: sessionRec.analysis.verified_strengths,
          },
          transcript: sessionRec.transcript ?? [],
          code_snapshots: sessionRec.code_snapshots ?? [],
        }),
      });
      if (!res.ok) {
        let detail = `Server returned ${res.status}`;
        try {
          const j = (await res.json()) as { detail?: string };
          if (j.detail) detail = j.detail;
        } catch {
          // ignore
        }
        throw new Error(detail);
      }
      const report = (await res.json()) as EvaluationReport;
      setEvaluation(report);
      try {
        sessionStorage.setItem(
          "placementpulse_last_evaluation",
          JSON.stringify({
            endedAt: sessionRec.endedAt ?? null,
            report,
          })
        );
      } catch {
        // ignore
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? formatEvalError(err.message)
          : "Unable to evaluate interview right now."
      );
    } finally {
      setLoading(false);
    }
  }, []);

  // Precedence: historical session clicked on `/history` overrides any active live session record
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        const selectedRaw = sessionStorage.getItem(
          "placementpulse_selected_session"
        );
        if (selectedRaw) {
          sessionStorage.removeItem("placementpulse_selected_session");
          const selected = JSON.parse(selectedRaw) as InterviewSession;
          if (selected?.evaluation) {
            setRecord({
              analysis: selected.analysis,
              resumeFilename: selected.resume_filename,
              jobDescription: selected.job_description,
              sessionId: selected.id,
              transcript: [],
              code_snapshots: [],
              endedAt: null,
            });
            setEvaluation(selected.evaluation);
            setIsHistoricalView(true);
            setSaveState("saved");
            setSaveMessage("Loaded from session history");
            setMounted(true);
            return;
          }
        }

        const raw = sessionStorage.getItem("placementpulse_session_record");
        if (raw) {
          const parsed = JSON.parse(raw) as SessionRecord;
          if (parsed?.analysis?.candidate_name) {
            setRecord(parsed);
            const cachedEvalRaw = sessionStorage.getItem(
              "placementpulse_last_evaluation"
            );
            if (cachedEvalRaw) {
              const cachedEval = JSON.parse(cachedEvalRaw) as {
                endedAt: string | null;
                report: EvaluationReport;
              };
              if (
                cachedEval?.report &&
                parsed.endedAt &&
                cachedEval.endedAt === parsed.endedAt
              ) {
                setEvaluation(cachedEval.report);
                setMounted(true);
                return;
              }
            }
            setMounted(true);
            void runEvaluation(parsed);
            return;
          }
        }
      } catch {
        // ignore
      }
      setMounted(true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [runEvaluation]);

  useEffect(() => {
    let cancelled = false;
    const loadHistory = async () => {
      if (user) {
        try {
          const items = await listInterviewSessions(user.uid, 20);
          if (!cancelled) setPastSessions(items);
          return;
        } catch {
          // fallback below
        }
      }
      const localDemo = loadLocalDemoSessions();
      if (!cancelled) setPastSessions(localDemo);
    };
    void loadHistory();
    return () => {
      cancelled = true;
    };
  }, [user]);

  // Guard against duplicate Firestore writes on React StrictMode double-effects or page refreshes
  useEffect(() => {
    if (!user || !evaluation || !record || isHistoricalView) return;

    const sig = `${user.uid}::${record.sessionId ?? "new"}::${
      record.endedAt ?? evaluation.overall_score
    }`;
    if (savedSignatureRef.current === sig) return;

    try {
      if (sessionStorage.getItem("placementpulse_saved_eval_sig") === sig) {
        savedSignatureRef.current = sig;
        return;
      }
    } catch {
      // ignore
    }

    savedSignatureRef.current = sig;
    let cancelled = false;

    const persist = async () => {
      setSaveState("saving");
      try {
        if (record.sessionId && !record.sessionId.startsWith("demo-")) {
          await updateSessionEvaluation(user.uid, record.sessionId, evaluation);
        } else {
          await saveInterviewSession(user.uid, {
            candidate_name: record.analysis.candidate_name,
            match_score: record.analysis.match_score,
            overall_score: evaluation.overall_score,
            verdict: evaluation.verdict,
            resume_filename: record.resumeFilename ?? "resume.pdf",
            job_description: record.jobDescription ?? "",
            analysis: record.analysis,
            evaluation,
            status: "completed",
          });
        }
        try {
          sessionStorage.setItem("placementpulse_saved_eval_sig", sig);
        } catch {
          // ignore
        }
        if (!cancelled) {
          setSaveState("saved");
          setSaveMessage("Saved to Firestore history");
        }
      } catch (err) {
        if (!cancelled) {
          setSaveState("error");
          setSaveMessage(
            err instanceof Error ? err.message : "Could not save to Firestore"
          );
        }
      }
    };

    void persist();
    return () => {
      cancelled = true;
    };
  }, [user, evaluation, record, isHistoricalView]);

  // Exclude the currently opened historical session when computing the Past Avg radar overlay
  const previousAverage = useMemo(() => {
    const filtered = isHistoricalView
      ? pastSessions.filter((s) => s.id !== record?.sessionId)
      : pastSessions;
    return computeAverageMetrics(filtered);
  }, [pastSessions, isHistoricalView, record?.sessionId]);

  const radarData = useMemo(() => {
    if (!evaluation) return [];
    return METRIC_LABELS.map(({ key, label, short }) => ({
      dimension: isNarrow ? short : label.replace(" Knowledge", "").replace(" & Delivery", ""),
      Current: evaluation.metrics[key]?.score ?? 0,
      ...(previousAverage ? { Average: previousAverage[key] } : {}),
    }));
  }, [evaluation, previousAverage, isNarrow]);

  if (!mounted) {
    return (
      <div className="mx-auto flex max-w-4xl items-center justify-center px-4 py-24 text-sm text-slate-500 dark:text-slate-400">
        <Loader2 className="mr-2 h-4 w-4 animate-spin text-teal-600 dark:text-cyan-400" />
        <span>Loading results...</span>
      </div>
    );
  }

  if (!record) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16 text-center sm:py-20">
        <div className="rounded-2xl border border-slate-300/80 bg-white p-8 shadow-sm dark:border-slate-800 dark:bg-slate-900/75 dark:shadow-xl">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-brand-solid text-white dark:text-slate-950">
            <Award className="h-6 w-6" />
          </div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white">
            No interview session found to evaluate
          </h1>
          <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
            Complete a mock interview or open a past session from Progress
            History to view your evidence-backed scorecard.
          </p>
          <div className="mt-6 flex flex-col justify-center gap-3 sm:flex-row">
            <Link
              href="/"
              className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-brand-solid px-5 py-2.5 text-sm font-semibold text-white transition hover:opacity-90 dark:text-slate-950"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>Start New Interview</span>
            </Link>
            <Link
              href="/history"
              className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-5 py-2.5 text-sm font-semibold text-slate-800 transition hover:border-brand-border hover:bg-brand-surface dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
            >
              <History className="h-4 w-4 text-brand-solid" />
              <span>View Session History</span>
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const scoreTierStyle = evaluation
    ? getScoreTierStyle(evaluation.overall_score, isDark)
    : getScoreTierStyle(0, isDark);

  const gridStroke = isDark ? "#334155" : "#cbd5e1";
  const tickFill = isDark ? "#cbd5e1" : "#334155";
  const radiusTickFill = isDark ? "#94a3b8" : "#475569";
  const currentStroke = isDark ? "#2dd4bf" : "#0d9488";
  const currentFill = isDark ? "#2dd4bf" : "#0d9488";
  const avgStroke = isDark ? "#818cf8" : "#4f46e5";

  return (
    <div className="mx-auto w-full max-w-[1680px] space-y-6 px-4 py-6 sm:px-6 md:px-8 lg:py-8">
      {/* Loading State */}
      {loading && (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-slate-300/80 bg-white px-6 py-20 text-center shadow-sm dark:border-slate-800 dark:bg-slate-900/75">
          <Loader2 className="h-8 w-8 animate-spin text-brand-solid" />
          <h2 className="mt-4 text-lg font-semibold text-slate-900 dark:text-white">
            Generating your evidence-backed scorecard...
          </h2>
          <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400">
            Analyzing transcript &amp; code snapshots (auto-retrying if the AI
            model is busy)
          </p>
        </div>
      )}

      {/* Error State */}
      {!loading && error && (
        <div className="flex flex-col gap-4 rounded-2xl border border-gap-border bg-gap-surface p-5 text-sm text-gap-ink sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-gap-solid" />
            <div>
              <p className="font-semibold text-slate-900 dark:text-white">
                Evaluation failed
              </p>
              <p className="mt-0.5">{error}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void runEvaluation(record)}
            className="inline-flex min-h-[42px] w-full shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-gap-border bg-white px-4 py-2 text-xs font-semibold text-gap-ink transition hover:bg-gap-strong sm:w-auto dark:bg-slate-950/60"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>Try Again</span>
          </button>
        </div>
      )}

      {!loading && evaluation && (
        <>
          {/* Top Row: Overall Score Card (5 cols) + Radar Chart (7 cols) */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            {/* Overall Score & Summary Highlights */}
            <div className="flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl border border-slate-300/80 bg-white p-5 shadow-sm sm:p-6 lg:col-span-5 dark:border-slate-800 dark:bg-slate-900/75 dark:shadow-xl">
              <div>
                <div className="mb-4 inline-flex items-center gap-2 rounded-full border border-brand-border bg-brand-strong px-3 py-1 text-xs font-semibold text-brand-ink">
                  <Award className="h-3.5 w-3.5 text-brand-solid" />
                  <span>Interview Scorecard</span>
                </div>

                <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center sm:gap-5">
                  <OverallScoreRing
                    score={evaluation.overall_score}
                    stroke={scoreTierStyle.stroke}
                    track={scoreTierStyle.track}
                    textClass={scoreTierStyle.text}
                  />
                  <div className="min-w-0">
                    <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
                      {record.analysis.candidate_name}
                    </h1>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded-full border px-3 py-0.5 text-xs font-bold ${scoreTierStyle.pill}`}
                      >
                        {evaluation.verdict}
                      </span>
                      {evaluation.fallback_reason && (
                        <span
                          className="rounded-full border border-probe-border bg-probe-strong px-2.5 py-0.5 text-[11px] font-semibold text-probe-ink"
                          title={evaluation.fallback_reason}
                        >
                          Backup &middot; {evaluation.model_used}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="mt-5 grid grid-cols-2 gap-3 text-xs sm:grid-cols-3">
                  <div className="rounded-xl border border-brand-border/60 bg-brand-surface p-3">
                    <p className="text-[11px] font-semibold text-brand-ink">
                      Resume Match
                    </p>
                    <p className="mt-1 text-lg font-bold text-slate-900 tabular-nums dark:text-white">
                      {record.analysis.match_score}%
                    </p>
                  </div>
                  <div className="rounded-xl border border-tech-border/60 bg-tech-surface p-3">
                    <p className="text-[11px] font-semibold text-tech-ink">
                      Dimensions
                    </p>
                    <p className="mt-1 text-lg font-bold text-slate-900 tabular-nums dark:text-white">
                      7
                    </p>
                  </div>
                  <div className="col-span-2 rounded-xl border border-slate-300/70 bg-slate-50 p-3 sm:col-span-1 dark:border-slate-800 dark:bg-slate-950/60">
                    <p className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                      Evidence
                    </p>
                    <p className="mt-1 text-lg font-bold text-slate-900 tabular-nums dark:text-white">
                      {isHistoricalView
                        ? "Saved"
                        : `${record.transcript.length}t / ${record.code_snapshots.length}c`}
                    </p>
                  </div>
                </div>
              </div>

              <div className="mt-5 space-y-3 border-t border-slate-200 pt-4 dark:border-slate-800/80">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {saveState === "saving" && (
                    <span className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-400">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      Saving to Firestore...
                    </span>
                  )}
                  {saveState === "saved" && saveMessage && (
                    <span className="inline-flex items-center gap-1 font-semibold text-strength-ink">
                      <CheckCircle2 className="h-3.5 w-3.5 text-strength-solid" />
                      {saveMessage}
                    </span>
                  )}
                  {saveState === "error" && saveMessage && (
                    <span className="font-medium text-probe-ink">
                      {saveMessage}
                    </span>
                  )}
                  {!user && !isHistoricalView && (
                    <button
                      type="button"
                      onClick={() => void signIn()}
                      disabled={!isConfigured}
                      className="cursor-pointer font-semibold text-brand-ink underline underline-offset-4 hover:opacity-80 disabled:opacity-50"
                    >
                      Sign in with Google to save this scorecard
                    </button>
                  )}
                </div>

                <div className="flex flex-col gap-2.5 sm:flex-row">
                  <Link
                    href="/history"
                    className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 shadow-2xs transition hover:border-brand-border hover:bg-brand-surface dark:border-slate-700 dark:bg-slate-950/70 dark:text-slate-200"
                  >
                    <History className="h-3.5 w-3.5 text-brand-solid" />
                    <span>View Session History</span>
                  </Link>
                  <Link
                    href="/"
                    className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-brand-solid px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:opacity-90 dark:text-slate-950"
                  >
                    <span>Start New Interview</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </Link>
                </div>
              </div>
            </div>

            {/* 7-Dimension RadarChart (7 cols, equal-height card) */}
            <div className="flex min-w-0 flex-col rounded-2xl border border-slate-300/80 bg-white p-5 shadow-sm sm:p-6 lg:col-span-7 dark:border-slate-800 dark:bg-slate-900/75 dark:shadow-xl">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                    7-Dimension Rubric Profile
                  </h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    Evidence-backed scoring across core interview pillars (1–10)
                  </p>
                </div>
                {previousAverage && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-tech-border bg-tech-strong px-2.5 py-0.5 text-xs font-semibold text-tech-ink">
                    <TrendingUp className="h-3 w-3 text-tech-solid" />
                    Overlaying Past Avg
                  </span>
                )}
              </div>

              {/* Explicit min-height without flex-1 prevents Recharts 0px collapse when stacked single-column on mobile/tablet */}
              <div className="h-[290px] min-h-[290px] w-full min-w-0 sm:h-[320px] sm:min-h-[320px]">
                <ResponsiveContainer width="100%" height="100%">
                  <RadarChart
                    cx="50%"
                    cy="50%"
                    outerRadius={isNarrow ? "58%" : "68%"}
                    margin={{ top: 20, right: 28, bottom: 20, left: 28 }}
                    data={radarData}
                  >
                    <PolarGrid stroke={gridStroke} />
                    <PolarAngleAxis
                      dataKey="dimension"
                      tick={{ fill: tickFill, fontSize: isNarrow ? 10 : 12, fontWeight: 500 }}
                    />
                    {/* Rotate radial ticks to angle 64° (between spokes of a 7-axis chart) so "10" never collides with top label */}
                    <PolarRadiusAxis
                      angle={64}
                      domain={[0, 10]}
                      tickCount={6}
                      axisLine={false}
                      tick={
                        isNarrow
                          ? false
                          : { fill: radiusTickFill, fontSize: 10 }
                      }
                    />
                    {previousAverage && (
                      <Radar
                        name="Past Avg"
                        dataKey="Average"
                        stroke={avgStroke}
                        strokeWidth={2}
                        fill={avgStroke}
                        fillOpacity={isDark ? 0.16 : 0.12}
                        strokeDasharray="4 4"
                      />
                    )}
                    <Radar
                      name="This Session"
                      dataKey="Current"
                      stroke={currentStroke}
                      strokeWidth={2.5}
                      fill={currentFill}
                      fillOpacity={isDark ? 0.28 : 0.24}
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: isDark ? "#0f172a" : "#ffffff",
                        borderColor: isDark ? "#334155" : "#cbd5e1",
                        borderRadius: "10px",
                        fontSize: "12px",
                        color: isDark ? "#f1f5f9" : "#0f172a",
                        boxShadow: "0 10px 25px rgba(15, 23, 42, 0.14)",
                      }}
                    />
                    <Legend
                      wrapperStyle={{
                        fontSize: "12px",
                        paddingTop: "8px",
                        color: tickFill,
                      }}
                    />
                  </RadarChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>

          {/* Full-Name 7-Row Score Breakdown (accessible & readable on 360px mobile too) */}
          <div className="rounded-2xl border border-slate-300/80 bg-white p-5 shadow-sm sm:p-6 dark:border-slate-800 dark:bg-slate-900/75">
            <h2 className="mb-4 text-base font-semibold text-slate-900 dark:text-white">
              Detailed Dimension Breakdown
            </h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {METRIC_LABELS.map(({ key, label }) => {
                const m = evaluation.metrics[key];
                const score = m?.score ?? 0;
                const pct = Math.max(0, Math.min(100, score * 10));
                const barColor =
                  score >= 8
                    ? "bg-strength-solid"
                    : score >= 6
                    ? "bg-brand-solid"
                    : score >= 5
                    ? "bg-probe-solid"
                    : "bg-gap-solid";
                const scoreInk =
                  score >= 8
                    ? "text-strength-ink"
                    : score >= 6
                    ? "text-brand-ink"
                    : score >= 5
                    ? "text-probe-ink"
                    : "text-gap-ink";
                return (
                  <div
                    key={key}
                    className="rounded-xl border border-slate-300/70 bg-slate-50/80 p-3.5 dark:border-slate-800 dark:bg-slate-950/60"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {label}
                      </span>
                      <span className={`shrink-0 font-bold tabular-nums ${scoreInk}`}>
                        {score}/10
                      </span>
                    </div>
                    <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                      <div
                        className={`h-full rounded-full transition-all duration-500 ${barColor}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-slate-700 dark:text-slate-300">
                      {m?.reason}
                    </p>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Middle 2-Column: Strongest Moments vs What You Said / Better Answer */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            {/* Strongest Moments — Emerald accent */}
            <div className="overflow-hidden rounded-2xl border border-strength-border border-t-[3px] border-t-strength-solid bg-white shadow-sm dark:bg-slate-900/75">
              <div className="flex items-center gap-2.5 border-b border-strength-border/60 bg-strength-surface px-5 py-3.5">
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-strength-solid text-white dark:text-slate-950">
                  <Sparkles className="h-4 w-4" />
                </span>
                <h2 className="text-sm font-bold text-strength-ink">
                  Strongest Moments
                </h2>
              </div>
              <div className="space-y-3 p-5">
                {evaluation.strongest_moments.map((item, idx) => (
                  <div
                    key={idx}
                    className="rounded-xl border border-strength-border/70 border-l-[3px] border-l-strength-solid bg-strength-surface/65 p-4"
                  >
                    <span className="inline-flex rounded-md border border-strength-border bg-strength-strong px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-strength-ink">
                      {item.round}
                    </span>
                    <p className="mt-2 text-sm font-medium italic text-slate-900 dark:text-slate-100">
                      &ldquo;{item.quote}&rdquo;
                    </p>
                    <p className="mt-1.5 text-xs leading-relaxed text-slate-700 dark:text-slate-300">
                      {item.why_it_worked}
                    </p>
                  </div>
                ))}
              </div>
            </div>

            {/* What You Said vs. Better Answer — Rose vs Emerald contrast bars */}
            <div className="overflow-hidden rounded-2xl border border-probe-border border-t-[3px] border-t-probe-solid bg-white shadow-sm dark:bg-slate-900/75">
              <div className="flex items-center gap-2.5 border-b border-probe-border/60 bg-probe-surface px-5 py-3.5">
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-probe-solid text-white dark:text-slate-950">
                  <AlertTriangle className="h-4 w-4" />
                </span>
                <h2 className="text-sm font-bold text-probe-ink">
                  What You Said vs. Better Answer
                </h2>
              </div>
              <div className="space-y-3 p-5">
                {evaluation.improvement_moments.map((item, idx) => (
                  <div
                    key={idx}
                    className="space-y-2.5 rounded-xl border border-slate-300/80 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-slate-950/55"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-md border border-probe-border bg-probe-strong px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-probe-ink">
                        {item.round}
                      </span>
                      <span className="text-xs font-semibold text-gap-ink">
                        {item.issue}
                      </span>
                    </div>
                    <p className="rounded-lg border border-gap-border/70 border-l-[3px] border-l-gap-solid bg-gap-surface px-3 py-2 text-xs italic text-slate-900 dark:text-slate-100">
                      <span className="font-bold not-italic text-gap-ink">
                        You said:
                      </span>{" "}
                      &ldquo;{item.quote}&rdquo;
                    </p>
                    <p className="rounded-lg border border-strength-border/70 border-l-[3px] border-l-strength-solid bg-strength-surface px-3 py-2 text-xs leading-relaxed text-slate-900 dark:text-slate-100">
                      <span className="font-bold text-strength-ink">
                        Better answer:
                      </span>{" "}
                      {item.better_model_answer}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Bottom 3-Column Action Plan — Indigo solid numbered badges */}
          <div className="overflow-hidden rounded-2xl border border-tech-border border-t-[3px] border-t-tech-solid bg-white shadow-sm dark:bg-slate-900/75">
            <div className="flex items-center gap-2.5 border-b border-tech-border/60 bg-tech-surface px-5 py-3.5">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-tech-solid text-white dark:text-slate-950">
                <Lightbulb className="h-4 w-4" />
              </span>
              <h2 className="text-sm font-bold text-tech-ink">
                Targeted Action Plan
              </h2>
            </div>
            <div className="grid grid-cols-1 gap-4 p-5 md:grid-cols-3">
              {evaluation.action_plan.map((step, idx) => (
                <div
                  key={idx}
                  className="flex items-start gap-3 rounded-xl border border-tech-border bg-tech-surface p-4 text-sm leading-relaxed text-slate-900 dark:text-slate-100"
                >
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-tech-solid text-xs font-bold text-white tabular-nums dark:text-slate-950">
                    {idx + 1}
                  </span>
                  <span>{step}</span>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
