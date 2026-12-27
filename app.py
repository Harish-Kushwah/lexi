import asyncio
import hashlib
import io
import json
import re
import uuid
from pathlib import Path

import edge_tts
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pypdf import PdfReader

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
GENERATED_DIR = BASE_DIR / "generated"
GENERATED_DIR.mkdir(exist_ok=True)
CACHE_DIR = GENERATED_DIR / "cache"
CACHE_DIR.mkdir(exist_ok=True)

app = FastAPI(title="PDF Audiobook Reader")
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
app.mount("/generated", StaticFiles(directory=GENERATED_DIR), name="generated")

VOICE = "en-US-AriaNeural"
RATE = "+0%"
MAX_UPLOAD_BYTES = 20 * 1024 * 1024
MAX_PAGES = 30
MAX_SENTENCES = 300

# In-memory job store for this single-process prototype.
JOBS = {}
AUDIO_LOCKS = {}
PDF_LOCKS = {}


def split_sentences(text: str):
    cleaned = re.sub(r"\s+", " ", text).strip()
    if not cleaned:
        return []
    parts = re.split(r"(?<=[.!?])\s+", cleaned)
    return [part.strip() for part in parts if part.strip()]


@app.get("/")
async def home():
    return FileResponse(STATIC_DIR / "index.html")


@app.post("/api/read")
async def read_pdf(file: UploadFile = File(...)):
    """Reuse cached extraction and sentence audio for identical PDF uploads."""
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Please upload a PDF file.")

    content = await file.read()
    if len(content) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="PDF is too large. Maximum size is 20 MB.")

    cache_key = hashlib.sha256(
        content + f"\0{VOICE}\0{RATE}".encode("utf-8")
    ).hexdigest()
    cache_dir = CACHE_DIR / cache_key
    metadata_path = cache_dir / "sentences.json"
    cache_lock = PDF_LOCKS.setdefault(cache_key, asyncio.Lock())

    try:
        async with cache_lock:
            cached = metadata_path.exists()
            if cached:
                items = json.loads(metadata_path.read_text(encoding="utf-8"))
            else:
                reader = PdfReader(io.BytesIO(content))
                if len(reader.pages) > MAX_PAGES:
                    raise HTTPException(
                        status_code=413,
                        detail=f"This prototype supports up to {MAX_PAGES} pages per upload."
                    )

                items = []
                for page_index, page in enumerate(reader.pages):
                    page_text = page.extract_text() or ""
                    for sentence in split_sentences(page_text):
                        items.append({"text": sentence, "page": page_index + 1})

                if not items:
                    raise HTTPException(
                        status_code=422,
                        detail="No selectable text was found. Scanned PDFs need OCR, which is not included yet."
                    )
                if len(items) > MAX_SENTENCES:
                    raise HTTPException(
                        status_code=413,
                        detail=f"This prototype supports up to {MAX_SENTENCES} sentences per upload."
                    )

                cache_dir.mkdir(parents=True, exist_ok=True)
                metadata_path.write_text(json.dumps(items, ensure_ascii=False), encoding="utf-8")

            job_id = uuid.uuid4().hex
            JOBS[job_id] = {"sentences": items, "directory": cache_dir, "cache_key": cache_key}

        return {
            "job_id": job_id,
            "filename": file.filename,
            "voice": VOICE,
            "rate": RATE,
            "cached": cached,
            "sentences": items
        }

    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Could not process this PDF: {exc}")


@app.post("/api/jobs/{job_id}/audio/{sentence_index}")
async def generate_sentence_audio(job_id: str, sentence_index: int):
    """Generate only the requested sentence audio and return it as soon as ready."""
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Reading session not found. Please upload the PDF again.")

    items = job["sentences"]
    if sentence_index < 0 or sentence_index >= len(items):
        raise HTTPException(status_code=404, detail="Sentence not found.")

    audio_path = job["directory"] / f"sentence_{sentence_index}.mp3"
    lock_key = (job["cache_key"], sentence_index)
    lock = AUDIO_LOCKS.setdefault(lock_key, asyncio.Lock())

    async with lock:
        if not audio_path.exists():
            try:
                communicate = edge_tts.Communicate(
                    items[sentence_index]["text"],
                    VOICE,
                    rate=RATE
                )
                await communicate.save(str(audio_path))
            except Exception as exc:
                raise HTTPException(status_code=502, detail=f"Audio generation failed: {exc}")

    return FileResponse(audio_path, media_type="audio/mpeg", filename=audio_path.name)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("app:app", host="127.0.0.1", port=8000, reload=True)
