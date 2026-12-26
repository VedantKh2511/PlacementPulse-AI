"""
FastAPI entrypoint for PlacementPulse AI.

Exposes:
- GET  /health           -> Environment readiness check (confirms GEMINI_API_KEY is loaded).
- POST /api/analyze-fit  -> Parses a Resume PDF via pypdf and generates a structured Gap & Grill
                            blueprint with Gemini + 3-layer fallback/cache resilience.
- POST /api/evaluate     -> Scores transcript and code snapshots into a 7-dimension scorecard,
                            grading fairly on whichever topic(s) were practiced.
- WS   /ws/interview     -> Bidirectional voice interview relay backed by the Gemini Live API.
"""

from contextlib import asynccontextmanager
import io
import logging
import os
from pathlib import Path
from typing import Literal

from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from pypdf import PdfReader

from gemini_utils import (
    DEFAULT_PRIMARY_MODEL,
    AllModelsTransientError,
    compute_blueprint_cache_key,
    generate_json_with_fallback,
    load_blueprint_cache,
    save_blueprint_cache,
)
from live_interview import handle_interview_websocket, init_live_model

# Load backend/.env regardless of the current working directory (e.g., repo root vs. backend/)
load_dotenv(dotenv_path=Path(__file__).resolve().parent / ".env")

logger = logging.getLogger("placementpulse")

MAX_PDF_BYTES = 10 * 1024 * 1024  # 10 MB

# Resolve and cache the active Gemini Live model on startup so the first voice call connects fast
@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_live_model()
    yield


app = FastAPI(
    title="PlacementPulse AI API",
    version="0.4.0",
    lifespan=lifespan,
)

# Restrict CORS to local Next.js dev origins so browser uploads and WebSockets succeed cleanly
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:3000",
        "http://127.0.0.1:3000",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class TailoredQuestion(BaseModel):
    """Single opening interview question tied to one of the four practice topics."""

    category: Literal["Resume", "Technical", "Coding", "HR"] = Field(
        description="Interview round category: Resume, Technical, Coding, or HR."
    )
    question: str = Field(
        description="A sharp, realistic, role-specific interview question."
    )
    focus_area: str = Field(
        description="Short 3-6 word label naming the skill or claim being evaluated."
    )


class FitAnalysisPayload(BaseModel):
    """Structured JSON schema returned by Gemini for the Resume + JD Gap & Grill audit."""

    candidate_name: str = Field(
        description="Candidate's full name extracted from the resume, or 'Candidate' if missing."
    )
    match_score: int = Field(
        description="Overall fit score from 0 to 100 comparing the resume against the job description."
    )
    verified_strengths: list[str] = Field(
        description="3 to 5 concrete strengths clearly supported by the resume that match the JD."
    )
    resume_claims_to_probe: list[str] = Field(
        description="3 to 5 specific project, metric, or skill claims from the resume that an interviewer should challenge or verify deeply."
    )
    jd_skill_gaps: list[str] = Field(
        description="3 to 5 required or preferred JD skills that are missing, weak, or under-evidenced on the resume."
    )
    tailored_questions: list[TailoredQuestion] = Field(
        description="Exactly 4 initial interview questions: one Resume, one Technical, one Coding, and one HR."
    )


class FitAnalysisResponse(FitAnalysisPayload):
    """API response extending the Gemini payload with provenance metadata (live vs. cache fallback)."""

    source: Literal["live", "cache_fallback"] = "live"
    model_used: str | None = None
    fallback_reason: str | None = None


def extract_pdf_text(pdf_bytes: bytes) -> str:
    """Extract concatenated text from a text-based PDF; raises HTTP 400 on unreadable files."""
    try:
        reader = PdfReader(io.BytesIO(pdf_bytes))
    except Exception as exc:
        raise HTTPException(
            status_code=400,
            detail=f"Could not read the uploaded PDF file: {exc}",
        ) from exc

    pages: list[str] = []
    for page in reader.pages:
        text = page.extract_text() or ""
        if text.strip():
            pages.append(text.strip())

    return "\n\n".join(pages).strip()


@app.get("/health")
def health_check():
    """Lightweight liveness probe confirming the FastAPI server and GEMINI_API_KEY are ready."""
    gemini_key = os.getenv("GEMINI_API_KEY", "").strip()
    return {
        "status": "ok",
        "service": "placementpulse-backend",
        "gemini_api_key_loaded": bool(gemini_key),
    }


@app.post("/api/analyze-fit", response_model=FitAnalysisResponse)
async def analyze_fit(
    resume: UploadFile = File(...),
    job_description: str = Form(...),
    simulate_503: bool = Query(
        default=False,
        description="Dev dry-run flag: force primary model to raise simulated 503 to verify fallback.",
    ),
    simulate_503_all: bool = Query(
        default=False,
        description="Dev dry-run flag: force all models to raise simulated 503 to verify cache fallback.",
    ),
):
    """
    Validate an uploaded Resume PDF and job description, run Gemini structured-JSON analysis
    via `generate_json_with_fallback`, and fall back to the SHA-256 disk cache if all live
    models experience transient overload (HTTP 429/500/503/504).
    """
    gemini_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not gemini_key:
        raise HTTPException(
            status_code=500,
            detail="GEMINI_API_KEY is not configured in backend/.env.",
        )

    jd_clean = job_description.strip()
    if len(jd_clean) < 20:
        raise HTTPException(
            status_code=400,
            detail="Please provide a job description (at least 20 characters).",
        )

    filename = (resume.filename or "").lower()
    content_type = (resume.content_type or "").lower()
    if not filename.endswith(".pdf") and content_type != "application/pdf":
        raise HTTPException(
            status_code=400,
            detail="Resume must be uploaded as a PDF file (.pdf).",
        )

    pdf_bytes = await resume.read()
    if not pdf_bytes:
        raise HTTPException(
            status_code=400,
            detail="The uploaded PDF file is empty.",
        )
    if len(pdf_bytes) > MAX_PDF_BYTES:
        raise HTTPException(
            status_code=413,
            detail="PDF file is too large. Please upload a file under 10 MB.",
        )

    resume_text = extract_pdf_text(pdf_bytes)
    if len(resume_text) < 30:
        raise HTTPException(
            status_code=400,
            detail="No readable text was found in this PDF. Please upload a text-based PDF (not a scanned image).",
        )

    prompt = f"""You are a rigorous Staff Engineer and Technical Hiring Manager conducting a "Gap & Grill" resume-to-JD audit before a mock interview.

Analyze the candidate's resume against the target job description and return strictly grounded JSON matching the response schema.

Rules:
- `candidate_name`: Extract the candidate's full name from the resume (use "Candidate" if none appears).
- `match_score`: Realistic integer from 0 to 100 reflecting how well the resume satisfies the JD requirements.
- `verified_strengths`: Return 3 to 5 concise, specific strengths directly backed by evidence in the resume.
- `resume_claims_to_probe`: Return 3 to 5 specific project claims, metrics, architectures, or buzzwords on the resume that an interviewer should grill to verify true depth of ownership.
- `jd_skill_gaps`: Return 3 to 5 important JD requirements, tools, or concepts that are missing, weak, or unverified on the resume.
- `tailored_questions`: Return EXACTLY 4 initial interview questions in this order covering all 4 categories:
  1. `Resume` (probe a specific claimed project or metric from the resume)
  2. `Technical` (test core system/domain depth targeting a JD requirement or gap)
  3. `Coding` (give a crisp algorithmic or practical coding prompt tied to the role)
  4. `HR` (behavioral question evaluating ownership, ambiguity, or collaboration)
- Be direct, concrete, and avoid generic boilerplate. Reference actual items from the resume and JD.

--- CANDIDATE RESUME ---
{resume_text[:25000]}

--- TARGET JOB DESCRIPTION ---
{jd_clean[:12000]}
"""

    # Truncate inputs conservatively so prompts stay well inside model context/latency budgets
    cache_key = compute_blueprint_cache_key(resume_text, jd_clean)

    try:
        parsed, model_used = await generate_json_with_fallback(
            prompt_contents=prompt,
            schema=FitAnalysisPayload,
            primary_model=DEFAULT_PRIMARY_MODEL,
            temperature=0.3,
            simulate_503=simulate_503,
            simulate_503_all=simulate_503_all,
        )
    except AllModelsTransientError as exc:
        cached = load_blueprint_cache(cache_key)
        if cached:
            print(
                f"[Gemini Cache] Serving cached blueprint fallback (key={cache_key[:10]}...)",
                flush=True,
            )
            try:
                cached_payload = FitAnalysisPayload.model_validate(cached)
                cached_payload.match_score = max(0, min(100, int(cached_payload.match_score)))
                return FitAnalysisResponse(
                    **cached_payload.model_dump(),
                    source="cache_fallback",
                    model_used=cached.get("model_used"),
                    fallback_reason="Live model busy — loaded previously generated blueprint.",
                )
            except Exception as cache_exc:
                logger.warning("Cached blueprint entry failed validation: %s", cache_exc)

        logger.warning("All Gemini models busy and no cache entry found: %s", exc)
        raise HTTPException(
            status_code=503,
            detail="The AI analysis service is temporarily busy. Please try again in a few seconds.",
        ) from exc
    except Exception as exc:
        logger.exception("Gemini API call failed in /api/analyze-fit")
        raise HTTPException(
            status_code=502,
            detail="Unable to complete resume analysis right now. Please try again shortly.",
        ) from exc

    # Clamp score safely into 0..100 and persist successful live blueprint to cache
    parsed.match_score = max(0, min(100, int(parsed.match_score)))
    cache_payload = parsed.model_dump()
    cache_payload["model_used"] = model_used
    save_blueprint_cache(cache_key, cache_payload)

    return FitAnalysisResponse(
        **parsed.model_dump(),
        source="live",
        model_used=model_used,
        fallback_reason=None,
    )


@app.websocket("/ws/interview")
async def interview_websocket_endpoint(websocket: WebSocket):
    """WebSocket route delegating bidirectional real-time voice relay to `live_interview.py`."""
    await handle_interview_websocket(websocket)


# ---------------------------------------------------------------------------
# Evidence-Backed Interview Scorecard (POST /api/evaluate)
# ---------------------------------------------------------------------------

class TranscriptTurnInput(BaseModel):
    """One spoken utterance forwarded from the `/interview` live transcript."""

    speaker: str
    round: str = "Resume Deep-Dive"
    text: str
    timestamp: str = ""


class CodeSnapshotInput(BaseModel):
    """One code snapshot shared from the Live Coding Monaco editor during the interview."""

    problem: str = "Coding Problem"
    language: str = "python"
    code: str = ""
    round: str = "Live Coding"
    timestamp: str = ""


class BlueprintInput(BaseModel):
    """Minimal blueprint context used to ground post-interview rubric evaluation."""

    candidate_name: str = "Candidate"
    match_score: int = 0
    jd_skill_gaps: list[str] = Field(default_factory=list)
    resume_claims_to_probe: list[str] = Field(default_factory=list)
    verified_strengths: list[str] = Field(default_factory=list)


class EvaluateRequest(BaseModel):
    """JSON body sent by `/results` when evaluating a completed or single-topic session."""

    blueprint: BlueprintInput
    transcript: list[TranscriptTurnInput] = Field(default_factory=list)
    code_snapshots: list[CodeSnapshotInput] = Field(default_factory=list)


class RubricMetric(BaseModel):
    """Individual rubric dimension score (1-10) paired with a 1-sentence justification."""

    score: int = Field(description="Score from 1 to 10.")
    reason: str = Field(description="Exactly 1 crisp, evidence-backed sentence justifying the score.")


class EvaluationMetrics(BaseModel):
    """All 7 interview rubric pillars plotted on the `/results` Recharts RadarChart."""

    technical_knowledge: RubricMetric
    communication: RubricMetric
    clarity: RubricMetric
    confidence_delivery: RubricMetric
    relevance: RubricMetric
    problem_solving: RubricMetric
    resume_knowledge: RubricMetric


class StrongestMoment(BaseModel):
    """Positive highlight grounded in an actual quote or code snapshot from the session."""

    round: str
    quote: str = Field(description="Short verbatim quote or concise paraphrase of the candidate's response.")
    why_it_worked: str


class ImprovementMoment(BaseModel):
    """Coaching item contrasting what the candidate said against a stronger model answer."""

    round: str
    quote: str = Field(description="Short verbatim quote or concise paraphrase of what the candidate said.")
    issue: str
    better_model_answer: str


class EvaluationPayload(BaseModel):
    """Structured JSON scorecard schema returned by Gemini for `/api/evaluate`."""

    overall_score: float = Field(description="Overall interview score from 0.0 to 10.0, rounded to 1 decimal.")
    verdict: str = Field(
        description='One of: "Strong Hire", "Placement Ready", or "Needs Targeted Prep".'
    )
    metrics: EvaluationMetrics
    strongest_moments: list[StrongestMoment] = Field(
        description="Exactly 2 strongest moments grounded in the transcript/code."
    )
    improvement_moments: list[ImprovementMoment] = Field(
        description="Exactly 2 improvement moments with a concrete better model answer."
    )
    action_plan: list[str] = Field(
        description="Exactly 3 concrete, prioritized next-step prep items tied to the weakest metrics and JD skill gaps."
    )


class EvaluationResponse(EvaluationPayload):
    """API response adding fallback provenance metadata so `/results` can display a backup badge."""

    source: Literal["live", "cache_fallback"] = "live"
    model_used: str | None = None
    fallback_reason: str | None = None


def _clamp_metric(metric: RubricMetric) -> RubricMetric:
    """Guarantee every rubric score stays within the valid 1..10 range even if the model drifts."""
    metric.score = max(1, min(10, int(metric.score)))
    return metric


@app.post("/api/evaluate", response_model=EvaluationResponse)
async def evaluate_interview(
    body: EvaluateRequest,
    simulate_503: bool = Query(
        default=False,
        description="Dev dry-run flag: force primary model to raise simulated 503 to verify fallback.",
    ),
    simulate_503_all: bool = Query(
        default=False,
        description="Dev dry-run flag: force all models to raise simulated 503.",
    ),
):
    """
    Generate an evidence-backed 7-dimension scorecard from transcript + code snapshots.
    Handles short or single-topic sessions gracefully without penalizing unpracticed topics,
    and reuses `generate_json_with_fallback` for 503 resilience.
    """
    gemini_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not gemini_key:
        raise HTTPException(
            status_code=500,
            detail="GEMINI_API_KEY is not configured in backend/.env.",
        )

    transcript_lines = [
        f"[{t.round}] {t.speaker.upper()} ({t.timestamp or 'n/a'}): {t.text.strip()}"
        for t in body.transcript
        if t.text.strip()
    ]
    transcript_block = (
        "\n".join(transcript_lines[:120])
        if transcript_lines
        else "(Very short or no spoken transcript recorded — base evaluation conservatively on the limited session evidence and blueprint.)"
    )

    code_lines = [
        f"Snapshot #{idx + 1} | Problem: {s.problem} | Language: {s.language}\n{s.code[:2500]}"
        for idx, s in enumerate(body.code_snapshots[:5])
        if s.code.strip()
    ]
    code_block = "\n\n".join(code_lines) if code_lines else "(No code snapshots submitted.)"

    # Derive practiced topic(s) from transcript + code snapshots so single-topic sessions are graded fairly
    practiced_rounds: list[str] = []
    for t in body.transcript:
        if t.text.strip() and t.round.strip() and t.round.strip() not in practiced_rounds:
            practiced_rounds.append(t.round.strip())
    if any(s.code.strip() for s in body.code_snapshots) and "Live Coding" not in practiced_rounds:
        practiced_rounds.append("Live Coding")
    practiced_block = (
        ", ".join(practiced_rounds)
        if practiced_rounds
        else "None recorded (very short session)"
    )

    gaps_block = "\n".join(f"- {g}" for g in body.blueprint.jd_skill_gaps) or "- None listed"
    claims_block = "\n".join(f"- {c}" for c in body.blueprint.resume_claims_to_probe) or "- None listed"

    prompt = f"""You are a calibrated Senior Hiring Bar Raiser producing an evidence-backed post-interview scorecard for {body.blueprint.candidate_name}.

CANDIDATE BLUEPRINT:
- Resume-to-JD Match Score: {body.blueprint.match_score}/100
- Practiced Topic(s): {practiced_block}
- Claims to Probe:
{claims_block}
- JD Skill Gaps:
{gaps_block}

INTERVIEW TRANSCRIPT:
{transcript_block}

SUBMITTED CODE SNAPSHOTS:
{code_block}

EVALUATION RULES:
1. Return strictly grounded JSON matching the response schema.
2. Candidates may freely practice a single chosen topic (e.g., only Live Coding or only HR & Behavioral) or multiple topics in any order. Evaluate fairly on the evidence from the practiced topic(s) ONLY — do NOT penalize the candidate for skipping unpracticed topics. Where a rubric dimension had limited direct signal because only certain topic(s) were practiced, note which topic(s) were practiced in that dimension's 1-sentence reason and score conservatively yet fairly based on available evidence.
3. Score all 7 rubric dimensions honestly from 1 to 10 (each with exactly 1 crisp sentence explaining why):
   - technical_knowledge
   - communication
   - clarity
   - confidence_delivery
   - relevance
   - problem_solving
   - resume_knowledge
4. Compute `overall_score` from 0.0 to 10.0 (rounded to 1 decimal place) consistent with the 7 dimension scores.
5. Set `verdict` to `"Strong Hire"` (>= 8.2), `"Placement Ready"` (6.5–8.1), or `"Needs Targeted Prep"` (< 6.5).
6. Return EXACTLY 2 `strongest_moments` (`round`, `quote`, `why_it_worked`) and EXACTLY 2 `improvement_moments` (`round`, `quote`, `issue`, `better_model_answer`).
   - Quote or faithfully reference actual lines from the transcript or code snapshots.
   - Use the unnumbered topic name for `round` (e.g., `"Resume Deep-Dive"`, `"Technical & Aptitude"`, `"Live Coding"`, `"HR & Behavioral"`).
   - If the session transcript is very short/sparse (e.g., 1–2 turns), note that gently and still return 2 realistic, helpful items grounded in the session and JD gaps without inventing fake quotes.
7. Return EXACTLY 3 concrete `action_plan` items directly targeting the weakest metric scores and JD skill gaps.
"""

    try:
        parsed, model_used = await generate_json_with_fallback(
            prompt_contents=prompt,
            schema=EvaluationPayload,
            primary_model=DEFAULT_PRIMARY_MODEL,
            temperature=0.3,
            simulate_503=simulate_503,
            simulate_503_all=simulate_503_all,
        )
    except AllModelsTransientError as exc:
        logger.warning("All Gemini models busy in /api/evaluate: %s", exc)
        raise HTTPException(
            status_code=503,
            detail="The AI evaluation service is temporarily busy. Please try again in a few seconds.",
        ) from exc
    except Exception as exc:
        logger.exception("Gemini API call failed in /api/evaluate")
        raise HTTPException(
            status_code=502,
            detail="Unable to generate your interview scorecard right now. Please try again shortly.",
        ) from exc

    parsed.overall_score = round(max(0.0, min(10.0, float(parsed.overall_score))), 1)
    m = parsed.metrics
    _clamp_metric(m.technical_knowledge)
    _clamp_metric(m.communication)
    _clamp_metric(m.clarity)
    _clamp_metric(m.confidence_delivery)
    _clamp_metric(m.relevance)
    _clamp_metric(m.problem_solving)
    _clamp_metric(m.resume_knowledge)

    fallback_used = model_used != DEFAULT_PRIMARY_MODEL
    return EvaluationResponse(
        **parsed.model_dump(),
        source="live",
        model_used=model_used,
        fallback_reason=(
            f"Primary model busy — evaluated using backup model {model_used}."
            if fallback_used
            else None
        ),
    )
