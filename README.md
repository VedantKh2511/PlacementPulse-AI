# PlacementPulse AI

A full-stack, real-time **voice mock interview coach** and **Resume + Job Description "Gap & Grill" Analyzer** built with Next.js 16, FastAPI, Google Gemini (`gemini-4-live` & `gemini-3.5-flash-lite`), Monaco Editor, Recharts, and Firebase Auth / Cloud Firestore.

---

## Overview

PlacementPulse AI helps students and job seekers prepare realistically for technical placements:

1. **Audit fit before the interview (`/`):** Upload a text-based Resume PDF and paste a target Job Description (or click **Load Sample Resume & JD**). FastAPI extracts the PDF text via `pypdf` and generates a structured **Match & Risk Matrix** (Verified Strengths, Claims to Deep-Dive, JD Skill Gaps) plus 4 tailored opening questions.
2. **Practice live voice interviews (`/interview`):** Talk naturally with **Arjun** (Senior Technical Interviewer) powered by the Gemini Live API. Pick any topic freely — **no round locking or numeric sequencing**.
3. **Code live with verbal review (`Live Coding`):** Solve curated placement problems in an embedded **Monaco Editor** (Python, Java, C++, JavaScript) and click **Share Code Snapshot** for Arjun to ask an edge-case or complexity follow-up aloud.
4. **Review evidence-backed scorecards (`/results`):** Receive a 0–10 overall score ring, verdict badge, 7-dimension Recharts **RadarChart** (with optional Past Avg overlay), Strongest Moments vs. Better Answer coaching cards, and a 3-step Action Plan.
5. **Track progress over time (`/history`):** Monitor score trends on a Recharts `ComposedChart` (gradient area + trend line) and reopen past scorecards.

---

## Key Features

- **Free-Choice Interview Topics (Unnumbered & Unlocked):** Jump straight into or switch freely between **Resume Deep-Dive**, **Technical & Aptitude**, **Live Coding**, and **HR & Behavioral** — both before starting a call and mid-session.
- **Audio-Only Low-Latency Voice Studio:** Clean mic-only voice capture (no camera/video overhead), browser resampling to **16 kHz Int16 mono PCM** (`100 ms` chunks), **24 kHz** scheduled playback with instant **barge-in interruption**, **Manual Turn Mode** (`Start / Done Speaking` + `Space` shortcut) to eliminate server VAD delay, and an optional **Auto VAD** toggle.
- **Graceful Idle Handling:** Detects Gemini Live inactivity closes (`1008` / `409` / `go_away`) and shows a calm **Session Paused — Click Resume** banner while keeping the transcript and code snapshots intact.
- **Agent State Drawer:** Toggleable inspector showing Arjun's active topic, turn mode, Gemini Live model, live status, targeted claims/gaps, and submitted code snapshots.
- **3-Layer Gemini Resilience (`backend/gemini_utils.py`):** Per-model retries with jittered backoff (`429`/`500`/`503`/`504`) → automatic backup text model fallback (excluding deprecated `gemini-2.5-flash*` and non-text models) → SHA-256 disk cache fallback for `/api/analyze-fit`.
- **Single-Topic Fair Evaluation:** `/api/evaluate` detects which topic(s) were practiced and scores fairly without penalizing skipped topics.
- **Light-First Theme & Responsive Layout:** Explicit **Light Mode default** with anti-FOUC initialization, paired high-contrast Dark Mode toggle (syncing Monaco Editor and Recharts live), collapsible desktop sidebar (`248px` / `72px`), and mobile slide-over drawer + stacked workspace tabs.
- **Signed-Out Demo Mode:** Full workflow works without signing in. `/history` includes **Load Sample History (Demo)** (`localStorage` fallback with 3 upward-trending sample runs) and **Clear Sample Data**. Signing in with Google syncs blueprints and scorecards to Cloud Firestore (`users/{uid}/sessions`).

---

## Tech Stack

### Frontend (`frontend/package.json`)
- **Framework:** `next` `16.5.3` (App Router, Turbopack), `react` `19.3.1`, `react-dom` `19.3.1`
- **Styling:** `tailwindcss` `4.3.3`, `@tailwindcss/turbopack` `4.3.3`
- **Code Editor:** `@monaco-editor/react` `^4.7.0`
- **Charts & Icons:** `recharts` `^3.11.3`, `lucide-react` `^1.94.0`
- **Auth & Database:** `firebase` `^13.5.1`
- **Tooling:** `typescript` `^5`, `eslint` `^10`, `eslint-config-next` `16.5.3`

### Backend (`backend/requirements.txt`)
- **API & Server:** `fastapi`, `uvicorn[standard]`, `python-multipart`, `python-dotenv`
- **PDF Parsing:** `pypdf`
- **AI / Live Voice:** `google-genai` (`gemini-4-live` for Live audio, `gemini-3.5-flash-lite` primary REST JSON with dynamic backup discovery), `google-adk`
- **Validation:** `pydantic` (transitive via FastAPI / Google GenAI)

---

## Architecture Summary

```text
Browser (Next.js 16, :3000)
  ├── Routes: /  ·  /interview  ·  /results  ·  /history
  ├── Web Audio: 16 kHz Int16 PCM capture + 24 kHz playback queue
  ├── UI: Light/Dark semantic tokens, Monaco Editor, Recharts
  └── Firebase Client SDK: Google Sign-In + Cloud Firestore (users/{uid}/sessions)
        │
        ├── HTTP REST (fetch) ───────────────┐
        └── WebSocket (binary PCM + JSON) ───▼
FastAPI Backend (Python, :8000)
  ├── main.py            -> /health, /api/analyze-fit, /api/evaluate, /ws/interview
  ├── live_interview.py  -> Concurrent bidi relay to Gemini Live API ("Arjun")
  └── gemini_utils.py    -> Retry, dynamic fallback & SHA-256 disk cache
        │
        ├── REST JSON ──> Google Gemini (gemini-3.5-flash-lite -> backup flash models)
        └── Live Bidi ──> Google Gemini Live API (gemini-4-live, v1beta)
```

---

## Local Setup

### Prerequisites
- **Node.js** 18+
- **Python** 3.11+
- A **Google Gemini API key**
- *(Optional)* A **Firebase** project with Google Auth and Firestore enabled (the app still runs end-to-end in signed-out demo mode if omitted)

### 1. Backend (`backend/`)

```powershell
python -m venv backend/.venv
backend\.venv\Scripts\python.exe -m pip install -r backend/requirements.txt
copy backend\.env.example backend\.env
# Edit backend/.env and paste your GEMINI_API_KEY
backend\.venv\Scripts\python.exe -m uvicorn main:app --app-dir backend --reload --host 127.0.0.1 --port 8000
```

Verify health: `http://127.0.0.1:8000/health`

### 2. Frontend (`frontend/`)

```powershell
npm --prefix frontend install
copy frontend\.env.example frontend\.env.local
# Edit frontend/.env.local if connecting Firebase Auth & Firestore
npm --prefix frontend run dev -- --port 3000
```

Open `http://localhost:3000`.

### 3. Signed-Out Demo Mode

If you skip Firebase configuration or stay signed out:
- Click **Load Sample Resume & JD** on `/` to test PDF parsing (`Aarav_Mehta_Resume.pdf` generated in memory) and blueprint analysis.
- Run full voice and Live Coding interviews on `/interview` and view scorecards on `/results`.
- On `/history`, click **Load Sample History (Demo)** to preview 3 upward-trending sample sessions (`5.8 → 6.9 → 8.1`) stored locally in `localStorage`.

---

## API Overview

| Endpoint | Protocol | Purpose |
| --- | --- | --- |
| `GET /health` | HTTP | Liveness check confirming `GEMINI_API_KEY` is loaded |
| `POST /api/analyze-fit` | HTTP (`multipart/form-data`) | Resume PDF + JD → structured Gap & Grill blueprint (`source: "live"` or `"cache_fallback"`) |
| `POST /api/evaluate` | HTTP (`application/json`) | Blueprint + transcript + code snapshots → 7-dimension scorecard |
| `WS /ws/interview` | WebSocket | Bidirectional 16 kHz / 24 kHz PCM audio, transcripts, barge-in, `initial_round` & `change_round` sync, `code_snapshot`, and `session_paused` recovery |

---

## Security & Privacy Notes

- `GEMINI_API_KEY` lives **only** in `backend/.env` and is never sent to the browser.
- `.env`, `.env.*`, `backend/.env`, `frontend/.env.local`, `node_modules/`, `.next/`, `.venv/`, and `backend/cache/` are ignored via `.gitignore`.
- `backend/.env.example` and `frontend/.env.example` contain placeholder strings only.

---

## Future Scope

- Code execution sandbox / automated test-case runner inside the Live Coding Arena
- Exportable PDF scorecard downloads directly from `/results`
- Role-specific interview tracks (Data Science, DevOps, Frontend, System Design)
- Accent/noise-robust analytics (speaking pace, filler-word tracking)
- Cloud deployment with HTTPS/WSS termination and per-user rate limiting
