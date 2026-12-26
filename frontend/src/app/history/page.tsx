"use client";

/**
 * Progress History route (`/history`).
 * Loads past sessions from Firestore (`users/{uid}/sessions`) when signed in or `localStorage`
 * demo storage when signed out. Renders 4 KPI stat cards, a Recharts `ComposedChart` combining
 * a gradient area fill with a 3px score trend line, and clickable session cards that reopen
 * saved scorecards on `/results`.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Activity,
  ArrowRight,
  Award,
  BarChart3,
  FlaskConical,
  History,
  Loader2,
  Trash2,
  TrendingUp,
  Trophy,
} from "lucide-react";
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { useAuth } from "@/components/AuthProvider";
import { useTheme } from "@/components/ThemeProvider";
import {
  buildDemoSessions,
  clearDemoSessionsFirestore,
  clearLocalDemoSessions,
  listInterviewSessions,
  loadLocalDemoSessions,
  saveInterviewSession,
  saveLocalDemoSessions,
  type InterviewSession,
} from "@/lib/sessions";

  /** Map a session verdict string to its matching semantic pill classes. */
function getVerdictBadge(verdict?: string | null) {
  const low = (verdict ?? "").toLowerCase();
  if (low.includes("strong")) {
    return "border-strength-border bg-strength-strong text-strength-ink";
  }
  if (low.includes("ready")) {
    return "border-brand-border bg-brand-strong text-brand-ink";
  }
  return "border-probe-border bg-probe-strong text-probe-ink";
}

export default function HistoryPage() {
  const router = useRouter();
  const { user, loading: authLoading } = useAuth();
  const { theme } = useTheme();
  const isDark = theme === "dark";

  const [sessions, setSessions] = useState<InterviewSession[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [busyDemo, setBusyDemo] = useState<boolean>(false);
  const [message, setMessage] = useState<string | null>(null);

  const loadSessions = useCallback(async () => {
    setLoading(true);
    try {
      if (user) {
        const items = await listInterviewSessions(user.uid, 30);
        setSessions(items);
      } else {
        setSessions(loadLocalDemoSessions());
      }
    } catch (err) {
      setMessage(
        err instanceof Error
          ? `Could not load Firestore history (${err.message}). Showing local demo sessions.`
          : "Could not load Firestore history."
      );
      setSessions(loadLocalDemoSessions());
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    if (authLoading) return;
    let cancelled = false;
    const run = async () => {
      if (user) {
        try {
          const items = await listInterviewSessions(user.uid, 30);
          if (!cancelled) setSessions(items);
          return;
        } catch {
          // fallback below
        }
      }
      const local = loadLocalDemoSessions();
      if (!cancelled) setSessions(local);
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [user, authLoading]);

  /** Seed 3 upward-trending demo sessions (Firestore when signed in; `localStorage` when signed out). */
  const handleLoadDemoHistory = async () => {
    setBusyDemo(true);
    setMessage(null);
    const demoItems = buildDemoSessions();
    try {
      if (user) {
        await clearDemoSessionsFirestore(user.uid);
        for (const item of demoItems) {
          await saveInterviewSession(user.uid, {
            candidate_name: item.candidate_name,
            match_score: item.match_score,
            overall_score: item.overall_score,
            verdict: item.verdict,
            resume_filename: item.resume_filename,
            job_description: item.job_description,
            analysis: item.analysis,
            evaluation: item.evaluation,
            status: "completed",
            is_demo_sample: true,
          });
        }
        await loadSessions();
        setMessage("Loaded 3 sample demo sessions into Firestore.");
      } else {
        saveLocalDemoSessions(demoItems);
        setSessions(demoItems);
        setMessage(
          "Loaded 3 sample demo sessions locally (sign in anytime to sync with Firestore)."
        );
      }
    } catch (err) {
      saveLocalDemoSessions(demoItems);
      setSessions(demoItems);
      setMessage(
        err instanceof Error
          ? `Saved demo sessions locally (${err.message}).`
          : "Saved demo sessions locally."
      );
    } finally {
      setBusyDemo(false);
    }
  };

  /** Remove only demo-tagged sample entries while preserving real interview history. */
  const handleClearDemoHistory = async () => {
    setBusyDemo(true);
    setMessage(null);
    try {
      if (user) {
        await clearDemoSessionsFirestore(user.uid);
        clearLocalDemoSessions();
        await loadSessions();
      } else {
        clearLocalDemoSessions();
        setSessions([]);
      }
      setMessage("Cleared sample demo sessions.");
    } catch (err) {
      clearLocalDemoSessions();
      setSessions((prev) => prev.filter((s) => !s.is_demo_sample));
      setMessage(
        err instanceof Error
          ? `Cleared local demo sessions (${err.message}).`
          : "Cleared local demo sessions."
      );
    } finally {
      setBusyDemo(false);
    }
  };

  /** Route evaluated sessions to `/results` (via `sessionStorage`), or blueprint-only sessions back to `/interview`. */
  const handleOpenSession = (session: InterviewSession) => {
    if (!session.evaluation) {
      try {
        sessionStorage.setItem(
          "placementpulse_active_blueprint",
          JSON.stringify({
            analysis: session.analysis,
            resumeFilename: session.resume_filename,
            jobDescription: session.job_description,
            sessionId: session.id,
          })
        );
      } catch {
        // ignore
      }
      router.push("/interview");
      return;
    }

    try {
      sessionStorage.setItem(
        "placementpulse_selected_session",
        JSON.stringify(session)
      );
    } catch {
      // ignore
    }
    router.push("/results");
  };

  const scoredSessions = useMemo(() => {
    return [...sessions]
      .filter(
        (s) =>
          typeof (s.overall_score ?? s.evaluation?.overall_score) === "number"
      )
      .sort((a, b) => {
        const ta = a.createdAt ? a.createdAt.getTime() : 0;
        const tb = b.createdAt ? b.createdAt.getTime() : 0;
        return ta - tb;
      });
  }, [sessions]);

  const kpis = useMemo(() => {
    const scores = scoredSessions.map(
      (s) => s.overall_score ?? s.evaluation?.overall_score ?? 0
    );
    const total = sessions.length;
    const avg =
      scores.length > 0
        ? (scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1)
        : "—";
    const latest =
      scores.length > 0 ? scores[scores.length - 1].toFixed(1) : "—";
    const best = scores.length > 0 ? Math.max(...scores).toFixed(1) : "—";
    return { total, avg, latest, best };
  }, [sessions.length, scoredSessions]);

  const chartData = useMemo(() => {
    return scoredSessions.map((s, idx) => ({
      label: s.createdAt
        ? s.createdAt.toLocaleDateString(undefined, {
            month: "short",
            day: "numeric",
          })
        : `Run ${idx + 1}`,
      score: Number(
        (s.overall_score ?? s.evaluation?.overall_score ?? 0).toFixed(1)
      ),
      verdict: s.verdict ?? s.evaluation?.verdict ?? "",
    }));
  }, [scoredSessions]);

  const hasDemoSamples = sessions.some((s) => s.is_demo_sample);

  const gridStroke = isDark ? "#334155" : "#cbd5e1";
  const axisStroke = isDark ? "#475569" : "#94a3b8";
  const tickFill = isDark ? "#cbd5e1" : "#334155";
  const lineStroke = isDark ? "#2dd4bf" : "#0d9488";
  const areaAccent = isDark ? "#818cf8" : "#4f46e5";
  const dotFill = isDark ? "#34d399" : "#059669";

  return (
    <div className="mx-auto w-full max-w-[1680px] space-y-6 px-4 py-6 sm:px-6 md:px-8 lg:py-8">
      {/* Header */}
      <div className="flex flex-col items-start justify-between gap-4 md:flex-row md:items-end">
        <div>
          <div className="mb-3 inline-flex items-center gap-2 rounded-full border border-brand-border bg-brand-strong px-3 py-1 text-xs font-semibold text-brand-ink">
            <History className="h-3.5 w-3.5 text-brand-solid" />
            <span>Progress Tracking &amp; Past Scorecards</span>
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl lg:text-4xl dark:text-white">
            Progress History
          </h1>
          <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400">
            {user
              ? `Showing saved mock interviews for ${user.displayName || user.email}.`
              : "Showing local demo preview — sign in with Google to sync history across devices."}
          </p>
        </div>

        <div className="flex w-full flex-col gap-2.5 sm:w-auto sm:flex-row">
          <button
            type="button"
            onClick={() => void handleLoadDemoHistory()}
            disabled={busyDemo}
            className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-brand-border bg-brand-strong px-4 py-2 text-xs font-bold text-brand-ink shadow-2xs transition hover:opacity-90 disabled:opacity-50"
          >
            {busyDemo ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <FlaskConical className="h-3.5 w-3.5 text-brand-solid" />
            )}
            <span>Load Sample History (Demo)</span>
          </button>

          {hasDemoSamples && (
            <button
              type="button"
              onClick={() => void handleClearDemoHistory()}
              disabled={busyDemo}
              className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 transition hover:border-gap-border hover:bg-gap-surface hover:text-gap-ink disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>Clear Sample Data</span>
            </button>
          )}
        </div>
      </div>

      {message && (
        <div className="rounded-xl border border-slate-300/80 bg-white px-4 py-2.5 text-xs font-medium text-slate-700 shadow-2xs dark:border-slate-800 dark:bg-slate-900/75 dark:text-slate-300">
          {message}
        </div>
      )}

      {/* 4-Column KPI Stat Tiles (2×2 on mobile) */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {[
          {
            label: "Total Sessions",
            value: String(kpis.total),
            icon: Activity,
            cardAccent: "border-t-brand-solid border-brand-border/80",
            chip: "bg-brand-solid text-white dark:text-slate-950",
            labelInk: "text-brand-ink",
          },
          {
            label: "Average Score",
            value: kpis.avg === "—" ? "—" : `${kpis.avg}/10`,
            icon: BarChart3,
            cardAccent: "border-t-tech-solid border-tech-border/80",
            chip: "bg-tech-solid text-white dark:text-slate-950",
            labelInk: "text-tech-ink",
          },
          {
            label: "Latest Score",
            value: kpis.latest === "—" ? "—" : `${kpis.latest}/10`,
            icon: TrendingUp,
            cardAccent: "border-t-strength-solid border-strength-border/80",
            chip: "bg-strength-solid text-white dark:text-slate-950",
            labelInk: "text-strength-ink",
          },
          {
            label: "Best Score",
            value: kpis.best === "—" ? "—" : `${kpis.best}/10`,
            icon: Trophy,
            cardAccent: "border-t-probe-solid border-probe-border/80",
            chip: "bg-probe-solid text-white dark:text-slate-950",
            labelInk: "text-probe-ink",
          },
        ].map(({ label, value, icon: Icon, cardAccent, chip, labelInk }) => (
          <div
            key={label}
            className={`flex min-w-0 items-center justify-between gap-3 overflow-hidden rounded-2xl border border-t-[3px] bg-white p-4 shadow-sm sm:p-5 dark:bg-slate-900/75 ${cardAccent}`}
          >
            <div className="min-w-0">
              <p className={`truncate text-xs font-semibold ${labelInk}`}>
                {label}
              </p>
              <p className="mt-1 text-xl font-bold tracking-tight text-slate-900 tabular-nums sm:text-2xl dark:text-white">
                {value}
              </p>
            </div>
            <div
              className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl shadow-2xs ${chip}`}
            >
              <Icon className="h-5 w-5" />
            </div>
          </div>
        ))}
      </div>

      {/* Prominent Score Trend Chart (Line + crisp Teal/Indigo gradient area) */}
      <div className="min-w-0 overflow-hidden rounded-2xl border border-slate-300/80 border-t-[3px] border-t-tech-solid bg-white p-5 shadow-sm sm:p-6 dark:border-slate-800 dark:border-t-tech-solid dark:bg-slate-900/75 dark:shadow-xl">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-tech-solid text-white dark:text-slate-950">
              <TrendingUp className="h-4 w-4" />
            </span>
            <h2 className="text-base font-semibold text-slate-900 dark:text-white">
              Overall Score Trend (0–10)
            </h2>
          </div>
          <span className="rounded-full border border-slate-300/80 bg-slate-50 px-2.5 py-0.5 text-xs font-medium text-slate-700 tabular-nums dark:border-slate-700 dark:bg-slate-950/60 dark:text-slate-300">
            {chartData.length} evaluated session
            {chartData.length === 1 ? "" : "s"}
          </span>
        </div>

        {chartData.length === 0 ? (
          <div className="flex h-60 flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 bg-slate-50/80 px-4 text-center dark:border-slate-700 dark:bg-slate-950/40">
            <Award className="mb-2 h-8 w-8 text-slate-400 dark:text-slate-500" />
            <p className="text-sm font-medium text-slate-800 dark:text-slate-300">
              No evaluated sessions yet
            </p>
            <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
              Complete a mock interview or click{" "}
              <span className="font-semibold text-brand-ink">
                Load Sample History (Demo)
              </span>{" "}
              to preview the progress chart.
            </p>
          </div>
        ) : (
          <div className="h-[260px] min-h-[260px] w-full min-w-0 sm:h-[290px] sm:min-h-[290px]">
            {/* Explicit height/min-height keeps Recharts ResponsiveContainer non-zero across all breakpoints */}
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart
                data={chartData}
                margin={{ top: 12, right: 18, left: -14, bottom: 4 }}
              >
                <defs>
                  <linearGradient id="scoreAreaGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop
                      offset="0%"
                      stopColor={areaAccent}
                      stopOpacity={isDark ? 0.3 : 0.22}
                    />
                    <stop
                      offset="55%"
                      stopColor={lineStroke}
                      stopOpacity={isDark ? 0.14 : 0.12}
                    />
                    <stop offset="100%" stopColor={lineStroke} stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke={gridStroke} />
                <XAxis
                  dataKey="label"
                  tick={{ fill: tickFill, fontSize: 12, fontWeight: 500 }}
                  axisLine={{ stroke: axisStroke }}
                  tickLine={false}
                />
                <YAxis
                  domain={[0, 10]}
                  ticks={[0, 2, 4, 6, 8, 10]}
                  tick={{ fill: tickFill, fontSize: 12, fontWeight: 500 }}
                  axisLine={{ stroke: axisStroke }}
                  tickLine={false}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: isDark ? "#0f172a" : "#ffffff",
                    borderColor: isDark ? "#818cf8" : "#4f46e5",
                    borderWidth: "1px",
                    borderRadius: "10px",
                    fontSize: "12px",
                    color: isDark ? "#f1f5f9" : "#0f172a",
                    boxShadow: "0 10px 25px rgba(15, 23, 42, 0.14)",
                  }}
                  labelStyle={{
                    fontWeight: 700,
                    color: isDark ? "#c7d2fe" : "#3730a3",
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="score"
                  stroke="none"
                  fill="url(#scoreAreaGrad)"
                  tooltipType="none"
                  isAnimationActive={false}
                />
                <Line
                  type="monotone"
                  dataKey="score"
                  name="Overall Score"
                  stroke={lineStroke}
                  strokeWidth={3}
                  dot={{
                    r: 5,
                    fill: dotFill,
                    stroke: isDark ? "#0f172a" : "#ffffff",
                    strokeWidth: 2.5,
                  }}
                  activeDot={{
                    r: 7,
                    fill: areaAccent,
                    stroke: isDark ? "#0f172a" : "#ffffff",
                    strokeWidth: 2,
                  }}
                />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>

      {/* Session Cards */}
      <div>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-900 tabular-nums dark:text-white">
            Saved Sessions ({sessions.length})
          </h2>
          <Link
            href="/"
            className="text-xs font-bold text-brand-ink hover:opacity-80"
          >
            + New Interview
          </Link>
        </div>

        {loading ? (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {[1, 2, 3].map((i) => (
              <div
                key={i}
                className="h-36 animate-pulse rounded-2xl bg-slate-200/70 dark:bg-slate-800/50"
              />
            ))}
          </div>
        ) : sessions.length === 0 ? (
          <div className="rounded-2xl border border-slate-300/80 bg-white p-8 text-center text-sm text-slate-600 dark:border-slate-800 dark:bg-slate-900/40 dark:text-slate-400">
            Your completed interviews and blueprints will appear here.
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {sessions.map((session) => {
              const score =
                session.overall_score ?? session.evaluation?.overall_score;
              const verdict = session.verdict ?? session.evaluation?.verdict;
              const scoreTone =
                typeof score !== "number"
                  ? "text-slate-700 dark:text-slate-300"
                  : score >= 7.5
                  ? "text-strength-ink"
                  : score >= 5.5
                  ? "text-probe-ink"
                  : "text-gap-ink";
              return (
                <button
                  key={session.id}
                  type="button"
                  onClick={() => handleOpenSession(session)}
                  className="group flex min-w-0 cursor-pointer flex-col justify-between rounded-2xl border border-slate-300/80 bg-white p-5 text-left shadow-sm transition hover:border-brand-border hover:shadow-md dark:border-slate-800 dark:bg-slate-900/75 dark:hover:border-brand-border dark:hover:bg-slate-900"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-bold text-slate-900 dark:text-white">
                            {session.candidate_name}
                          </span>
                          {session.is_demo_sample && (
                            <span className="rounded-md border border-tech-border bg-tech-surface px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-tech-ink">
                              Demo
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                          {session.createdAt
                            ? session.createdAt.toLocaleDateString(undefined, {
                                year: "numeric",
                                month: "short",
                                day: "numeric",
                              })
                            : "Recent session"}
                        </p>
                      </div>

                      {typeof score === "number" ? (
                        <div className="shrink-0 text-right tabular-nums">
                          <span className={`text-xl font-bold ${scoreTone}`}>
                            {score.toFixed(1)}
                          </span>
                          <span className="text-[11px] font-medium text-slate-500">
                            /10
                          </span>
                        </div>
                      ) : (
                        <span className="shrink-0 rounded-md border border-slate-300 bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-700 tabular-nums dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                          Match {session.match_score}
                        </span>
                      )}
                    </div>

                    {verdict && (
                      <span
                        className={`mt-3 inline-flex rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${getVerdictBadge(
                          verdict
                        )}`}
                      >
                        {verdict}
                      </span>
                    )}
                  </div>

                  <div className="mt-4 flex items-center justify-between gap-2 border-t border-slate-200/80 pt-3 text-xs text-slate-600 dark:border-slate-800/80 dark:text-slate-400">
                    <span className="truncate">{session.resume_filename}</span>
                    <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-bold text-brand-ink transition group-hover:translate-x-0.5">
                      {session.evaluation ? "Open Scorecard" : "Resume"}
                      <ArrowRight className="h-3 w-3" />
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
