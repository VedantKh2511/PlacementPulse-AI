"use client";

/**
 * Live Coding Arena backed by `@monaco-editor/react` (dynamically imported with `ssr: false`
 * because Monaco requires browser DOM globals).
 * Supports 3 curated placement problems across Python, Java, C++, and JavaScript, live Light/Dark
 * theme synchronization (`light` <-> `vs-dark`), and emits `code_snapshot` payloads to Arjun.
 */
import { useState } from "react";
import dynamic from "next/dynamic";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Code2,
  Loader2,
  RotateCcw,
  Send,
  WrapText,
} from "lucide-react";
import { useTheme } from "@/components/ThemeProvider";
import codingProblemsData from "@/data/codingProblems.json";

// Disable SSR because Monaco Editor relies on browser DOM globals (`window`, `document`)
const MonacoEditor = dynamic(() => import("@monaco-editor/react"), {
  ssr: false,
  loading: () => (
    <div className="flex h-full min-h-[300px] items-center justify-center bg-slate-50 text-xs text-slate-500 dark:bg-[#1e1e1e] dark:text-slate-400">
      <Loader2 className="mr-2 h-4 w-4 animate-spin text-teal-600 dark:text-cyan-400" />
      <span>Loading Monaco Editor...</span>
    </div>
  ),
});

export type CodingLanguage = "python" | "java" | "cpp" | "javascript";

export interface CodingProblemExample {
  input: string;
  output: string;
  explanation?: string;
}

export interface CodingProblem {
  id: string;
  title: string;
  difficulty: "Easy" | "Medium" | "Hard";
  prompt: string;
  constraints: string[];
  examples: CodingProblemExample[];
  starterCode: Record<CodingLanguage, string>;
}

const PROBLEMS = codingProblemsData as CodingProblem[];

const LANGUAGE_LABELS: Record<CodingLanguage, string> = {
  python: "Python",
  java: "Java",
  cpp: "C++",
  javascript: "JavaScript",
};

const DIFFICULTY_STYLES: Record<CodingProblem["difficulty"], string> = {
  Easy: "bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-500/30",
  Medium: "bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:ring-amber-500/30",
  Hard: "bg-rose-50 text-rose-700 ring-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:ring-rose-500/30",
};

interface LiveCodingArenaProps {
  isConnected: boolean;
  snapshotCount: number;
  selectedProblemIndex?: number;
  onSelectProblemIndex?: (index: number) => void;
  onShareSnapshot: (payload: {
    language: CodingLanguage;
    problem: string;
    code: string;
  }) => void;
}

export function LiveCodingArena({
  isConnected,
  snapshotCount,
  selectedProblemIndex,
  onSelectProblemIndex,
  onShareSnapshot,
}: LiveCodingArenaProps) {
  const { theme } = useTheme();
  const [internalIndex, setInternalIndex] = useState(0);
  const problemIndex =
    typeof selectedProblemIndex === "number"
      ? selectedProblemIndex
      : internalIndex;
  const setProblemIndex = (idx: number) => {
    setInternalIndex(idx);
    onSelectProblemIndex?.(idx);
  };

  const [language, setLanguage] = useState<CodingLanguage>("python");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [promptCollapsed, setPromptCollapsed] = useState(false);
  const [wordWrap, setWordWrap] = useState(true);
  const [justShared, setJustShared] = useState(false);

  // Key drafts by `problem.id::language` so switching problems/languages preserves typed code
  const problem = PROBLEMS[problemIndex] ?? PROBLEMS[0];
  const draftKey = `${problem.id}::${language}`;
  const code = drafts[draftKey] ?? problem.starterCode[language];

  const handleCodeChange = (nextVal: string | undefined) => {
    setDrafts((prev) => ({
      ...prev,
      [draftKey]: nextVal ?? "",
    }));
  };

  /** Reset only the currently active problem + language back to starter boilerplate. */
  const handleResetCode = () => {
    setDrafts((prev) => ({
      ...prev,
      [draftKey]: problem.starterCode[language],
    }));
  };

  /** Forward current code buffer to `/interview` so Arjun asks a focused verbal review question. */
  const handleShare = () => {
    if (!code.trim()) return;
    onShareSnapshot({
      language,
      problem: problem.title,
      code,
    });
    setJustShared(true);
    window.setTimeout(() => setJustShared(false), 1800);
  };

  return (
    <div className="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm dark:border-slate-800/90 dark:bg-slate-900/75 dark:shadow-xl">
      {/* Top Bar: Problem Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3.5 py-2.5 sm:px-4 dark:border-slate-800/80 dark:bg-slate-950/60">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-400 dark:ring-emerald-500/30">
            <Code2 className="h-4 w-4" />
          </div>
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-300">
            Live Coding Arena
          </span>
        </div>

        <div className="no-scrollbar flex max-w-full items-center gap-1.5 overflow-x-auto">
          {PROBLEMS.map((p, idx) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setProblemIndex(idx)}
              className={`shrink-0 cursor-pointer whitespace-nowrap rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                idx === problemIndex
                  ? "border-teal-600/40 bg-teal-600/10 text-teal-800 dark:border-cyan-400/60 dark:bg-cyan-500/15 dark:text-cyan-200"
                  : "border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:text-slate-900 dark:border-slate-800 dark:bg-slate-900/80 dark:text-slate-400 dark:hover:border-slate-700 dark:hover:text-slate-200"
              }`}
            >
              {idx + 1}. {p.title.split(" ").slice(0, 2).join(" ")}
            </button>
          ))}
        </div>
      </div>

      {/* Problem Statement (Collapsible) */}
      <div className="border-b border-slate-200 bg-white px-3.5 py-3 sm:px-4 dark:border-slate-800/80 dark:bg-slate-950/35">
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 className="truncate text-sm font-semibold text-slate-900 dark:text-white">
              {problem.title}
            </h2>
            <span
              className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1 ${
                DIFFICULTY_STYLES[problem.difficulty]
              }`}
            >
              {problem.difficulty}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setPromptCollapsed((prev) => !prev)}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/80 dark:hover:text-slate-200"
          >
            <span>{promptCollapsed ? "Show" : "Hide"}</span>
            {promptCollapsed ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronUp className="h-3.5 w-3.5" />
            )}
          </button>
        </div>

        {!promptCollapsed && (
          <div className="mt-2.5 max-h-40 space-y-2.5 overflow-y-auto pr-1 text-xs leading-relaxed text-slate-700 dark:text-slate-300">
            <p>{problem.prompt}</p>

            <div className="grid gap-2 sm:grid-cols-2">
              {problem.examples.map((ex, idx) => (
                <div
                  key={idx}
                  className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 font-mono text-[11px] dark:border-slate-800/90 dark:bg-slate-950/70"
                >
                  <div className="break-words text-slate-600 dark:text-slate-400">
                    <span className="font-sans font-semibold text-slate-800 dark:text-slate-300">
                      Example {idx + 1}:
                    </span>{" "}
                    {ex.input}
                  </div>
                  <div className="mt-0.5 text-emerald-700 dark:text-emerald-300">
                    Output: {ex.output}
                  </div>
                </div>
              ))}
            </div>

            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
              {problem.constraints.map((c, idx) => (
                <span key={idx}>&bull; {c}</span>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Editor Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-100/80 px-3.5 py-2 sm:px-4 dark:border-slate-800/80 dark:bg-[#18181b]">
        <div className="flex items-center gap-1.5">
          <label htmlFor="coding-lang" className="sr-only">
            Language
          </label>
          <select
            id="coding-lang"
            value={language}
            onChange={(e) => setLanguage(e.target.value as CodingLanguage)}
            className="min-h-[36px] cursor-pointer rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 focus:border-teal-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:focus:border-cyan-500/70"
          >
            {(Object.keys(LANGUAGE_LABELS) as CodingLanguage[]).map((lang) => (
              <option key={lang} value={lang}>
                {LANGUAGE_LABELS[lang]}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => setWordWrap((prev) => !prev)}
            title="Toggle line wrapping"
            className={`inline-flex min-h-[36px] cursor-pointer items-center gap-1 rounded-lg border px-2 py-1 text-xs transition ${
              wordWrap
                ? "border-teal-600/30 bg-teal-600/10 text-teal-800 dark:border-cyan-500/30 dark:bg-cyan-500/10 dark:text-cyan-300"
                : "border-slate-300 bg-white text-slate-600 hover:text-slate-900 dark:border-slate-700/80 dark:bg-slate-900/70 dark:text-slate-400"
            }`}
          >
            <WrapText className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={handleResetCode}
            title="Reset to starter boilerplate"
            className="inline-flex min-h-[36px] cursor-pointer items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-600 transition hover:border-slate-400 hover:text-slate-900 dark:border-slate-700/80 dark:bg-slate-900/70 dark:text-slate-400 dark:hover:border-slate-600 dark:hover:text-slate-200"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Reset</span>
          </button>
        </div>

        <button
          type="button"
          onClick={handleShare}
          disabled={!isConnected || !code.trim()}
          title={
            isConnected
              ? "Send your code snapshot to Arjun for a quick verbal edge-case / complexity question"
              : "Connect the call first to share code with Arjun"
          }
          className={`inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg px-3.5 py-1.5 text-xs font-semibold text-white transition disabled:cursor-not-allowed disabled:opacity-45 dark:text-slate-950 ${
            justShared
              ? "bg-emerald-600 dark:bg-emerald-500"
              : "bg-teal-600 hover:bg-teal-700 dark:bg-gradient-to-r dark:from-cyan-500 dark:to-emerald-500 dark:hover:brightness-110"
          }`}
        >
          {justShared ? (
            <>
              <CheckCircle2 className="h-3.5 w-3.5" />
              <span>Snapshot Sent!</span>
            </>
          ) : (
            <>
              <Send className="h-3.5 w-3.5" />
              <span>Share Code Snapshot</span>
              {snapshotCount > 0 && (
                <span className="ml-0.5 rounded-full bg-white/25 px-1.5 text-[10px] tabular-nums dark:bg-slate-950/25">
                  {snapshotCount}
                </span>
              )}
            </>
          )}
        </button>
      </div>

      {/* Monaco Editor (live theme switching: light / vs-dark) */}
      <div className="h-[340px] w-full bg-white sm:h-[400px] lg:h-[440px] dark:bg-[#1e1e1e]">
        <MonacoEditor
          height="100%"
          language={language}
          theme={theme === "dark" ? "vs-dark" : "light"}
          value={code}
          onChange={handleCodeChange}
          options={{
            fontSize: 13,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            wordWrap: wordWrap ? "on" : "off",
            automaticLayout: true,
            tabSize: language === "python" ? 4 : 2,
            padding: { top: 12, bottom: 12 },
          }}
        />
      </div>
    </div>
  );
}
