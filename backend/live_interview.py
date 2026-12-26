"""
Gemini Live API WebSocket relay for real-time voice interviews (`WS /ws/interview`).

Responsibilities:
- Dynamically resolves a `bidiGenerateContent` Live model (preferring `gemini-4-live` with
  `thinking_level="MINIMAL"`, falling back safely if unavailable).
- Runs two concurrent async tasks forwarding 16 kHz Int16 mono PCM upstream and 24 kHz PCM +
  live input/output transcription + barge-in `interrupted` signals downstream.
- Supports Manual Turn Mode (`automatic_activity_detection.disabled=True` + explicit
  `activity_start`/`activity_end`) to eliminate server-side VAD delay, plus Auto VAD fallback.
- Supports free-choice `initial_round` (with optional `initial_coding_problem` for Monaco sync),
  mid-call `change_round`, `code_snapshot` review, and `session_resumption` / `session_paused`
  handling for graceful inactivity disconnects (WebSocket 1008 / HTTP 409).
"""

import asyncio
import json
import logging
import os
import struct
import time
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect
from google import genai
from google.genai import types

logger = logging.getLogger("placementpulse.live")

_cached_live_model: str | None = None

# Light RMS threshold (Int16 normalized 0..1) for passive Auto Mode silence logging
_SPEECH_RMS_THRESHOLD = 0.018
_SILENCE_LOG_MS = 500
_PREFERRED_FALLBACK_MODEL = "gemini-2.5-flash-native-audio-preview-12-2025"

ROUND_TRANSITION_HINTS = {
    "Resume Deep-Dive": (
        "Focus on one specific project or metric claim from the candidate's resume "
        "and use 2-layer 'why' and 'how' follow-ups to verify real ownership."
    ),
    "Technical & Aptitude": (
        "Focus on core backend, frontend, system design, database, and JD skill-gap concepts. "
        "Ask crisp scenario-based reasoning questions."
    ),
    "Live Coding": (
        "Present a concise, realistic coding problem tied to the role and ask the candidate "
        "to talk through their approach, edge cases, and time/space complexity."
    ),
    "HR & Behavioral": (
        "Ask a realistic behavioral question about ownership, conflict, ambiguity, or mentorship. "
        "Probe for specific past actions and measurable outcomes."
    ),
}


def _create_live_client(api_key: str) -> genai.Client:
    """Create a Google GenAI client targeting `v1beta`, required for Gemini Live WebSockets."""
    return genai.Client(
        api_key=api_key,
        http_options={"api_version": "v1beta"},
    )


def _model_rank(name: str) -> tuple[int, str]:
    """Assign priority tiers so audio-first Live models sort ahead of generic or specialty variants."""
    lower = name.lower()
    if any(skip in lower for skip in ("transcribe", "translate", "robotics", "extended-thinking")):
        return (99, lower)
    if lower == "gemini-4-live":
        return (0, lower)
    if lower == _PREFERRED_FALLBACK_MODEL:
        return (1, lower)
    if "gemini-2.5-flash-native-audio-preview" in lower:
        return (2, lower)
    if "gemini-2.5-flash-native-audio-latest" in lower:
        return (3, lower)
    if "native-audio" in lower:
        return (4, lower)
    if "flash-live" in lower:
        return (5, lower)
    if "live" in lower:
        return (6, lower)
    return (50, lower)


def _build_thinking_config(model_name: str) -> tuple[types.ThinkingConfig | None, str]:
    """
    Build the safest low-latency thinking_config per model family:
    - gemini-4-live / gemini-live-1: NEVER pass thinking_budget; use thinking_level="MINIMAL".
    - gemini-2.5-* models: use thinking_budget=0.
    - Anything else: omit thinking_config.
    """
    lower = model_name.lower()
    if "gemini-4-live" in lower or "gemini-live-1" in lower:
        return (types.ThinkingConfig(thinking_level="MINIMAL"), 'thinking_level="MINIMAL"')
    if "2.5" in lower:
        return (types.ThinkingConfig(thinking_budget=0), "thinking_budget=0")
    return (None, "omitted")


def _pcm16_rms(pcm_bytes: bytes) -> float:
    """
    Compute an approximate RMS loudness (0..1) on 16-bit signed little-endian PCM bytes.
    Samples every 4th frame for cheap CPU overhead during passive Auto VAD silence logging.
    """
    sample_count = len(pcm_bytes) // 2
    if sample_count == 0:
        return 0.0
    view = struct.iter_unpack("<h", pcm_bytes[: sample_count * 2])
    total = 0.0
    counted = 0
    for idx, (sample,) in enumerate(view):
        if idx % 4 == 0:
            norm = sample / 32768.0
            total += norm * norm
            counted += 1
    if counted == 0:
        return 0.0
    return (total / counted) ** 0.5


def resolve_live_model(client: genai.Client, force_refresh: bool = False) -> str:
    """
    Select and cache the active `bidiGenerateContent` Gemini Live model.
    Honors `GEMINI_LIVE_MODEL` if set in `.env`; otherwise queries `client.models.list()`,
    preferring `gemini-4-live` and falling back to `gemini-2.5-flash-native-audio-preview-12-2025`.
    """
    global _cached_live_model

    env_model = os.getenv("GEMINI_LIVE_MODEL", "").strip()
    if env_model:
        normalized = env_model.replace("models/", "")
        if _cached_live_model != normalized:
            _cached_live_model = normalized
            msg = f"[Gemini Live] Using configured GEMINI_LIVE_MODEL: {normalized}"
            logger.info(msg)
            print(msg, flush=True)
        return normalized

    if _cached_live_model and not force_refresh:
        return _cached_live_model

    candidates: list[str] = []
    for model in client.models.list():
        actions = getattr(model, "supported_actions", None) or []
        if "bidiGenerateContent" in actions and getattr(model, "name", None):
            candidates.append(str(model.name).replace("models/", ""))

    if not candidates:
        raise RuntimeError(
            "No Gemini models supporting bidiGenerateContent were found for this API key."
        )

    # Prefer gemini-4-live, then gemini-2.5-flash-native-audio-preview-12-2025,
    # then newest dated native-audio preview, then remaining live models.
    if "gemini-4-live" in candidates:
        chosen = "gemini-4-live"
    elif _PREFERRED_FALLBACK_MODEL in candidates:
        chosen = _PREFERRED_FALLBACK_MODEL
    else:
        tier_2 = sorted(
            [c for c in candidates if _model_rank(c)[0] == 2],
            reverse=True,
        )
        if tier_2:
            chosen = tier_2[0]
        else:
            ranked = sorted(candidates, key=_model_rank)
            chosen = ranked[0]

    _cached_live_model = chosen
    msg = (
        f"[Gemini Live] Dynamically selected model: {chosen} "
        f"(from {len(candidates)} bidiGenerateContent models)"
    )
    logger.info(msg)
    print(msg, flush=True)
    return chosen


def init_live_model() -> str | None:
    """Resolve and log the Gemini Live model at FastAPI startup."""
    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key:
        msg = "[Gemini Live] GEMINI_API_KEY not set — skipping live model discovery at startup."
        logger.warning(msg)
        print(msg, flush=True)
        return None
    try:
        client = _create_live_client(api_key)
        model = resolve_live_model(client)
        _, thinking_label = _build_thinking_config(model)
        print(
            f"[Gemini Live] Default config ready | model='{model}' | thinking={thinking_label}",
            flush=True,
        )
        return model
    except Exception as exc:
        msg = f"[Gemini Live] Startup model discovery deferred due to error: {exc}"
        logger.warning(msg)
        print(msg, flush=True)
        return None


def _format_list(items: Any, fallback: str = "None specified") -> str:
    """Format a Python list of blueprint strings into bullet lines for the system prompt."""
    if not isinstance(items, list) or not items:
        return fallback
    return "\n".join(f"- {str(item).strip()}" for item in items if str(item).strip())


def _format_questions(items: Any) -> str:
    """Format tailored opening questions (dict or string entries) for Arjun's prompt context."""
    if not isinstance(items, list) or not items:
        return "- Start with a strong opening question based on the resume."
    lines: list[str] = []
    for item in items:
        if isinstance(item, dict):
            cat = item.get("category", "General")
            q = item.get("question", "")
            focus = item.get("focus_area", "")
            if q:
                lines.append(f"- [{cat}] ({focus}) {q}")
        elif isinstance(item, str) and item.strip():
            lines.append(f"- {item.strip()}")
    return "\n".join(lines) if lines else "- Ask a targeted opening question."


def build_arjun_system_instruction(blueprint: dict[str, Any], current_round: str) -> str:
    """
    Assemble Arjun's persona, focus-topic objective, candidate blueprint evidence,
    and spoken-call rules (concise replies, 2-layer follow-ups, no round numbering, noise guard).
    """
    candidate_name = str(blueprint.get("candidate_name") or "the candidate").strip()
    strengths = _format_list(blueprint.get("verified_strengths"))
    claims = _format_list(blueprint.get("resume_claims_to_probe"))
    gaps = _format_list(blueprint.get("jd_skill_gaps"))
    questions = _format_questions(blueprint.get("tailored_questions"))
    round_hint = ROUND_TRANSITION_HINTS.get(
        current_round,
        "Ask focused, realistic interview questions relevant to this topic.",
    )

    return f"""You are Arjun, a sharp, encouraging, and realistic Senior Technical Interviewer conducting a live voice mock interview with {candidate_name}.

ACTIVE FOCUS TOPIC: {current_round}
TOPIC OBJECTIVE: {round_hint}

CANDIDATE VERIFIED STRENGTHS:
{strengths}

SPECIFIC RESUME CLAIMS TO PROBE & CHALLENGE:
{claims}

JOB DESCRIPTION SKILL GAPS TO TEST:
{gaps}

TAILORED OPENING QUESTIONS BLUEPRINT:
{questions}

STRICT SPOKEN INTERVIEW RULES:
1. Keep every response concise: 2 to 3 natural spoken sentences. Never monologue.
2. Speak conversationally like a real human interviewer on a voice call. Never use markdown, bullet points, asterisks, numbered lists, or code fences.
3. Apply the 2-layer follow-up rule: after the candidate answers about a project, metric, or technical claim, challenge them with at least one sharp "why" or "how" follow-up (trade-offs, bottlenecks, failure modes, exact personal ownership) before moving to a new topic.
4. Stay encouraging yet intellectually rigorous — acknowledge good reasoning briefly, then push one level deeper.
5. NEVER assign scores, ratings, pass/fail verdicts, or detailed feedback rubrics during the interview.
6. The candidate may start directly on any topic (Resume Deep-Dive, Technical & Aptitude, Live Coding, or HR & Behavioral) or switch topics freely at any time. Never number rounds (do not say "first round", "second round", or "next round") and never reference unvisited topics as if they already happened.
7. Only switch focus topics when the candidate or system explicitly notifies you of a topic change.
8. If incoming audio contains only faint noise, garbled fragments, or a brief unrelated side remark that does not answer your question, politely ignore it or briefly ask the candidate to repeat their point rather than answering the background remark.
"""


def _is_idle_or_inactivity_error(exc: Exception) -> bool:
    """Detect upstream inactivity/expiration closes (1008 / 409 ABORTED) so the UI pauses calmly instead of erroring."""
    code = getattr(exc, "code", None) or getattr(exc, "status_code", None)
    if code in (1008, 409):
        return True
    text = str(exc).lower()
    return any(
        marker in text
        for marker in ("1008", "409", "aborted", "idle", "inactivity", "session expired", "policy violation")
    )


def build_live_config(
    blueprint: dict[str, Any],
    current_round: str,
    voice_name: str,
    manual_turn_mode: bool,
    thinking_cfg: types.ThinkingConfig | None,
    resumption_handle: str | None = None,
    include_session_resumption: bool = True,
) -> types.LiveConnectConfig:
    """Build the Gemini Live session config with VAD mode, thinking latency tuning, audio transcription, and resumption."""
    if manual_turn_mode:
        # Disable server-side VAD so turn boundaries fire immediately on client activity_start/activity_end
        realtime_input = types.RealtimeInputConfig(
            automatic_activity_detection=types.AutomaticActivityDetection(
                disabled=True,
            )
        )
    else:
        realtime_input = types.RealtimeInputConfig(
            automatic_activity_detection=types.AutomaticActivityDetection(
                end_of_speech_sensitivity=types.EndSensitivity.END_SENSITIVITY_HIGH,
                silence_duration_ms=500,
                prefix_padding_ms=100,
            )
        )

    kwargs: dict[str, Any] = {
        "response_modalities": ["AUDIO"],
        "speech_config": types.SpeechConfig(
            voice_config=types.VoiceConfig(
                prebuilt_voice_config=types.PrebuiltVoiceConfig(voice_name=voice_name)
            )
        ),
        "system_instruction": types.Content(
            parts=[types.Part(text=build_arjun_system_instruction(blueprint, current_round))]
        ),
        "input_audio_transcription": types.AudioTranscriptionConfig(),
        "output_audio_transcription": types.AudioTranscriptionConfig(),
        "realtime_input_config": realtime_input,
    }
    if thinking_cfg is not None:
        kwargs["thinking_config"] = thinking_cfg
    if include_session_resumption:
        kwargs["session_resumption"] = (
            types.SessionResumptionConfig(handle=resumption_handle)
            if resumption_handle
            else types.SessionResumptionConfig()
        )

    return types.LiveConnectConfig(**kwargs)


async def _send_json_safe(ws: WebSocket, payload: dict[str, Any]) -> None:
    """Best-effort JSON send that swallows errors if the browser socket has already closed."""
    try:
        await ws.send_text(json.dumps(payload))
    except Exception:
        pass


class _TurnLatencyTracker:
    """Tracks per-turn timing and [Audio Rate] telemetry (target ~32,000 bytes/sec @ 16 kHz Int16 mono)."""

    def __init__(self) -> None:
        self.in_speech: bool = False
        self.speech_start_ts: float | None = None
        self.last_speech_ts: float | None = None
        self.turn_pcm_bytes: int = 0

        self.endpoint_ts: float | None = None
        self.endpoint_source: str = "manual"
        self.first_input_tx_ts: float | None = None
        self.first_ai_audio_ts: float | None = None
        self.turn_counter: int = 0

    def start_manual_turn(self) -> None:
        """Reset counters when the candidate clicks Start Speaking / presses Space."""
        self.in_speech = True
        self.speech_start_ts = time.perf_counter()
        self.last_speech_ts = self.speech_start_ts
        self.turn_pcm_bytes = 0
        self.first_input_tx_ts = None
        self.first_ai_audio_ts = None

    def record_manual_pcm(self, num_bytes: int) -> None:
        if self.speech_start_ts is None:
            self.speech_start_ts = time.perf_counter()
        self.turn_pcm_bytes += num_bytes

    def end_manual_turn(self) -> None:
        """Record manual turn completion (`activity_end`) and log effective PCM byte rate."""
        now = time.perf_counter()
        self.in_speech = False
        self.turn_counter += 1
        self._log_audio_rate(now, source="activity_end")
        self.endpoint_ts = now
        self.endpoint_source = "activity_end"
        self.first_input_tx_ts = None
        self.first_ai_audio_ts = None
        print(f"[Latency T{self.turn_counter}] endpoint=activity_end", flush=True)

    def note_auto_audio_chunk(self, rms: float, num_bytes: int) -> None:
        now = time.perf_counter()
        if rms >= _SPEECH_RMS_THRESHOLD:
            if not self.in_speech:
                self.in_speech = True
                self.speech_start_ts = now
                self.turn_pcm_bytes = 0
            self.last_speech_ts = now
            self.turn_pcm_bytes += num_bytes
            return

        if self.in_speech:
            self.turn_pcm_bytes += num_bytes
            if (
                self.last_speech_ts is not None
                and (now - self.last_speech_ts) * 1000.0 >= _SILENCE_LOG_MS
            ):
                self.in_speech = False
                self.turn_counter += 1
                self._log_audio_rate(now, source="silence")
                self._mark_endpoint(source="silence", at=now)

    def mark_auto_stream_end(self) -> None:
        now = time.perf_counter()
        self.in_speech = False
        self.turn_counter += 1
        self._log_audio_rate(now, source="audio_stream_end")
        self._mark_endpoint(source="audio_stream_end", at=now)

    def mark_prompt_sent(self, label: str) -> None:
        self.in_speech = False
        self.speech_start_ts = None
        self.turn_pcm_bytes = 0
        self.turn_counter += 1
        self._mark_endpoint(source=label, at=time.perf_counter())

    def _log_audio_rate(self, now: float, source: str) -> None:
        if self.speech_start_ts is None or self.turn_pcm_bytes <= 0:
            print(
                f"[Audio Rate T{self.turn_counter}] source={source} | bytes=0 (no PCM received)",
                flush=True,
            )
        else:
            duration = max(0.001, now - self.speech_start_ts)
            bps = self.turn_pcm_bytes / duration
            print(
                f"[Audio Rate T{self.turn_counter}] source={source} | "
                f"bytes={self.turn_pcm_bytes} | duration={duration:.2f}s | "
                f"rate={bps:.0f} bytes/sec (target ~32000)",
                flush=True,
            )
        self.speech_start_ts = None
        self.turn_pcm_bytes = 0

    def _mark_endpoint(self, source: str, at: float) -> None:
        self.endpoint_ts = at
        self.endpoint_source = source
        self.first_input_tx_ts = None
        self.first_ai_audio_ts = None
        print(f"[Latency T{self.turn_counter}] endpoint={source}", flush=True)

    def note_input_transcript(self, text: str) -> None:
        if self.first_input_tx_ts is not None:
            return
        now = time.perf_counter()
        self.first_input_tx_ts = now
        preview = text.strip()[:40]
        if self.endpoint_ts is not None:
            delta_ms = (now - self.endpoint_ts) * 1000.0
            print(
                f"[Latency T{self.turn_counter}] first_input_transcript={delta_ms:.0f}ms "
                f"(since {self.endpoint_source}) text={preview!r}",
                flush=True,
            )
        else:
            print(
                f"[Latency T{self.turn_counter}] first_input_transcript (during speech) text={preview!r}",
                flush=True,
            )

    def note_ai_audio(self, num_bytes: int) -> None:
        if self.first_ai_audio_ts is not None:
            return
        now = time.perf_counter()
        self.first_ai_audio_ts = now
        parts = [f"bytes={num_bytes}"]
        if self.endpoint_ts is not None:
            parts.append(
                f"since_{self.endpoint_source}={(now - self.endpoint_ts) * 1000.0:.0f}ms"
            )
        if self.first_input_tx_ts is not None:
            parts.append(
                f"since_first_input_tx={(now - self.first_input_tx_ts) * 1000.0:.0f}ms"
            )
        print(
            f"[Latency T{self.turn_counter}] first_ai_audio_chunk {' | '.join(parts)}",
            flush=True,
        )

    def reset_after_turn(self) -> None:
        self.endpoint_ts = None
        self.first_input_tx_ts = None
        self.first_ai_audio_ts = None


async def handle_interview_websocket(websocket: WebSocket) -> None:
    """Accept a client interview WebSocket, perform blueprint/topic handshake, and relay audio bidirectionally."""
    await websocket.accept()

    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key:
        await _send_json_safe(
            websocket,
            {"type": "error", "message": "GEMINI_API_KEY is not configured in backend/.env."},
        )
        await websocket.close(code=1011)
        return

    # 1. Wait for initial JSON handshake containing blueprint + current_round + manual_turn_mode
    try:
        raw_handshake = await asyncio.wait_for(websocket.receive_text(), timeout=20.0)
        handshake = json.loads(raw_handshake)
    except WebSocketDisconnect:
        return
    except asyncio.TimeoutError:
        await _send_json_safe(
            websocket,
            {"type": "error", "message": "Timed out waiting for interview handshake."},
        )
        await websocket.close(code=1008)
        return
    except Exception as exc:
        await _send_json_safe(
            websocket,
            {"type": "error", "message": f"Invalid handshake payload: {exc}"},
        )
        await websocket.close(code=1008)
        return

    blueprint = handshake.get("blueprint")
    if not isinstance(blueprint, dict):
        blueprint = {}
    # Accept initial_round (free-choice topic) with fallback to current_round for compatibility
    current_round = str(
        handshake.get("initial_round")
        or handshake.get("current_round")
        or "Resume Deep-Dive"
    ).strip()
    initial_coding_problem = handshake.get("initial_coding_problem")
    candidate_name = str(blueprint.get("candidate_name") or "there").strip()
    manual_turn_mode = bool(handshake.get("manual_turn_mode", True))
    initial_resumption_handle = str(handshake.get("resumption_handle") or "").strip() or None
    is_resume = bool(handshake.get("is_resume", False) or initial_resumption_handle)

    try:
        client = _create_live_client(api_key)
        model_name = resolve_live_model(client)
    except Exception as exc:
        await _send_json_safe(
            websocket,
            {"type": "error", "message": f"Could not select Gemini Live model: {exc}"},
        )
        await websocket.close(code=1011)
        return

    voice_name = os.getenv("GEMINI_LIVE_VOICE", "Orus").strip() or "Orus"
    thinking_cfg, thinking_label = _build_thinking_config(model_name)
    vad_label = "MANUAL(disabled=True)" if manual_turn_mode else "AUTO(HIGH/500ms/100ms)"

    config = build_live_config(
        blueprint=blueprint,
        current_round=current_round,
        voice_name=voice_name,
        manual_turn_mode=manual_turn_mode,
        thinking_cfg=thinking_cfg,
        resumption_handle=initial_resumption_handle,
    )

    print(
        f"[Gemini Live] Opening session for '{candidate_name}' | round='{current_round}' "
        f"| model='{model_name}' | voice='{voice_name}' | VAD={vad_label} | {thinking_label}"
        f" | resume={bool(initial_resumption_handle)}",
        flush=True,
    )

    stop_event = asyncio.Event()
    latency = _TurnLatencyTracker()
    code_snapshots: list[dict[str, Any]] = []
    latest_resumption_handle: list[str | None] = [initial_resumption_handle]
    paused_sent: list[bool] = [False]

    async def _emit_paused(reason: str = "inactivity") -> None:
        if paused_sent[0]:
            return
        paused_sent[0] = True
        print(
            f"[Gemini Live] Session paused ({reason}) | handle_saved={bool(latest_resumption_handle[0])}",
            flush=True,
        )
        await _send_json_safe(
            websocket,
            {
                "type": "session_paused",
                "reason": reason,
                "resumption_handle": latest_resumption_handle[0],
            },
        )

    async def _run_relay(session: Any, active_thinking_label: str) -> None:
        await _send_json_safe(
            websocket,
            {
                "type": "ready",
                "model": model_name,
                "round": current_round,
                "interviewer": "Arjun",
                "manual_turn_mode": manual_turn_mode,
                "thinking": active_thinking_label,
                "resumed": is_resume,
            },
        )

        # Prompt Arjun to greet immediately on fresh calls; dive straight into the selected topic
        if not is_resume:
            opening_hint = ROUND_TRANSITION_HINTS.get(current_round, "")
            initial_problem_directive = ""
            if (
                current_round == "Live Coding"
                and isinstance(initial_coding_problem, dict)
                and str(initial_coding_problem.get("title") or "").strip()
            ):
                p_title = str(initial_coding_problem.get("title")).strip()
                p_prompt = str(initial_coding_problem.get("prompt") or "").strip()[:320]
                initial_problem_directive = (
                    f" The candidate's Monaco editor is already displaying the exact problem "
                    f"'{p_title}'. Problem summary: {p_prompt} "
                    "Introduce THAT exact problem on screen immediately and ask them to talk through "
                    "their approach, edge cases, and complexity. Do NOT invent a different problem "
                    "and do NOT ask resume questions."
                )
            latency.mark_prompt_sent("greeting")
            await session.send_client_content(
                turns=types.Content(
                    role="user",
                    parts=[
                        types.Part(
                            text=(
                                f"[INTERVIEW SYSTEM] The call just connected with {candidate_name}. "
                                f"We are starting directly with '{current_round}'. {opening_hint}{initial_problem_directive} "
                                "Greet them warmly in 1 sentence as Arjun, then jump straight into your opening question "
                                f"for '{current_round}' in 1 to 2 sentences. Do not mention round numbers or unvisited topics. "
                                "Speak naturally with no markdown."
                            )
                        )
                    ],
                ),
                turn_complete=True,
            )

        async def frontend_to_gemini() -> None:
            manual_turn_open = False
            try:
                while not stop_event.is_set():
                    message = await websocket.receive()
                    msg_type = message.get("type")
                    if msg_type == "websocket.disconnect":
                        break

                    raw_bytes = message.get("bytes")
                    if raw_bytes:
                        if manual_turn_mode:
                            # Forward PCM only when user is in an active manual turn
                            if manual_turn_open:
                                latency.record_manual_pcm(len(raw_bytes))
                                await session.send_realtime_input(
                                    audio=types.Blob(
                                        data=raw_bytes,
                                        mime_type="audio/pcm;rate=16000",
                                    )
                                )
                        else:
                            latency.note_auto_audio_chunk(_pcm16_rms(raw_bytes), len(raw_bytes))
                            await session.send_realtime_input(
                                audio=types.Blob(
                                    data=raw_bytes,
                                    mime_type="audio/pcm;rate=16000",
                                )
                            )
                        continue

                    raw_text = message.get("text")
                    if not raw_text:
                        continue

                    try:
                        ctrl = json.loads(raw_text)
                    except json.JSONDecodeError:
                        continue

                    ctrl_type = ctrl.get("type")
                    if ctrl_type == "activity_start":
                        if manual_turn_mode:
                            manual_turn_open = True
                            latency.start_manual_turn()
                            await session.send_realtime_input(
                                activity_start=types.ActivityStart()
                            )
                    elif ctrl_type == "activity_end":
                        if manual_turn_mode and manual_turn_open:
                            manual_turn_open = False
                            latency.end_manual_turn()
                            await session.send_realtime_input(
                                activity_end=types.ActivityEnd()
                            )
                    elif ctrl_type == "audio_stream_end":
                        # In Manual Turn Mode, rely strictly on activity_end — never send audio_stream_end
                        if not manual_turn_mode:
                            latency.mark_auto_stream_end()
                            await session.send_realtime_input(audio_stream_end=True)
                    elif ctrl_type == "change_round":
                        next_round = str(ctrl.get("round") or "").strip()
                        if next_round:
                            if manual_turn_mode and manual_turn_open:
                                manual_turn_open = False
                                latency.end_manual_turn()
                                await session.send_realtime_input(
                                    activity_end=types.ActivityEnd()
                                )
                            hint = ROUND_TRANSITION_HINTS.get(
                                next_round,
                                "Ask a crisp, role-specific question for this round.",
                            )
                            problem_info = ctrl.get("problem")
                            problem_directive = ""
                            if (
                                next_round == "Live Coding"
                                and isinstance(problem_info, dict)
                                and str(problem_info.get("title") or "").strip()
                            ):
                                p_title = str(problem_info.get("title")).strip()
                                p_prompt = str(problem_info.get("prompt") or "").strip()[:320]
                                problem_directive = (
                                    f" The candidate's Monaco editor is currently displaying the exact problem "
                                    f"'{p_title}'. Problem summary: {p_prompt} "
                                    "Introduce THAT exact problem on screen and ask them to walk through their approach, "
                                    "edge cases, and complexity. Do NOT invent a different coding problem from the resume."
                                )
                            print(
                                f"[Gemini Live] Transitioning round -> '{next_round}'"
                                f"{' (problem=' + str(problem_info.get('title')) + ')' if problem_directive else ''}",
                                flush=True,
                            )
                            latency.mark_prompt_sent(f"change_round:{next_round}")
                            await session.send_client_content(
                                turns=types.Content(
                                    role="user",
                                    parts=[
                                        types.Part(
                                            text=(
                                                f"[INTERVIEW SYSTEM] The candidate switched the session topic "
                                                f"to '{next_round}'. {hint}{problem_directive} "
                                                "Acknowledge the switch in one brief sentence without numbering rounds, "
                                                "then ask your opening question for this topic. Keep it to 2-3 spoken sentences, no markdown."
                                            )
                                        )
                                    ],
                                ),
                                turn_complete=True,
                            )
                            await _send_json_safe(
                                websocket,
                                {"type": "round_changed", "round": next_round},
                            )
                    elif ctrl_type == "code_snapshot":
                        language = str(ctrl.get("language") or "python").strip()
                        problem = str(ctrl.get("problem") or "Coding Problem").strip()
                        code = str(ctrl.get("code") or "")
                        if code.strip():
                            if manual_turn_mode and manual_turn_open:
                                manual_turn_open = False
                                latency.end_manual_turn()
                                await session.send_realtime_input(
                                    activity_end=types.ActivityEnd()
                                )

                            snapshot = {
                                "problem": problem,
                                "language": language,
                                "code": code,
                                "timestamp": time.time(),
                            }
                            code_snapshots.append(snapshot)
                            print(
                                f"[Code Snapshot #{len(code_snapshots)}] "
                                f"problem='{problem}' | language='{language}' | chars={len(code)}",
                                flush=True,
                            )
                            await _send_json_safe(
                                websocket,
                                {
                                    "type": "agent_status",
                                    "status": "Analyzing Code Snapshot",
                                },
                            )
                            latency.mark_prompt_sent("code_snapshot")
                            await session.send_client_content(
                                turns=types.Content(
                                    role="user",
                                    parts=[
                                        types.Part(
                                            text=(
                                                f"[CODE SNAPSHOT #{len(code_snapshots)}] "
                                                f"Problem: {problem} | Language: {language}\n"
                                                f"```\n{code[:6000]}\n```\n"
                                                "Silently inspect this code snapshot. Respond aloud with "
                                                "EXACTLY 1 brief, natural spoken question (1 to 2 sentences, "
                                                "no markdown, no code dictation) probing a specific edge case, "
                                                "bug, data-structure choice, or time/space complexity."
                                            )
                                        )
                                    ],
                                ),
                                turn_complete=True,
                            )
                            await _send_json_safe(
                                websocket,
                                {
                                    "type": "code_snapshot_ack",
                                    "problem": problem,
                                    "language": language,
                                    "count": len(code_snapshots),
                                },
                            )
                    elif ctrl_type == "text":
                        user_note = str(ctrl.get("text") or "").strip()
                        if user_note:
                            latency.mark_prompt_sent("text_turn")
                            await session.send_client_content(
                                turns=types.Content(
                                    role="user",
                                    parts=[types.Part(text=user_note)],
                                ),
                                turn_complete=True,
                            )
                            await _send_json_safe(
                                websocket,
                                {
                                    "type": "transcript",
                                    "speaker": "user",
                                    "text": user_note,
                                    "finished": True,
                                },
                            )
                    elif ctrl_type == "end":
                        break
            except WebSocketDisconnect:
                pass
            except asyncio.CancelledError:
                pass
            except Exception as exc:
                logger.exception("Error in frontend_to_gemini relay")
                await _send_json_safe(
                    websocket,
                    {"type": "error", "message": f"Upstream relay error: {exc}"},
                )
            finally:
                stop_event.set()

        async def gemini_to_frontend() -> None:
            try:
                while not stop_event.is_set():
                    async for response in session.receive():
                        if stop_event.is_set():
                            break

                        # Capture Gemini Live session resumption handle whenever updated
                        res_update = getattr(response, "session_resumption_update", None)
                        if res_update:
                            new_handle = getattr(res_update, "new_handle", None)
                            if new_handle:
                                latest_resumption_handle[0] = str(new_handle)
                                await _send_json_safe(
                                    websocket,
                                    {
                                        "type": "resumption_handle",
                                        "handle": str(new_handle),
                                    },
                                )

                        # Graceful GoAway notice before server closes idle/expiring session
                        if getattr(response, "go_away", None):
                            await _emit_paused("inactivity")
                            stop_event.set()
                            break

                        server_content = getattr(response, "server_content", None)
                        if not server_content:
                            continue

                        if getattr(server_content, "interrupted", False):
                            await _send_json_safe(websocket, {"type": "interrupted"})
                            latency.reset_after_turn()

                        interim_tx = getattr(server_content, "interim_input_transcription", None)
                        if interim_tx and getattr(interim_tx, "text", None):
                            latency.note_input_transcript(interim_tx.text)
                            await _send_json_safe(
                                websocket,
                                {
                                    "type": "transcript",
                                    "speaker": "user",
                                    "text": interim_tx.text,
                                    "interim": True,
                                    "finished": False,
                                },
                            )

                        in_tx = getattr(server_content, "input_transcription", None)
                        if in_tx and getattr(in_tx, "text", None):
                            latency.note_input_transcript(in_tx.text)
                            await _send_json_safe(
                                websocket,
                                {
                                    "type": "transcript",
                                    "speaker": "user",
                                    "text": in_tx.text,
                                    "interim": False,
                                    "finished": bool(getattr(in_tx, "finished", False)),
                                },
                            )

                        out_tx = getattr(server_content, "output_transcription", None)
                        if out_tx and getattr(out_tx, "text", None):
                            await _send_json_safe(
                                websocket,
                                {
                                    "type": "transcript",
                                    "speaker": "arjun",
                                    "text": out_tx.text,
                                    "interim": False,
                                    "finished": bool(getattr(out_tx, "finished", False)),
                                },
                            )

                        model_turn = getattr(server_content, "model_turn", None)
                        if model_turn and getattr(model_turn, "parts", None):
                            for part in model_turn.parts:
                                inline = getattr(part, "inline_data", None)
                                if inline and getattr(inline, "data", None):
                                    mime = str(getattr(inline, "mime_type", "") or "").lower()
                                    if not mime or "audio" in mime:
                                        data = inline.data
                                        if isinstance(data, bytes) and len(data) >= 2:
                                            latency.note_ai_audio(len(data))
                                            await websocket.send_bytes(data)

                        if getattr(server_content, "turn_complete", False):
                            await _send_json_safe(websocket, {"type": "turn_complete"})
                            latency.reset_after_turn()
            except WebSocketDisconnect:
                pass
            except asyncio.CancelledError:
                pass
            except Exception as exc:
                if not stop_event.is_set():
                    if _is_idle_or_inactivity_error(exc):
                        await _emit_paused("inactivity")
                    else:
                        logger.exception("Error in gemini_to_frontend relay")
                        await _send_json_safe(
                            websocket,
                            {"type": "error", "message": f"Gemini Live stream error: {exc}"},
                        )
            finally:
                stop_event.set()

        # Run upstream (browser -> Gemini) and downstream (Gemini -> browser) concurrently.
        # As soon as either task stops (disconnect, pause, or end), cancel the sibling cleanly.
        up_task = asyncio.create_task(frontend_to_gemini())
        down_task = asyncio.create_task(gemini_to_frontend())
        done, pending = await asyncio.wait(
            [up_task, down_task],
            return_when=asyncio.FIRST_COMPLETED,
        )
        stop_event.set()
        for task in pending:
            task.cancel()
        await asyncio.gather(*done, *pending, return_exceptions=True)

    # If the chosen Live model rejects optional config fields (thinking or session_resumption),
    # retry once cleanly without that field so voice sessions stay resilient across model updates.
    try:
        async with client.aio.live.connect(model=model_name, config=config) as session:
            await _run_relay(session, thinking_label)
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        err_lower = str(exc).lower()
        if _is_idle_or_inactivity_error(exc):
            await _emit_paused("inactivity")
        elif thinking_cfg is not None and "thinking" in err_lower:
            print(
                f"[Gemini Live] Model '{model_name}' rejected {thinking_label}; retrying without thinking_config.",
                flush=True,
            )
            fallback_config = build_live_config(
                blueprint=blueprint,
                current_round=current_round,
                voice_name=voice_name,
                manual_turn_mode=manual_turn_mode,
                thinking_cfg=None,
                resumption_handle=initial_resumption_handle,
            )
            try:
                async with client.aio.live.connect(
                    model=model_name, config=fallback_config
                ) as session:
                    await _run_relay(session, "omitted (fallback)")
            except WebSocketDisconnect:
                pass
            except Exception as fallback_exc:
                if _is_idle_or_inactivity_error(fallback_exc):
                    await _emit_paused("inactivity")
                else:
                    logger.exception("Failed fallback Gemini Live session")
                    await _send_json_safe(
                        websocket,
                        {"type": "error", "message": f"Gemini Live connection failed: {fallback_exc}"},
                    )
        elif "resumption" in err_lower or "handle" in err_lower:
            print(
                f"[Gemini Live] Model '{model_name}' rejected session_resumption config; retrying without it.",
                flush=True,
            )
            fallback_config = build_live_config(
                blueprint=blueprint,
                current_round=current_round,
                voice_name=voice_name,
                manual_turn_mode=manual_turn_mode,
                thinking_cfg=thinking_cfg,
                include_session_resumption=False,
            )
            try:
                async with client.aio.live.connect(
                    model=model_name, config=fallback_config
                ) as session:
                    await _run_relay(session, thinking_label)
            except WebSocketDisconnect:
                pass
            except Exception as fallback_exc:
                logger.exception("Failed fallback Gemini Live session")
                await _send_json_safe(
                    websocket,
                    {"type": "error", "message": f"Gemini Live connection failed: {fallback_exc}"},
                )
        else:
            logger.exception("Failed to connect Gemini Live session")
            await _send_json_safe(
                websocket,
                {"type": "error", "message": f"Gemini Live connection failed: {exc}"},
            )
    finally:
        print(f"[Gemini Live] Session closed for '{candidate_name}'", flush=True)
        try:
            await websocket.close()
        except Exception:
            pass
