"""
Reusable 3-layer resilience wrapper for structured-JSON Gemini REST calls (`/api/analyze-fit` and `/api/evaluate`).

Resilience layers:
1. Per-model retries (up to 3 attempts) for transient 429/500/503/504 errors using jittered backoff.
2. Dynamic backup model fallback via `GEMINI_FALLBACK_MODEL` or `client.models.list()`, explicitly
   excluding deprecated/404 models (`gemini-2.5-flash`, `gemini-2.5-flash-lite`) and non-text models.
3. Optional SHA-256 disk cache (`backend/cache/blueprints.json`) used by `/api/analyze-fit` when
   every live model is temporarily overloaded.
"""

import asyncio
import hashlib
import json
import logging
import os
import random
import re
from pathlib import Path
from typing import Any, Type, TypeVar

from google import genai
from google.genai import types
from pydantic import BaseModel

logger = logging.getLogger("placementpulse.gemini")

T = TypeVar("T", bound=BaseModel)

DEFAULT_PRIMARY_MODEL = "gemini-3.5-flash-lite"
_RETRY_BACKOFFS_SEC = (1.5, 3.0, 5.0)
_TRANSIENT_CODES = {429, 500, 503, 504}
_TRANSIENT_MARKERS = (
    "503",
    "504",
    "429",
    "unavailable",
    "overloaded",
    "resource_exhausted",
    "high demand",
    "temporarily unavailable",
)
_EXCLUDED_SUBSTRINGS = (
    "live",
    "audio",
    "tts",
    "embedding",
    "imagen",
    "veo",
    "image",
    "transcribe",
    "translate",
    "robotics",
    "omni",
)
_EXCLUDED_EXACT = {
    "gemini-2.5-flash",       # Returns 404 on this API key
    "gemini-2.5-flash-lite",  # Returns 404 on this API key
}

_cached_text_models: list[str] | None = None

CACHE_DIR = Path(__file__).resolve().parent / "cache"
BLUEPRINT_CACHE_PATH = CACHE_DIR / "blueprints.json"


class SimulatedTransientError(RuntimeError):
    """Raised internally when ?simulate_503=true forces a dry-run outage test."""

    def __init__(self, message: str = "503 UNAVAILABLE (simulated dry-run outage)") -> None:
        super().__init__(message)
        self.code = 503


class AllModelsTransientError(RuntimeError):
    """Raised when every attempted Gemini model failed with transient busy/overload errors."""

    def __init__(self, message: str, attempted_models: list[str]) -> None:
        super().__init__(message)
        self.attempted_models = attempted_models


def is_transient_gemini_error(err: Exception) -> bool:
    """Return True for temporary overload/rate-limit errors (429/500/503/504) safe to retry."""
    code = getattr(err, "code", None) or getattr(err, "status_code", None)
    if code in _TRANSIENT_CODES:
        return True
    text = str(err).lower()
    return any(marker in text for marker in _TRANSIENT_MARKERS)


def _is_not_found_error(err: Exception) -> bool:
    """Detect HTTP 404 / NOT_FOUND so deprecated backup candidates are skipped cleanly."""
    code = getattr(err, "code", None) or getattr(err, "status_code", None)
    if code == 404:
        return True
    text = str(err).lower()
    return "404" in text or "not_found" in text


def _version_tuple(model_name: str) -> tuple[int, ...]:
    """Extract numeric version parts (e.g. 'gemini-3.1-flash-lite' -> (3, 1)) for sorting."""
    nums = [int(n) for n in re.findall(r"\d+", model_name)]
    return tuple(nums) if nums else (0,)


def _backup_sort_key(model_name: str) -> tuple[int, tuple[int, ...], int, str]:
    """Rank discovered text models: prefer newer stable `flash-lite`, then `flash`, then others."""
    low = model_name.lower()
    # Prefer fast, low-congestion flash-lite text models first, then current flash models
    is_flash = 0 if "flash" in low else 1
    is_not_lite = 0 if "lite" in low else 1
    is_preview = 1 if "preview" in low else 0
    neg_ver = tuple(-n for n in _version_tuple(low))
    return (is_flash, neg_ver, is_not_lite + is_preview, low) if is_not_lite == 0 else (is_flash + 1, neg_ver, is_preview, low)


def _discover_text_models(client: genai.Client) -> list[str]:
    """Query `client.models.list()` once per process and cache ranked text `generateContent` backups."""
    global _cached_text_models
    if _cached_text_models is not None:
        return _cached_text_models

    discovered: list[str] = []
    for model in client.models.list():
        actions = getattr(model, "supported_actions", None) or []
        raw_name = getattr(model, "name", None)
        if not raw_name or "generateContent" not in actions:
            continue
        name = str(raw_name).replace("models/", "").strip()
        low = name.lower()
        if low in _EXCLUDED_EXACT:
            continue
        if any(bad in low for bad in _EXCLUDED_SUBSTRINGS):
            continue
        discovered.append(name)

    discovered.sort(key=_backup_sort_key)
    _cached_text_models = discovered
    print(
        f"[Gemini Fallback] Cached {len(discovered)} generateContent backup candidates: "
        f"{', '.join(discovered[:6])}",
        flush=True,
    )
    return discovered


def get_fallback_models(
    client: genai.Client,
    primary_model: str,
    max_backups: int = 2,
) -> list[str]:
    """Return up to `max_backups` backup model IDs, honoring `GEMINI_FALLBACK_MODEL` env var first."""
    backups: list[str] = []
    seen = {primary_model.lower(), *(m.lower() for m in _EXCLUDED_EXACT)}

    env_fallback = os.getenv("GEMINI_FALLBACK_MODEL", "").strip().replace("models/", "")
    if env_fallback and env_fallback.lower() not in seen:
        backups.append(env_fallback)
        seen.add(env_fallback.lower())

    if len(backups) < max_backups:
        try:
            candidates = _discover_text_models(client)
        except Exception as exc:
            logger.warning("Could not list Gemini backup models: %s", exc)
            print(f"[Gemini Fallback] Could not list backup models: {exc}", flush=True)
            candidates = []

        for name in candidates:
            if name.lower() in seen:
                continue
            backups.append(name)
            seen.add(name.lower())
            if len(backups) >= max_backups:
                break

    return backups[:max_backups]


def _call_gemini_structured_sync(
    client: genai.Client,
    model_name: str,
    prompt_contents: Any,
    schema: Type[T],
    temperature: float,
) -> T:
    """Execute one blocking structured-JSON Gemini call (invoked inside `asyncio.to_thread`)."""
    response = client.models.generate_content(
        model=model_name,
        contents=prompt_contents,
        config=types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=schema,
            temperature=temperature,
        ),
    )
    raw_text = (getattr(response, "text", None) or "").strip()
    if not raw_text:
        raise RuntimeError(f"Model '{model_name}' returned an empty response.")
    return schema.model_validate_json(raw_text)


async def generate_json_with_fallback(
    prompt_contents: Any,
    schema: Type[T],
    primary_model: str = DEFAULT_PRIMARY_MODEL,
    temperature: float = 0.3,
    simulate_503: bool = False,
    simulate_503_all: bool = False,
    max_attempts_per_model: int = 3,
    backoff_schedule: tuple[float, ...] = _RETRY_BACKOFFS_SEC,
) -> tuple[T, str]:
    """
    Reusable async structured-JSON Gemini caller with:
    - Up to 3 retries per model for transient 429/500/503/504 errors (exponential backoff + jitter)
    - Automatic fallback to GEMINI_FALLBACK_MODEL or up to 2 discovered generateContent flash models
    - Safe non-blocking execution via asyncio.to_thread so /ws/interview audio is never stalled
    Returns (parsed_schema_instance, actual_model_used).
    """
    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY is not configured in backend/.env.")

    # Disable SDK's hidden tenacity retry loop so our explicit backoff + model fallback controls latency cleanly
    client = genai.Client(
        api_key=api_key,
        http_options=types.HttpOptions(
            retry_options=types.HttpRetryOptions(attempts=1),
            timeout=20000,
        ),
    )
    backup_models = await asyncio.to_thread(get_fallback_models, client, primary_model, 2)
    models_to_try = [primary_model, *backup_models]

    last_error: Exception | None = None
    saw_transient = False

    for model_idx, model_name in enumerate(models_to_try):
        is_primary = model_idx == 0
        for attempt in range(1, max_attempts_per_model + 1):
            try:
                if simulate_503_all:
                    raise SimulatedTransientError(
                        f"503 UNAVAILABLE (simulated outage on {model_name})"
                    )
                if simulate_503 and is_primary:
                    raise SimulatedTransientError(
                        f"503 UNAVAILABLE (simulated primary outage on {model_name})"
                    )

                result = await asyncio.to_thread(
                    _call_gemini_structured_sync,
                    client,
                    model_name,
                    prompt_contents,
                    schema,
                    temperature,
                )
                if not is_primary or attempt > 1:
                    print(
                        f"[Gemini Fallback] Succeeded with model='{model_name}' "
                        f"(attempt {attempt}/{max_attempts_per_model})",
                        flush=True,
                    )
                return result, model_name

            except Exception as exc:
                last_error = exc
                if is_transient_gemini_error(exc):
                    saw_transient = True
                    if attempt < max_attempts_per_model:
                        base_delay = backoff_schedule[
                            min(attempt - 1, len(backoff_schedule) - 1)
                        ]
                        delay = round(base_delay * random.uniform(0.85, 1.15), 2)
                        err_brief = str(exc).replace("\n", " ")[:120]
                        print(
                            f"[Gemini Retry] model='{model_name}' attempt {attempt}/{max_attempts_per_model} "
                            f"hit transient error ({err_brief}); retrying in {delay}s...",
                            flush=True,
                        )
                        await asyncio.sleep(delay)
                        continue
                    print(
                        f"[Gemini Fallback] Exhausted retries on model='{model_name}' "
                        f"({max_attempts_per_model}/{max_attempts_per_model}).",
                        flush=True,
                    )
                    break

                # If a backup model is unavailable (404), skip gracefully to the next backup
                if _is_not_found_error(exc) and not is_primary:
                    print(
                        f"[Gemini Fallback] Backup model='{model_name}' returned 404; skipping.",
                        flush=True,
                    )
                    break

                # Non-transient error (e.g., bad schema/auth) — surface immediately
                raise

    if saw_transient:
        raise AllModelsTransientError(
            "All configured Gemini models are temporarily busy or unavailable.",
            attempted_models=models_to_try,
        ) from last_error

    raise RuntimeError(
        f"Gemini generation failed across models {models_to_try}: {last_error}"
    ) from last_error


def compute_blueprint_cache_key(resume_text: str, job_description: str) -> str:
    """Return a deterministic SHA-256 digest of whitespace-normalized resume text + JD text."""
    norm_resume = " ".join(resume_text.split()).strip().lower()
    norm_jd = " ".join(job_description.split()).strip().lower()
    digest = hashlib.sha256(f"{norm_resume}\n---\n{norm_jd}".encode("utf-8")).hexdigest()
    return digest


def _read_cache_dict() -> dict[str, Any]:
    if not BLUEPRINT_CACHE_PATH.exists():
        return {}
    try:
        data = json.loads(BLUEPRINT_CACHE_PATH.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception as exc:
        logger.warning("Failed to read blueprint cache: %s", exc)
        return {}


def load_blueprint_cache(cache_key: str) -> dict[str, Any] | None:
    """Look up a previously generated blueprint dict by SHA-256 key, or return None."""
    cache = _read_cache_dict()
    entry = cache.get(cache_key)
    return entry if isinstance(entry, dict) else None


def save_blueprint_cache(cache_key: str, payload: dict[str, Any]) -> None:
    """Persist a successful blueprint atomically via a `.tmp` swap so concurrent writes never corrupt JSON."""
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        cache = _read_cache_dict()
        cache[cache_key] = payload
        tmp_path = BLUEPRINT_CACHE_PATH.with_suffix(".json.tmp")
        tmp_path.write_text(
            json.dumps(cache, indent=2, ensure_ascii=False),
            encoding="utf-8",
        )
        tmp_path.replace(BLUEPRINT_CACHE_PATH)
    except Exception as exc:
        logger.warning("Failed to persist blueprint cache: %s", exc)
