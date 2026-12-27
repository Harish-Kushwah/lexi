# PDF Audiobook Reader

The app is split into a React + Vite frontend and a FastAPI backend. The frontend renders the PDF locally, fits each page to the available screen height, and highlights the sentence currently being read. The sidebar holds document progress, voice, and playback speed. Changing voices on an open PDF resumes at the current sentence. FastAPI extracts text and generates sentence audio on demand.

## Local development

Use Node.js 22.12 or newer and Python 3.12 or newer.

Backend terminal:

```bash
cd backend
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

Frontend terminal:

```bash
cd frontend
npm ci
cp .env.example .env
npm run dev
```

Open <http://localhost:5173>. Vite proxies `/api` requests to FastAPI at `localhost:8000`.

## Container deployment

```bash
docker compose up --build -d
```

Open <http://localhost:8080>. Nginx serves the built frontend and proxies `/api/` to FastAPI. The backend cache is stored in the named `audiobook-cache` volume. Set `APP_PORT`, upload limits, voice, and rate in the environment before deployment.

## Vercel deployment

Deploy `frontend/` and `backend/` as separate Vercel projects from this repository, using each directory as its project root. Set `VITE_API_BASE_URL` on the frontend project to the backend project's public URL, then redeploy the frontend. Set `CORS_ORIGINS` on the backend to the frontend's Vercel URL and custom domain. Vercel's default function request limit is 4.5 MB, so this deployment defaults to 4 MiB PDFs unless a larger platform limit is enabled and `MAX_UPLOAD_BYTES` is set accordingly. Vercel's `/tmp` cache is temporary and instance-local; persistent PDF/audio reuse requires connecting durable storage before relying on it in production.

## API

- `GET /api/v1/health` reports process health.
- `GET /api/v1/voices` returns the supported voices and default voice.
- `POST /api/v1/read` accepts multipart `file` and `voice` fields and returns a deterministic `document_id`, extracted sentences, and whether the extraction was cached.
- `GET /api/v1/documents/{document_id}/audio/{sentence_index}?voice=...` generates the selected voice on first request and serves its saved MP3 on later requests.

Text extraction is cached by the exact PDF bytes. Hindi and English selectable text are supported, including Hindi danda sentence punctuation; Hindi PDFs with Devanagari text automatically select a Hindi voice unless the reader has chosen a voice. Scanned PDFs still need OCR. Generated sentence audio is cached separately by PDF, selected voice, and speech rate, so changing voices reuses extraction and keeps each voice's existing audio available across server restarts. A PDF is rendered in the browser and is not saved by the backend. The backend keeps extracted sentences and generated MP3s in its cache volume.

## Limits and deployment notes

- Defaults: 20 MB, 30 pages, and 300 sentences per upload.
- Scanned PDFs need OCR. Password-protected PDFs are rejected.
- Audio generation uses the Edge TTS community client and requires outbound network access. It is not a guaranteed commercial speech API; production deployments with uptime or privacy requirements should use a supported provider.
- The cache volume grows as unique PDFs are uploaded. Set a retention and cleanup policy for the deployment.
- Put the app behind TLS and add authentication, request rate limits, monitoring, backups, and a supported TTS provider before exposing it to untrusted or sensitive workloads.

## Layout

```text
frontend/   React, Vite, PDF.js, Nginx production image
backend/    FastAPI API, PDF extraction, TTS, persistent cache
```
