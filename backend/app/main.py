import asyncio
import hashlib
import io
import json
import logging
import os
import re
import tempfile
from pathlib import Path

import edge_tts
from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from dotenv import load_dotenv
from pypdf import PdfReader
from starlette.concurrency import run_in_threadpool

logger = logging.getLogger("pdf_audiobook")
BACKEND_DIR = Path(__file__).resolve().parents[1]
load_dotenv(BACKEND_DIR / ".env")

VOICE_OPTIONS = [
    {"id": "hi-IN-SwaraNeural", "label": "Swara · Hindi (India) · Female"},
    {"id": "hi-IN-MadhurNeural", "label": "Madhur · Hindi (India) · Male"},
    {"id": "en-US-AriaNeural", "label": "Aria · English (US) · Female"},
    {"id": "en-US-JennyNeural", "label": "Jenny · English (US) · Female"},
    {"id": "en-US-GuyNeural", "label": "Guy · English (US) · Male"},
    {"id": "en-US-ChristopherNeural", "label": "Christopher · English (US) · Male"},
    {"id": "en-GB-SoniaNeural", "label": "Sonia · English (UK) · Female"},
    {"id": "en-GB-RyanNeural", "label": "Ryan · English (UK) · Male"},
    {"id": "en-IN-NeerjaNeural", "label": "Neerja · English (India) · Female"},
    {"id": "en-IN-PrabhatNeural", "label": "Prabhat · English (India) · Male"},
    {"id": "en-AU-NatashaNeural", "label": "Natasha · English (Australia) · Female"},
]
VOICE_IDS = {option["id"] for option in VOICE_OPTIONS}
DEFAULT_VOICE = os.getenv("VOICE", "en-US-AriaNeural")
if DEFAULT_VOICE not in VOICE_IDS:
    DEFAULT_VOICE = "en-US-AriaNeural"
VOICE_RATE = os.getenv("VOICE_RATE", "+0%")
MAX_UPLOAD_BYTES = int(os.getenv("MAX_UPLOAD_BYTES", str(20 * 1024 * 1024)))
MAX_PAGES = int(os.getenv("MAX_PAGES", "30"))
MAX_SENTENCES = int(os.getenv("MAX_SENTENCES", "300"))
IS_VERCEL = os.getenv("VERCEL") == "1"
if IS_VERCEL and "MAX_UPLOAD_BYTES" not in os.environ:
    # Vercel's default function request limit is 4.5 MB, including multipart overhead.
    MAX_UPLOAD_BYTES = 4 * 1024 * 1024
DEFAULT_CACHE_DIR = "/tmp/pdf-audiobook-cache" if IS_VERCEL else str(BACKEND_DIR / "data" / "cache")
CACHE_DIR = Path(os.getenv("AUDIO_CACHE_DIR", DEFAULT_CACHE_DIR)).resolve()
CACHE_DIR.mkdir(parents=True, exist_ok=True)

cors_origins = [origin.strip() for origin in os.getenv("CORS_ORIGINS", "http://localhost:5173").split(",") if origin.strip()]
app = FastAPI(title="PDF Audiobook API", version="2.0.0", docs_url=None, redoc_url=None)
app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type"],
)

# Locks prevent duplicate extraction or TTS generation within one worker process.
DOCUMENT_LOCKS: dict[str, asyncio.Lock] = {}
AUDIO_LOCKS: dict[tuple[str, str, int], asyncio.Lock] = {}


def split_sentences(text: str) -> list[str]:
    normalized = re.sub(r"\s+", " ", text).strip()
    if not normalized:
        return []
    return [part.strip() for part in re.split(r"(?<=[.!?।॥])\s+", normalized) if part.strip()]


def detect_document_language(items: list[dict[str, str | int]]) -> str:
    text = " ".join(str(item["text"]) for item in items)
    letters = re.findall(r"[A-Za-z\u0900-\u097F]", text)
    devanagari = re.findall(r"[\u0900-\u097F]", text)
    if letters and len(devanagari) / len(letters) >= 0.2:
        return "hi"
    return "en"


def document_cache_key(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def extract_pdf_sentences(content: bytes) -> list[dict[str, str | int]]:
    reader = PdfReader(io.BytesIO(content), strict=False)
    if reader.is_encrypted:
        raise HTTPException(status_code=422, detail="Password-protected PDFs are not supported.")
    if len(reader.pages) > MAX_PAGES:
        raise HTTPException(status_code=413, detail=f"This service supports up to {MAX_PAGES} pages per PDF.")

    items = []
    for page_index, page in enumerate(reader.pages):
        for sentence in split_sentences(page.extract_text() or ""):
            items.append({"text": sentence, "page": page_index + 1})
            if len(items) > MAX_SENTENCES:
                raise HTTPException(status_code=413, detail=f"This service supports up to {MAX_SENTENCES} sentences per PDF.")
    if not items:
        raise HTTPException(status_code=422, detail="No selectable text was found. Scanned PDFs need OCR.")
    return items


def cache_paths(document_id: str) -> tuple[Path, Path]:
    if not re.fullmatch(r"[0-9a-f]{64}", document_id):
        raise HTTPException(status_code=404, detail="Reading session not found.")
    directory = CACHE_DIR / document_id
    return directory, directory / "sentences.json"


async def read_limited_upload(file: UploadFile) -> bytes:
    content = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(content) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail=f"PDF is too large. Maximum size is {MAX_UPLOAD_BYTES // (1024 * 1024)} MB.")
    return content


@app.get("/api/v1/health")
async def health():
    return {"status": "ok"}


@app.get("/api/v1/voices")
async def list_voices():
    return {"default_voice": DEFAULT_VOICE, "voices": VOICE_OPTIONS}


@app.post("/api/v1/read")
async def read_pdf(file: UploadFile = File(...), voice: str = Form(DEFAULT_VOICE)):
    if not file.filename or Path(file.filename).suffix.lower() != ".pdf":
        raise HTTPException(status_code=400, detail="Please upload a PDF file.")
    if voice not in VOICE_IDS:
        raise HTTPException(status_code=400, detail="Choose a voice from the available voice list.")

    content = await read_limited_upload(file)
    if b"%PDF-" not in content[:1024]:
        raise HTTPException(status_code=400, detail="The uploaded file is not a valid PDF.")

    document_id = document_cache_key(content)
    directory, metadata_path = cache_paths(document_id)
    lock = DOCUMENT_LOCKS.setdefault(document_id, asyncio.Lock())

    try:
        async with lock:
            cached = metadata_path.is_file()
            if cached:
                items = json.loads(metadata_path.read_text(encoding="utf-8"))
            else:
                items = await run_in_threadpool(extract_pdf_sentences, content)

                directory.mkdir(parents=True, exist_ok=True)
                temporary_metadata = directory / "sentences.json.tmp"
                temporary_metadata.write_text(json.dumps(items, ensure_ascii=False), encoding="utf-8")
                os.replace(temporary_metadata, metadata_path)

        language = detect_document_language(items)
        return {
            "document_id": document_id,
            "filename": Path(file.filename).name,
            "voice": voice,
            "rate": VOICE_RATE,
            "cached": cached,
            "language": language,
            "suggested_voice": "hi-IN-SwaraNeural" if language == "hi" else "en-US-AriaNeural",
            "sentences": items,
        }
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("PDF processing failed")
        raise HTTPException(status_code=400, detail="Could not process this PDF.") from exc
    finally:
        await file.close()


@app.get("/api/v1/documents/{document_id}/audio/{sentence_index}")
async def get_sentence_audio(document_id: str, sentence_index: int, voice: str = Query(DEFAULT_VOICE)):
    if voice not in VOICE_IDS:
        raise HTTPException(status_code=400, detail="Choose a voice from the available voice list.")
    directory, metadata_path = cache_paths(document_id)
    if not metadata_path.is_file():
        raise HTTPException(status_code=404, detail="Reading session not found. Upload the PDF again.")

    try:
        items = json.loads(metadata_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        logger.exception("Cached document metadata could not be read")
        raise HTTPException(status_code=500, detail="Saved reading data is unavailable.") from exc

    if sentence_index < 0 or sentence_index >= len(items):
        raise HTTPException(status_code=404, detail="Sentence not found.")

    voice_cache_id = hashlib.sha256(f"{voice}\0{VOICE_RATE}".encode("utf-8")).hexdigest()[:24]
    audio_directory = directory / "audio" / voice_cache_id
    audio_directory.mkdir(parents=True, exist_ok=True)
    audio_path = audio_directory / f"sentence_{sentence_index}.mp3"
    lock = AUDIO_LOCKS.setdefault((document_id, voice_cache_id, sentence_index), asyncio.Lock())
    async with lock:
        if not audio_path.is_file():
            temporary_path = None
            try:
                with tempfile.NamedTemporaryFile(prefix=f"sentence_{sentence_index}_", suffix=".mp3", dir=directory, delete=False) as temporary_file:
                    temporary_path = Path(temporary_file.name)
                communicator = edge_tts.Communicate(items[sentence_index]["text"], voice, rate=VOICE_RATE)
                await communicator.save(str(temporary_path))
                os.replace(temporary_path, audio_path)
            except Exception as exc:
                if temporary_path:
                    temporary_path.unlink(missing_ok=True)
                logger.exception("Sentence audio generation failed for %s:%s", document_id, sentence_index)
                raise HTTPException(status_code=502, detail="Speech generation failed. Please retry.") from exc

    return FileResponse(
        audio_path,
        media_type="audio/mpeg",
        filename=audio_path.name,
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )
