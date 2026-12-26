"use client";

/**
 * Blueprint Setup route (`/`).
 * Uploads a Resume PDF + Job Description to `POST /api/analyze-fit`, handles `cache_fallback`
 * and clean retry UI on transient 503s, renders the Match & Risk Matrix + 4 Tailored Opening
 * Questions, and hands the active blueprint off to `/interview` via `sessionStorage`.
 */
import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  FileText,
  FlaskConical,
  Loader2,
  Mic,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Target,
  Upload,
  X,
} from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import {
  listInterviewSessions,
  saveInterviewSession,
  type FitAnalysis,
  type InterviewSession,
  type QuestionCategory,
} from "@/lib/sessions";
import {
  buildSampleResumePdf,
  SAMPLE_JOB_DESCRIPTION,
} from "@/lib/sampleData";

const BACKEND_URL =
  process.env.NEXT_PUBLIC_BACKEND_URL?.replace(/\/$/, "") ||
  "http://localhost:8000";

const CATEGORY_STYLES: Record<
  QuestionCategory,
  { badge: string; border: string; stripe: string }
> = {
  Resume: {
    badge: "bg-brand-strong text-brand-ink border border-brand-border",
    border:
      "border-slate-200 hover:border-brand-border dark:border-slate-800 dark:hover:border-brand-border",
    stripe: "border-t-[3px] border-t-brand-solid",
  },
  Technical: {
    badge: "bg-tech-strong text-tech-ink border border-tech-border",
    border:
      "border-slate-200 hover:border-tech-border dark:border-slate-800 dark:hover:border-tech-border",
    stripe: "border-t-[3px] border-t-tech-solid",
  },
  Coding: {
    badge: "bg-strength-strong text-strength-ink border border-strength-border",
    border:
      "border-slate-200 hover:border-strength-border dark:border-slate-800 dark:hover:border-strength-border",
    stripe: "border-t-[3px] border-t-strength-solid",
  },
  HR: {
    badge: "bg-probe-strong text-probe-ink border border-probe-border",
    border:
      "border-slate-200 hover:border-probe-border dark:border-slate-800 dark:hover:border-probe-border",
    stripe: "border-t-[3px] border-t-probe-solid",
  },
};

/** Translate raw backend/network errors (especially Gemini 503 overload dicts) into clean UI copy. */
function formatApiErrorMessage(raw: string): string {
  const cleaned = raw.trim();
  const lower = cleaned.toLowerCase();
  if (
    lower.includes("503") ||
    lower.includes("unavailable") ||
    lower.includes("high demand") ||
    lower.includes("overloaded") ||
    lower.includes("resource_exhausted") ||
    lower.includes("429")
  ) {
    return "The AI model is temporarily busy due to high demand. Please wait a moment and click Try Again.";
  }
  const withoutDict = cleaned.replace(/\{['"]error['"][\s\S]*$/i, "").trim();
  if (!withoutDict || withoutDict.length > 220) {
    return "Unable to analyze the resume right now. Please try again shortly.";
  }
  return withoutDict.replace(/^gemini analysis failed:\s*/i, "");
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Map a 0-100 resume-to-JD match score to its semantic badge and ring colors. */
function getScoreMeta(score: number) {
  if (score >= 75) {
    return {
      label: "Strong Fit",
      stroke: "#059669",
      text: "text-strength-ink",
      pill: "bg-strength-strong text-strength-ink border border-strength-border",
    };
  }
  if (score >= 50) {
    return {
      label: "Moderate Fit",
      stroke: "#d97706",
      text: "text-probe-ink",
      pill: "bg-probe-strong text-probe-ink border border-probe-border",
    };
  }
  return {
    label: "Stretch Role",
    stroke: "#e11d48",
    text: "text-gap-ink",
    pill: "bg-gap-strong text-gap-ink border border-gap-border",
  };
}

/** SVG circular progress gauge displaying the 0-100 Resume-to-JD Match Score. */
function ScoreRing({ score }: { score: number }) {
  const clamped = Math.max(0, Math.min(100, score));
  const radius = 38;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (clamped / 100) * circumference;
  const meta = getScoreMeta(clamped);

  return (
    <div className="relative flex h-24 w-24 shrink-0 items-center justify-center">
      <svg className="h-24 w-24 -rotate-90" viewBox="0 0 96 96">
        <circle
          cx="48"
          cy="48"
          r={radius}
          fill="none"
          className="stroke-slate-200 dark:stroke-slate-700/70"
          strokeWidth="8"
        />
        <circle
          cx="48"
          cy="48"
          r={radius}
          fill="none"
          stroke={meta.stroke}
          strokeWidth="8"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          className="transition-all duration-700 ease-out"
        />
      </svg>
      <div className="absolute flex flex-col items-center">
        <span
          className={`text-2xl font-bold tracking-tight tabular-nums ${meta.text}`}
        >
          {clamped}
        </span>
        <span className="text-[10px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
          / 100
        </span>
      </div>
    </div>
  );
}

export default function HomePage() {
  const router = useRouter();
  const { user } = useAuth();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);

  const [resumeFile, setResumeFile] = useState<File | null>(null);
  const [resumeNameLabel, setResumeNameLabel] = useState<string>("resume.pdf");
  const [jobDescription, setJobDescription] = useState<string>("");
  const [isDragging, setIsDragging] = useState<boolean>(false);

  const [analyzing, setAnalyzing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<FitAnalysis | null>(null);

  const [savingSession, setSavingSession] = useState<boolean>(false);
  const [savedSessionId, setSavedSessionId] = useState<string | null>(null);
  const [saveWarning, setSaveWarning] = useState<string | null>(null);

  const [sessions, setSessions] = useState<InterviewSession[]>([]);
  const [loadingSessions, setLoadingSessions] = useState<boolean>(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);

  const fetchSessions = useCallback(async () => {
    if (!user) {
      setSessions([]);
      setSessionsError(null);
      return;
    }
    setLoadingSessions(true);
    setSessionsError(null);
    try {
      const items = await listInterviewSessions(user.uid, 8);
      setSessions(items);
    } catch (err) {
      setSessionsError(
        err instanceof Error
          ? err.message
          : "Could not load saved sessions from Firestore."
      );
    } finally {
      setLoadingSessions(false);
    }
  }, [user]);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    listInterviewSessions(user.uid, 8)
      .then((items) => {
        if (!cancelled) {
          setSessions(items);
          setSessionsError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setSessionsError(
            err instanceof Error
              ? err.message
              : "Could not load saved sessions from Firestore."
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [user]);

  const handleSelectFile = (file: File | null) => {
    setError(null);
    if (!file) return;
    const isPdf =
      file.type === "application/pdf" ||
      file.name.toLowerCase().endsWith(".pdf");
    if (!isPdf) {
      setError("Please upload a valid PDF (.pdf) resume file.");
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setError("Resume PDF must be smaller than 10 MB.");
      return;
    }
    setResumeFile(file);
    setResumeNameLabel(file.name);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0] ?? null;
    handleSelectFile(file);
  };

  /** Populate the form with the in-memory Aarav Mehta PDF and sample SDE II job description. */
  const handleLoadSample = () => {
    setError(null);
    const samplePdf = buildSampleResumePdf();
    setResumeFile(samplePdf);
    setResumeNameLabel(samplePdf.name);
    setJobDescription(SAMPLE_JOB_DESCRIPTION);
    setSavedSessionId(null);
    setSaveWarning(null);
  };

  /** Upload Resume PDF + JD to FastAPI `/api/analyze-fit` and display the Match & Risk Matrix. */
  const handleAnalyze = async () => {
    setError(null);
    setSaveWarning(null);
    setSavedSessionId(null);

    if (!resumeFile) {
      setError(
        "Please upload a Resume PDF (or click Load Sample Resume & JD)."
      );
      return;
    }
    if (jobDescription.trim().length < 20) {
      setError(
        "Please paste a target Job Description (at least 20 characters)."
      );
      return;
    }

    setAnalyzing(true);
    try {
      const formData = new FormData();
      formData.append("resume", resumeFile);
      formData.append("job_description", jobDescription.trim());

      const res = await fetch(`${BACKEND_URL}/api/analyze-fit`, {
        method: "POST",
        body: formData,
      });

      if (!res.ok) {
        let detail = `Server returned ${res.status}`;
        try {
          const errJson = (await res.json()) as { detail?: string };
          if (errJson.detail) detail = errJson.detail;
        } catch {
          // ignore JSON parse failure
        }
        throw new Error(detail);
      }

      const data = (await res.json()) as FitAnalysis;
      setAnalysis(data);

      setTimeout(() => {
        resultsRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      }, 100);
    } catch (err) {
      const msg =
        err instanceof Error
          ? formatApiErrorMessage(err.message)
          : "Analysis failed. Make sure the FastAPI backend is running on port 8000.";
      setError(msg);
    } finally {
      setAnalyzing(false);
    }
  };

  /**
   * Persist the blueprint to Firestore (when signed in), stash the active blueprint in
   * `sessionStorage` so `/interview` can read it without URL size limits, and navigate to `/interview`.
   */
  const handleStartMockInterview = async () => {
    if (!analysis) return;
    setSaveWarning(null);

    let sessionId = savedSessionId;
    if (user && !sessionId) {
      setSavingSession(true);
      try {
        sessionId = await saveInterviewSession(user.uid, {
          candidate_name: analysis.candidate_name,
          match_score: analysis.match_score,
          resume_filename: resumeNameLabel,
          job_description: jobDescription,
          analysis,
          status: "blueprint_ready",
        });
        setSavedSessionId(sessionId);
        void fetchSessions();
      } catch (err) {
        setSaveWarning(
          err instanceof Error
            ? `Starting interview without Firestore sync: ${err.message}`
            : "Starting interview without Firestore sync."
        );
      } finally {
        setSavingSession(false);
      }
    }

    try {
      sessionStorage.setItem(
        "placementpulse_active_blueprint",
        JSON.stringify({
          analysis,
          resumeFilename: resumeNameLabel,
          jobDescription,
          sessionId,
        })
      );
    } catch {
      // sessionStorage may be unavailable in restricted contexts
    }

    router.push("/interview");
  };

  const handleOpenSavedSession = (session: InterviewSession) => {
    setAnalysis(session.analysis);
    setResumeNameLabel(session.resume_filename);
    setJobDescription(session.job_description);
    setSavedSessionId(session.id);
    setSaveWarning(null);
    setTimeout(() => {
      resultsRef.current?.scrollIntoView({
        behavior: "smooth",
        block: "start",
      });
    }, 80);
  };

  const scoreMeta = analysis ? getScoreMeta(analysis.match_score) : null;

  return (
    <div className="mx-auto w-full max-w-[1680px] px-4 py-6 sm:px-6 md:px-8 lg:py-8">
      {/* Header Band */}
      <section className="mb-6 flex flex-col items-start justify-between gap-4 md:flex-row md:items-end lg:mb-8">
        <div className="max-w-3xl">
          <div className="mb-3 inline-flex items-center gap-2 rounded-full border border-brand-border bg-brand-strong px-3 py-1 text-xs font-semibold text-brand-ink shadow-2xs">
            <Sparkles className="h-3.5 w-3.5" />
            <span>Resume + JD &ldquo;Gap &amp; Grill&rdquo; Analyzer</span>
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl lg:text-4xl lg:leading-[1.12] dark:text-white">
            Audit your fit before the{" "}
            <span className="bg-gradient-to-r from-teal-600 to-emerald-600 bg-clip-text text-transparent dark:from-cyan-400 dark:to-emerald-400">
              interviewer grills you.
            </span>
          </h1>
          <p className="mt-2.5 text-sm leading-relaxed text-slate-600 sm:text-base dark:text-slate-400">
            Upload your resume PDF and target job description. Gemini generates
            a Match &amp; Risk Matrix exposing verified strengths, claims to
            deep-dive, and JD skill gaps — plus 4 tailored opening questions.
          </p>
        </div>

        <button
          type="button"
          onClick={handleLoadSample}
          className="inline-flex min-h-[44px] w-full shrink-0 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-800 shadow-xs transition hover:border-teal-500/60 hover:bg-slate-50 sm:w-auto dark:border-slate-700 dark:bg-slate-900/90 dark:text-slate-200 dark:hover:border-cyan-500/50 dark:hover:bg-slate-800 dark:hover:text-white"
        >
          <FlaskConical className="h-4 w-4 text-teal-600 dark:text-cyan-400" />
          <span>Load Sample Resume &amp; JD</span>
        </button>
      </section>

      {/* Balanced 12-Column Input Workspace */}
      <section className="rounded-2xl border border-slate-300/80 bg-white p-4 shadow-md shadow-slate-900/5 sm:p-6 lg:p-7 dark:border-slate-800/90 dark:bg-slate-900/60 dark:shadow-2xl dark:shadow-black/30 dark:backdrop-blur-sm">
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Resume Upload — 5 cols */}
          <div className="flex min-w-0 flex-col lg:col-span-5">
            <div className="mb-2 flex items-center justify-between">
              <label className="text-sm font-semibold text-slate-900 dark:text-slate-200">
                1. Resume (PDF)
              </label>
              <span className="text-xs text-slate-500">Max 10 MB</span>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              accept="application/pdf,.pdf"
              onChange={(e) => handleSelectFile(e.target.files?.[0] ?? null)}
              className="hidden"
            />

            <div
              onClick={() => fileInputRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleDrop}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              className={`group flex min-h-[250px] flex-1 cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed p-6 text-center transition ${
                isDragging
                  ? "border-teal-500 bg-teal-50/70 dark:border-cyan-400 dark:bg-cyan-500/10"
                  : resumeFile
                  ? "border-emerald-400 bg-emerald-50/60 hover:border-emerald-500 dark:border-emerald-500/50 dark:bg-emerald-500/5 dark:hover:border-emerald-400/70"
                  : "border-slate-300 bg-slate-50/80 hover:border-teal-400 hover:bg-teal-50/30 dark:border-slate-700 dark:bg-slate-950/60 dark:hover:border-slate-500 dark:hover:bg-slate-950/90"
              }`}
            >
              {resumeFile ? (
                <>
                  <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700 ring-1 ring-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-400 dark:ring-emerald-500/30">
                    <FileText className="h-6 w-6" />
                  </div>
                  <div className="max-w-full rounded-lg border border-emerald-200 bg-white px-3 py-1.5 shadow-2xs dark:border-emerald-500/25 dark:bg-slate-900">
                    <p className="max-w-[260px] truncate text-sm font-semibold text-slate-900 sm:max-w-xs dark:text-slate-100">
                      {resumeFile.name}
                    </p>
                  </div>
                  <p className="mt-2 text-xs text-slate-600 tabular-nums dark:text-slate-400">
                    {formatFileSize(resumeFile.size)} &middot; Ready for pypdf
                    extraction
                  </p>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setResumeFile(null);
                      if (fileInputRef.current) fileInputRef.current.value = "";
                    }}
                    className="mt-4 inline-flex min-h-[38px] cursor-pointer items-center gap-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-rose-500/40 dark:hover:text-rose-300"
                  >
                    <X className="h-3.5 w-3.5" />
                    <span>Remove file</span>
                  </button>
                </>
              ) : (
                <>
                  <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-white text-slate-500 shadow-xs ring-1 ring-slate-200 transition group-hover:text-teal-600 group-hover:ring-teal-300 dark:bg-slate-800/80 dark:text-slate-400 dark:ring-slate-700 dark:group-hover:text-cyan-400 dark:group-hover:ring-cyan-500/40">
                    <Upload className="h-6 w-6" />
                  </div>
                  <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                    Drop your resume PDF here, or{" "}
                    <span className="font-semibold text-teal-700 underline underline-offset-4 dark:text-cyan-400">
                      browse
                    </span>
                  </p>
                  <p className="mt-1.5 text-xs text-slate-500">
                    Use a text-based PDF for accurate parsing
                  </p>
                </>
              )}
            </div>
          </div>

          {/* Job Description — 7 cols */}
          <div className="flex min-w-0 flex-col lg:col-span-7">
            <div className="mb-2 flex items-center justify-between">
              <label
                htmlFor="jd-input"
                className="text-sm font-semibold text-slate-900 dark:text-slate-200"
              >
                2. Target Job Description
              </label>
              <span className="text-xs text-slate-500 tabular-nums">
                {jobDescription.trim().length} chars
              </span>
            </div>
            <textarea
              id="jd-input"
              value={jobDescription}
              onChange={(e) => setJobDescription(e.target.value)}
              placeholder="Paste the full job description — responsibilities, required stack, preferred qualifications, and role level..."
              className="min-h-[250px] flex-1 resize-none rounded-xl border border-slate-300 bg-slate-50/70 p-4 text-sm leading-relaxed text-slate-900 placeholder:text-slate-400 focus:border-teal-600 focus:bg-white focus:outline-none focus:ring-2 focus:ring-teal-600/15 dark:border-slate-700/90 dark:bg-slate-950/70 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-cyan-500/70 dark:focus:bg-slate-950 dark:focus:ring-cyan-500/20"
            />
          </div>
        </div>

        {/* Error banner — clean wrap on 360px screens */}
        {error && (
          <div className="mt-5 flex flex-col gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 sm:flex-row sm:items-center sm:justify-between dark:border-rose-500/30 dark:bg-rose-950/50 dark:text-rose-200">
            <div className="flex min-w-0 items-start gap-2.5">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
              <span className="break-words">{error}</span>
            </div>
            <button
              type="button"
              onClick={() => void handleAnalyze()}
              disabled={analyzing}
              className="inline-flex min-h-[40px] w-full shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-rose-300 bg-white px-3.5 py-1.5 text-xs font-semibold text-rose-700 transition hover:bg-rose-100 disabled:opacity-50 sm:w-auto dark:border-rose-400/40 dark:bg-rose-500/15 dark:text-rose-100 dark:hover:bg-rose-500/25"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Try Again</span>
            </button>
          </div>
        )}

        {/* Bottom Action Bar */}
        <div className="mt-6 flex flex-col items-stretch justify-between gap-4 border-t border-slate-200 pt-5 sm:flex-row sm:items-center dark:border-slate-800/80">
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {user
              ? `Signed in as ${user.displayName || user.email} — blueprints save to Firestore.`
              : "Tip: Sign in with Google from the sidebar to sync interview blueprints."}
          </p>

          <button
            type="button"
            onClick={() => void handleAnalyze()}
            disabled={analyzing}
            className="inline-flex min-h-[46px] w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-teal-600 px-6 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-teal-700 disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto dark:bg-gradient-to-r dark:from-cyan-500 dark:to-emerald-500 dark:text-slate-950 dark:shadow-lg dark:shadow-cyan-500/20 dark:hover:brightness-110"
          >
            {analyzing ? (
              <>
                <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                <span>
                  Analyzing resume &amp; JD (auto-retrying if the AI model is
                  busy)...
                </span>
              </>
            ) : (
              <>
                <Sparkles className="h-4 w-4 shrink-0" />
                <span>Analyze &amp; Generate Interview Blueprint</span>
              </>
            )}
          </button>
        </div>
      </section>

      {/* Executive Summary + Match & Risk Matrix */}
      {analysis && scoreMeta && (
        <section ref={resultsRef} className="mt-8 scroll-mt-20 space-y-6">
          {/* Full-width Executive Summary Banner */}
          <div className="flex flex-col items-start justify-between gap-5 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6 lg:flex-row lg:items-center dark:border-slate-800 dark:bg-slate-900/75 dark:shadow-xl dark:backdrop-blur-sm">
            <div className="flex min-w-0 flex-col items-start gap-4 sm:flex-row sm:items-center sm:gap-5">
              <ScoreRing score={analysis.match_score} />
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-xl font-bold tracking-tight text-slate-900 sm:text-2xl dark:text-white">
                    {analysis.candidate_name}
                  </h2>
                  <span
                    className={`rounded-full px-3 py-0.5 text-xs font-semibold ${scoreMeta.pill}`}
                  >
                    {scoreMeta.label}
                  </span>
                  {analysis.source === "cache_fallback" && (
                    <span
                      className="inline-flex flex-wrap items-center gap-1.5 rounded-full border border-probe-border bg-probe-strong px-2.5 py-0.5 text-xs font-semibold text-probe-ink"
                      title={
                        analysis.fallback_reason ??
                        "Live model busy — loaded previously generated blueprint."
                      }
                    >
                      <span>Cached result &middot; AI model busy</span>
                      <button
                        type="button"
                        onClick={() => void handleAnalyze()}
                        disabled={analyzing}
                        className="ml-0.5 inline-flex cursor-pointer items-center gap-1 rounded-full bg-white/80 px-1.5 py-0.5 text-[10px] font-bold text-probe-ink transition hover:bg-white disabled:opacity-50 dark:bg-slate-900/50 dark:hover:bg-slate-900"
                      >
                        <RefreshCw
                          className={`h-2.5 w-2.5 ${analyzing ? "animate-spin" : ""}`}
                        />
                        <span>Re-run Live</span>
                      </button>
                    </span>
                  )}
                </div>
                <p className="mt-1 text-sm text-slate-600 tabular-nums dark:text-slate-400">
                  {analysis.verified_strengths.length} verified strengths &middot;{" "}
                  {analysis.resume_claims_to_probe.length} claims to probe &middot;{" "}
                  {analysis.jd_skill_gaps.length} JD skill gaps
                </p>
                {savedSessionId && (
                  <p className="mt-1.5 inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>Saved to Firestore ({savedSessionId.slice(0, 8)}…)</span>
                  </p>
                )}
              </div>
            </div>

            <button
              type="button"
              onClick={() => void handleStartMockInterview()}
              disabled={savingSession}
              className="inline-flex min-h-[46px] w-full shrink-0 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-slate-900 px-6 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-slate-800 disabled:opacity-60 lg:w-auto dark:bg-white dark:text-slate-950 dark:shadow-lg dark:hover:bg-cyan-50"
            >
              {savingSession ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Mic className="h-4 w-4" />
              )}
              <span>Start Mock Interview</span>
              <ArrowRight className="h-4 w-4" />
            </button>
          </div>

          {saveWarning && (
            <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-950/40 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              <span>{saveWarning}</span>
            </div>
          )}

          {/* Balanced 3-Column Equal-Height Match & Risk Matrix */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
            {/* Verified Strengths */}
            <div className="flex flex-col overflow-hidden rounded-2xl border border-strength-border border-t-4 border-t-strength-solid bg-white shadow-sm dark:bg-slate-900/80">
              <div className="flex items-center gap-3 border-b border-strength-border/60 bg-strength-surface px-5 py-4">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-strength-solid text-white shadow-xs dark:text-slate-950">
                  <CheckCircle2 className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-strength-ink">
                    Verified Strengths
                  </h3>
                  <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
                    Backed by resume evidence
                  </p>
                </div>
              </div>
              <ul className="flex-1 space-y-2.5 p-4">
                {analysis.verified_strengths.map((item, idx) => (
                  <li
                    key={idx}
                    className="rounded-xl border border-strength-border/70 border-l-[3px] border-l-strength-solid bg-strength-surface/80 px-3.5 py-2.5 text-sm leading-relaxed text-slate-900 dark:bg-strength-surface dark:text-slate-100"
                  >
                    {item}
                  </li>
                ))}
              </ul>
            </div>

            {/* Claims to Deep-Dive */}
            <div className="flex flex-col overflow-hidden rounded-2xl border border-probe-border border-t-4 border-t-probe-solid bg-white shadow-sm dark:bg-slate-900/80">
              <div className="flex items-center gap-3 border-b border-probe-border/60 bg-probe-surface px-5 py-4">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-probe-solid text-white shadow-xs dark:text-slate-950">
                  <ShieldAlert className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-probe-ink">
                    Claims to Deep-Dive
                  </h3>
                  <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
                    Expect follow-up grilling
                  </p>
                </div>
              </div>
              <ul className="flex-1 space-y-2.5 p-4">
                {analysis.resume_claims_to_probe.map((item, idx) => (
                  <li
                    key={idx}
                    className="rounded-xl border border-probe-border/70 border-l-[3px] border-l-probe-solid bg-probe-surface/80 px-3.5 py-2.5 text-sm leading-relaxed text-slate-900 dark:bg-probe-surface dark:text-slate-100"
                  >
                    {item}
                  </li>
                ))}
              </ul>
            </div>

            {/* JD Skill Gaps */}
            <div className="flex flex-col overflow-hidden rounded-2xl border border-gap-border border-t-4 border-t-gap-solid bg-white shadow-sm dark:bg-slate-900/80">
              <div className="flex items-center gap-3 border-b border-gap-border/60 bg-gap-surface px-5 py-4">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gap-solid text-white shadow-xs dark:text-slate-950">
                  <Target className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-gap-ink">
                    JD Skill Gaps
                  </h3>
                  <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
                    Missing or weak coverage
                  </p>
                </div>
              </div>
              <ul className="flex-1 space-y-2.5 p-4">
                {analysis.jd_skill_gaps.map((item, idx) => (
                  <li
                    key={idx}
                    className="rounded-xl border border-gap-border/70 border-l-[3px] border-l-gap-solid bg-gap-surface/80 px-3.5 py-2.5 text-sm leading-relaxed text-slate-900 dark:bg-gap-surface dark:text-slate-100"
                  >
                    {item}
                  </li>
                ))}
              </ul>
            </div>
          </div>

          {/* 2×2 Tailored Opening Questions */}
          <div className="rounded-2xl border border-slate-300/80 bg-white p-5 shadow-sm sm:p-6 dark:border-slate-800 dark:bg-slate-900/75">
            <div className="mb-5">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                Tailored Opening Questions
              </h3>
              <p className="text-xs font-medium text-slate-600 dark:text-slate-400">
                4 initial prompts spanning Resume, Technical, Coding, and HR
              </p>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {analysis.tailored_questions.map((q, idx) => {
                const style =
                  CATEGORY_STYLES[q.category] ?? CATEGORY_STYLES.Technical;
                return (
                  <div
                    key={idx}
                    className={`rounded-xl border bg-slate-50/90 p-4 shadow-2xs transition hover:bg-white hover:shadow-sm dark:bg-slate-950/70 dark:hover:bg-slate-900 ${style.border} ${style.stripe}`}
                  >
                    <div className="mb-2.5 flex items-center justify-between gap-2">
                      <span
                        className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-bold ${style.badge}`}
                      >
                        {q.category}
                      </span>
                      <span className="truncate text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                        {q.focus_area}
                      </span>
                    </div>
                    <p className="text-sm leading-relaxed text-slate-900 dark:text-slate-100">
                      {q.question}
                    </p>
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      )}

      {/* Recent Saved Sessions (Firestore) */}
      {user && (
        <section className="mt-8 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs sm:p-6 dark:border-slate-800/90 dark:bg-slate-900/50">
          <div className="mb-4 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Clock className="h-4 w-4 text-teal-600 dark:text-cyan-400" />
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                Your Saved Interview Blueprints
              </h3>
            </div>
            <button
              type="button"
              onClick={() => void fetchSessions()}
              disabled={loadingSessions}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-slate-600 dark:hover:text-white"
            >
              <RefreshCw
                className={`h-3 w-3 ${loadingSessions ? "animate-spin" : ""}`}
              />
              <span>Refresh</span>
            </button>
          </div>

          {sessionsError ? (
            <p className="text-xs text-amber-700 dark:text-amber-300">
              Could not load Firestore sessions: {sessionsError}
            </p>
          ) : loadingSessions && sessions.length === 0 ? (
            <div className="h-16 animate-pulse rounded-xl bg-slate-100 dark:bg-slate-800/50" />
          ) : sessions.length === 0 ? (
            <p className="text-sm text-slate-600 dark:text-slate-400">
              No saved sessions yet. Run an analysis and click{" "}
              <span className="font-semibold text-slate-900 dark:text-slate-200">
                Start Mock Interview
              </span>{" "}
              to store it under{" "}
              <code className="text-xs text-teal-700 dark:text-cyan-300">
                users/&#123;uid&#125;/sessions
              </code>
              .
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
              {sessions.map((session) => {
                const meta = getScoreMeta(session.match_score);
                return (
                  <button
                    key={session.id}
                    type="button"
                    onClick={() => handleOpenSavedSession(session)}
                    className="flex min-w-0 cursor-pointer flex-col items-start rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 text-left transition hover:border-teal-400 hover:bg-white dark:border-slate-800 dark:bg-slate-950/60 dark:hover:border-cyan-500/40 dark:hover:bg-slate-900"
                  >
                    <div className="flex w-full items-center justify-between gap-2">
                      <span className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {session.candidate_name}
                      </span>
                      <span className={`text-sm font-bold tabular-nums ${meta.text}`}>
                        {session.match_score}
                      </span>
                    </div>
                    <span className="mt-1 max-w-full truncate text-xs text-slate-500 dark:text-slate-400">
                      {session.resume_filename}
                    </span>
                    <span className="mt-2 text-[11px] text-slate-400 dark:text-slate-500">
                      {session.createdAt
                        ? session.createdAt.toLocaleDateString()
                        : "Saved just now"}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
