/**
 * Interview session types and persistence helpers.
 * - Signed-in users: stores blueprints and evaluated scorecards under `users/{uid}/sessions` in Firestore.
 * - Signed-out / stage demos: falls back cleanly to `localStorage` (`placementpulse_demo_sessions`).
 * Also provides `computeAverageMetrics` for the `/results` RadarChart comparison overlay.
 */
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
  where,
  type Timestamp,
} from "firebase/firestore";
/**
 * Interview session types and persistence helpers.
 * - Signed-in users: stores blueprints and evaluated scorecards under `users/{uid}/sessions` in Firestore.
 * - Signed-out / stage demos: falls back cleanly to `localStorage` (`placementpulse_demo_sessions`).
 * Also provides `computeAverageMetrics` for the `/results` RadarChart comparison overlay.
 */
import { db } from "@/lib/firebase";

export type QuestionCategory = "Resume" | "Technical" | "Coding" | "HR";

export interface TailoredQuestion {
  category: QuestionCategory;
  question: string;
  focus_area: string;
}

export interface FitAnalysis {
  candidate_name: string;
  match_score: number;
  verified_strengths: string[];
  resume_claims_to_probe: string[];
  jd_skill_gaps: string[];
  tailored_questions: TailoredQuestion[];
  source?: "live" | "cache_fallback";
  model_used?: string | null;
  fallback_reason?: string | null;
}

export interface RubricMetric {
  score: number;
  reason: string;
}

export interface EvaluationMetrics {
  technical_knowledge: RubricMetric;
  communication: RubricMetric;
  clarity: RubricMetric;
  confidence_delivery: RubricMetric;
  relevance: RubricMetric;
  problem_solving: RubricMetric;
  resume_knowledge: RubricMetric;
}

export interface StrongestMoment {
  round: string;
  quote: string;
  why_it_worked: string;
}

export interface ImprovementMoment {
  round: string;
  quote: string;
  issue: string;
  better_model_answer: string;
}

export interface EvaluationReport {
  overall_score: number;
  verdict: string;
  metrics: EvaluationMetrics;
  strongest_moments: StrongestMoment[];
  improvement_moments: ImprovementMoment[];
  action_plan: string[];
  source?: "live" | "cache_fallback";
  model_used?: string | null;
  fallback_reason?: string | null;
}

export interface InterviewSession {
  id: string;
  candidate_name: string;
  match_score: number;
  overall_score?: number | null;
  verdict?: string | null;
  resume_filename: string;
  job_description: string;
  analysis: FitAnalysis;
  evaluation?: EvaluationReport | null;
  status: "blueprint_ready" | "in_progress" | "completed";
  is_demo_sample?: boolean;
  createdAt?: Date | null;
}

export interface CreateSessionInput {
  candidate_name: string;
  match_score: number;
  overall_score?: number | null;
  verdict?: string | null;
  resume_filename: string;
  job_description: string;
  analysis: FitAnalysis;
  evaluation?: EvaluationReport | null;
  status?: "blueprint_ready" | "in_progress" | "completed";
  is_demo_sample?: boolean;
}

export const LOCAL_DEMO_STORAGE_KEY = "placementpulse_demo_sessions";

/** Return the Firestore collection reference at `users/{uid}/sessions`. */
function getSessionsCollection(uid: string) {
  if (!db) {
    throw new Error("Firestore is not initialized.");
  }
  return collection(db, "users", uid, "sessions");
}

/**
 * Normalize a raw Firestore document into a typed `InterviewSession`.
 * Handles both Firestore `Timestamp` objects and ISO string fallbacks for local demo records.
 */
function mapSessionDoc(id: string, data: Record<string, unknown>): InterviewSession {
  const ts = data.createdAt as Timestamp | undefined;
  let createdAt: Date | null = null;
  if (ts && typeof ts.toDate === "function") {
    createdAt = ts.toDate();
  } else if (typeof data.createdAtIso === "string") {
    const parsed = new Date(data.createdAtIso);
    if (!Number.isNaN(parsed.getTime())) createdAt = parsed;
  }

  return {
    id,
    candidate_name: String(data.candidate_name ?? "Candidate"),
    match_score: Number(data.match_score ?? 0),
    overall_score:
      typeof data.overall_score === "number" ? data.overall_score : null,
    verdict: typeof data.verdict === "string" ? data.verdict : null,
    resume_filename: String(data.resume_filename ?? "resume.pdf"),
    job_description: String(data.job_description ?? ""),
    analysis: data.analysis as FitAnalysis,
    evaluation: (data.evaluation as EvaluationReport | null) ?? null,
    status: (data.status as InterviewSession["status"]) ?? "blueprint_ready",
    is_demo_sample: Boolean(data.is_demo_sample),
    createdAt,
  };
}

/** Create a new blueprint or completed interview document under `users/{uid}/sessions`. */
export async function saveInterviewSession(
  uid: string,
  input: CreateSessionInput
): Promise<string> {
  const ref = getSessionsCollection(uid);
  const docRef = await addDoc(ref, {
    candidate_name: input.candidate_name,
    match_score: input.match_score,
    overall_score: input.overall_score ?? null,
    verdict: input.verdict ?? null,
    resume_filename: input.resume_filename,
    job_description: input.job_description,
    analysis: input.analysis,
    evaluation: input.evaluation ?? null,
    status: input.status ?? "blueprint_ready",
    is_demo_sample: Boolean(input.is_demo_sample),
    createdAt: serverTimestamp(),
  });
  return docRef.id;
}

/** Attach an evaluated scorecard, overall score, and verdict to an existing Firestore session. */
export async function updateSessionEvaluation(
  uid: string,
  sessionId: string,
  evaluation: EvaluationReport
): Promise<void> {
  if (!db) {
    throw new Error("Firestore is not initialized.");
  }
  await updateDoc(doc(db, "users", uid, "sessions", sessionId), {
    evaluation,
    overall_score: evaluation.overall_score,
    verdict: evaluation.verdict,
    status: "completed",
  });
}

/** Fetch the user's most recent interview sessions ordered newest-first. */
export async function listInterviewSessions(
  uid: string,
  maxItems = 25
): Promise<InterviewSession[]> {
  const ref = getSessionsCollection(uid);
  const q = query(ref, orderBy("createdAt", "desc"), limit(maxItems));
  const snapshot = await getDocs(q);
  return snapshot.docs.map((d) =>
    mapSessionDoc(d.id, d.data() as Record<string, unknown>)
  );
}

export async function getInterviewSession(
  uid: string,
  sessionId: string
): Promise<InterviewSession | null> {
  if (!db) {
    throw new Error("Firestore is not initialized.");
  }
  const snap = await getDoc(doc(db, "users", uid, "sessions", sessionId));
  if (!snap.exists()) return null;
  return mapSessionDoc(snap.id, snap.data() as Record<string, unknown>);
}

/** Delete only demo-tagged (`is_demo_sample == true`) documents without touching real sessions. */
export async function clearDemoSessionsFirestore(uid: string): Promise<number> {
  const ref = getSessionsCollection(uid);
  const q = query(ref, where("is_demo_sample", "==", true));
  const snapshot = await getDocs(q);
  await Promise.all(snapshot.docs.map((d) => deleteDoc(d.ref)));
  return snapshot.size;
}

// ---------------------------------------------------------------------------
// Local demo storage helpers (used when signed out or for stage previews)
// ---------------------------------------------------------------------------

/** Generate 3 realistic sample sessions (5.8 -> 6.9 -> 8.1) to preview trend charts and overlays. */
export function buildDemoSessions(): InterviewSession[] {
  const now = Date.now();
  const daysAgo = (d: number) => new Date(now - d * 24 * 60 * 60 * 1000);

  const baseAnalysis = (score: number): FitAnalysis => ({
    candidate_name: "Aarav Mehta",
    match_score: score,
    verified_strengths: [
      "Strong full-stack production track record with Next.js, TypeScript, and FastAPI.",
      "Demonstrated PostgreSQL query tuning (6.1s down to 1.4s).",
      "Clear experience building real-time WebSocket workflows.",
    ],
    resume_claims_to_probe: [
      "Webhook pipeline scaling to 1,200 req/s at p95 under 180ms.",
      "42% reduction in finance team close time via reconciliation dashboard.",
      "Zero-downtime Docker rolling updates.",
    ],
    jd_skill_gaps: [
      "Production Kubernetes (EKS/GKE) and Terraform IaC.",
      "Event-driven workflows with Kafka or AWS SQS.",
      "Observability stack (OpenTelemetry, Prometheus, Grafana).",
    ],
    tailored_questions: [
      {
        category: "Resume",
        question: "Walk me through the bottleneck you hit scaling webhooks to 1,200 req/s.",
        focus_area: "High-throughput scaling",
      },
      {
        category: "Technical",
        question: "How would you replace a Redis list queue with Kafka for replayability?",
        focus_area: "Distributed messaging",
      },
      {
        category: "Coding",
        question: "Implement sliding window p95 latency without sorting each window.",
        focus_area: "Data structures",
      },
      {
        category: "HR",
        question: "Tell me about a time you unblocked a junior engineer under deadline pressure.",
        focus_area: "Mentorship & ownership",
      },
    ],
    source: "live",
    model_used: "demo-sample",
  });

  return [
    {
      id: "demo-session-1",
      candidate_name: "Aarav Mehta",
      match_score: 72,
      overall_score: 5.8,
      verdict: "Needs Targeted Prep",
      resume_filename: "Aarav_Mehta_Resume.pdf",
      job_description: "SDE II (Full-Stack) — Practice Run 1",
      analysis: baseAnalysis(72),
      status: "completed",
      is_demo_sample: true,
      createdAt: daysAgo(12),
      evaluation: {
        overall_score: 5.8,
        verdict: "Needs Targeted Prep",
        metrics: {
          technical_knowledge: { score: 6, reason: "Solid CRUD/API basics, but hesitated on Kafka consumer groups." },
          communication: { score: 6, reason: "Polite tone, though answers wandered before landing the key point." },
          clarity: { score: 5, reason: "Missed concrete numbers when describing webhook retries." },
          confidence_delivery: { score: 5, reason: "Frequent pauses when probed on production failures." },
          relevance: { score: 7, reason: "Most examples connected reasonably well to backend roles." },
          problem_solving: { score: 5, reason: "Started with O(n^2) Two Sum and needed a hint for hashing." },
          resume_knowledge: { score: 7, reason: "Remembered the FastAPI stack well but skipped indexing trade-offs." },
        },
        strongest_moments: [
          { round: "Resume Deep-Dive", quote: "I moved invoice reconciliation checks to async workers so the UI never blocked.", why_it_worked: "Showed user-focused engineering intuition." },
          { round: "HR & Behavioral", quote: "I paired with our junior dev on Playwright smoke tests before release.", why_it_worked: "Good signal of collaborative mentorship." },
        ],
        improvement_moments: [
          { round: "Live Coding", quote: "I'll loop i and j across nums to check pairs.", issue: "O(n^2) brute force and duplicate-index bug.", better_model_answer: "Use a single-pass hash map storing value -> index, checking target - num before inserting so each index is used at most once in O(n)." },
          { round: "Technical & Aptitude", quote: "We'd just retry failed webhooks in Redis forever.", issue: "Risks infinite poison-pill loops and queue starvation.", better_model_answer: "Use exponential backoff with jitter, idempotency keys, and a dead-letter queue with alerting after N retries." },
        ],
        action_plan: [
          "Practice single-pass hash map and two-heap sliding window problems for O(n)/O(n log k) speed.",
          "Study dead-letter queues, idempotency, and Kafka vs Redis Streams trade-offs.",
          "Structure system explanations using Context → Bottleneck → Fix → Metric.",
        ],
        source: "live",
        model_used: "demo-sample",
      },
    },
    {
      id: "demo-session-2",
      candidate_name: "Aarav Mehta",
      match_score: 75,
      overall_score: 6.9,
      verdict: "Placement Ready",
      resume_filename: "Aarav_Mehta_Resume.pdf",
      job_description: "SDE II (Full-Stack) — Practice Run 2",
      analysis: baseAnalysis(75),
      status: "completed",
      is_demo_sample: true,
      createdAt: daysAgo(6),
      evaluation: {
        overall_score: 6.9,
        verdict: "Placement Ready",
        metrics: {
          technical_knowledge: { score: 7, reason: "Explained PostgreSQL composite indexes clearly and accurately." },
          communication: { score: 7, reason: "Well-paced responses with tighter summaries." },
          clarity: { score: 7, reason: "Cleaner breakdown of Redis caching vs DB reads." },
          confidence_delivery: { score: 6, reason: "Better composure during 2-layer follow-up grilling." },
          relevance: { score: 7, reason: "Tied answers directly back to high-throughput SaaS constraints." },
          problem_solving: { score: 7, reason: "Identified O(n) hash map optimization quickly after prompting." },
          resume_knowledge: { score: 7, reason: "Backed the 6.1s → 1.4s query gain with EXPLAIN ANALYZE details." },
        },
        strongest_moments: [
          { round: "Technical & Aptitude", quote: "EXPLAIN ANALYZE showed a sequential scan, so adding a composite index cut p95 latency below 180ms.", why_it_worked: "Evidence-backed database debugging." },
          { round: "Live Coding", quote: "We can store seen complements in a hash map for O(n) time and O(n) space.", why_it_worked: "Clean complexity trade-off articulation." },
        ],
        improvement_moments: [
          { round: "Technical & Aptitude", quote: "Observability would just mean printing logs to stdout.", issue: "Misses distributed tracing and alerting SLIs.", better_model_answer: "Emit structured JSON logs with trace IDs, OpenTelemetry spans, and Prometheus p95/error-rate alerts wired to Grafana." },
          { round: "Resume Deep-Dive", quote: "Docker handles our zero-downtime deploys automatically.", issue: "Vague on readiness probes and connection draining.", better_model_answer: "Configure health/readiness probes, graceful SIGTERM draining, and rolling replacement limits with rollback triggers." },
        ],
        action_plan: [
          "Build a small demo with OpenTelemetry + Prometheus metrics for FastAPI.",
          "Review Kubernetes rolling update strategies, readiness probes, and pod disruption budgets.",
          "Practice answering behavioral questions with quantified before/after outcomes.",
        ],
        source: "live",
        model_used: "demo-sample",
      },
    },
    {
      id: "demo-session-3",
      candidate_name: "Aarav Mehta",
      match_score: 79,
      overall_score: 8.1,
      verdict: "Placement Ready",
      resume_filename: "Aarav_Mehta_Resume.pdf",
      job_description: "SDE II (Full-Stack) — Practice Run 3",
      analysis: baseAnalysis(79),
      status: "completed",
      is_demo_sample: true,
      createdAt: daysAgo(1),
      evaluation: {
        overall_score: 8.1,
        verdict: "Placement Ready",
        metrics: {
          technical_knowledge: { score: 8, reason: "Strong command of async queues, idempotency, and DB indexing." },
          communication: { score: 8, reason: "Crisp 2–3 sentence executive answers with clear signposting." },
          clarity: { score: 8, reason: "Articulated edge cases and failure modes unambiguously." },
          confidence_delivery: { score: 8, reason: "Calm, direct ownership even on unfamiliar Terraform prompts." },
          relevance: { score: 8, reason: "Connected every answer directly to enterprise SaaS reliability." },
          problem_solving: { score: 8, reason: "Walked cleanly through sliding window p95 trade-offs and edge cases." },
          resume_knowledge: { score: 9, reason: "Defended every metric and architecture trade-off effortlessly." },
        },
        strongest_moments: [
          { round: "Live Coding", quote: "With two heaps and lazy deletion, each sliding-window p95 update runs in O(log k) amortized.", why_it_worked: "Senior-level algorithmic clarity under pressure." },
          { round: "Resume Deep-Dive", quote: "We added idempotency keys in Postgres with a unique constraint so webhook retries never double-billed.", why_it_worked: "Concrete production correctness design." },
        ],
        improvement_moments: [
          { round: "Technical & Aptitude", quote: "Terraform mostly replaces Docker compose files.", issue: "Conflates infrastructure provisioning with container orchestration.", better_model_answer: "Terraform declaratively provisions cloud infrastructure (VPCs, EKS, RDS), while Kubernetes/Helm schedules containers inside it." },
          { round: "HR & Behavioral", quote: "I handled the whole migration myself to keep it fast.", issue: "Underplays cross-team alignment and knowledge sharing.", better_model_answer: "I authored the RFC, paired with two peers on the rollout checklist, and ran a post-mortem so the whole team could own it." },
        ],
        action_plan: [
          "Write a basic Terraform module provisioning an S3 bucket and VPC to close the IaC gap.",
          "Rehearse 2 STAR stories highlighting cross-team conflict resolution and delegation.",
          "Target ≥ 8.5 on mock interviews by leading with time/space complexity before coding.",
        ],
        source: "live",
        model_used: "demo-sample",
      },
    },
  ];
}

export function loadLocalDemoSessions(): InterviewSession[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(LOCAL_DEMO_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Array<
      Omit<InterviewSession, "createdAt"> & { createdAtIso?: string }
    >;
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => ({
      ...item,
      createdAt: item.createdAtIso ? new Date(item.createdAtIso) : null,
    }));
  } catch {
    return [];
  }
}

export function saveLocalDemoSessions(sessions: InterviewSession[]): void {
  if (typeof window === "undefined") return;
  try {
    const serialized = sessions.map((s) => ({
      ...s,
      createdAtIso: s.createdAt ? s.createdAt.toISOString() : new Date().toISOString(),
    }));
    localStorage.setItem(LOCAL_DEMO_STORAGE_KEY, JSON.stringify(serialized));
  } catch {
    // ignore storage quota errors
  }
}

export function clearLocalDemoSessions(): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(LOCAL_DEMO_STORAGE_KEY);
  } catch {
    // ignore
  }
}

/** Average all 7 rubric scores across evaluated sessions for the `/results` RadarChart overlay. */
export function computeAverageMetrics(
  sessions: InterviewSession[]
): Record<keyof EvaluationMetrics, number> | null {
  const scored = sessions.filter((s) => s.evaluation?.metrics);
  if (scored.length === 0) return null;

  const keys: (keyof EvaluationMetrics)[] = [
    "technical_knowledge",
    "communication",
    "clarity",
    "confidence_delivery",
    "relevance",
    "problem_solving",
    "resume_knowledge",
  ];
  const sums: Record<keyof EvaluationMetrics, number> = {
    technical_knowledge: 0,
    communication: 0,
    clarity: 0,
    confidence_delivery: 0,
    relevance: 0,
    problem_solving: 0,
    resume_knowledge: 0,
  };
  for (const s of scored) {
    for (const k of keys) {
      sums[k] += s.evaluation?.metrics[k]?.score ?? 0;
    }
  }
  const avg = {} as Record<keyof EvaluationMetrics, number>;
  for (const k of keys) {
    avg[k] = Number((sums[k] / scored.length).toFixed(1));
  }
  return avg;
}
