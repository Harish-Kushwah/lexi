# PDF Audiobook Reader — Version 1.1

This version starts audio generation progressively instead of converting the entire PDF before playback.

## Run on Linux

```bash
cd pdf_audiobook_reader
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
python3 app.py
```

Open `http://127.0.0.1:8000`.

## What changed in v1.1

1. The browser previews the PDF immediately using PDF.js.
2. The backend extracts text and returns the sentence list without generating all audio.
3. The browser requests audio for the first few sentences.
4. The first sentence can start playing as soon as its MP3 is ready.
5. A small buffer of upcoming sentences is generated in the background.
6. The next sentence is played automatically when the current one ends.
7. Re-uploading an identical PDF reuses its saved text extraction and previously generated sentence audio.

## Files

- `app.py`: FastAPI backend, PDF text extraction, on-demand Edge TTS audio generation.
- `static/index.html`: page structure.
- `static/styles.css`: visual styling.
- `static/app.js`: PDF preview, progressive audio fetching, playback and sentence highlighting.
- `requirements.txt`: Python dependencies.

## Notes and limitations

- Browser autoplay policies may prevent audio from starting automatically. If that happens, press Play once; generation has already started.
- Active job IDs are kept in server memory. Restarting the server clears active jobs, while cached PDF extraction and sentence audio remain in `generated/cache/` and are reused after another upload.
- It supports text-based PDFs, up to 20 MB, 30 pages and 300 sentences.
- Scanned PDFs require OCR, not included.
- Edge TTS needs internet access and is not an official guaranteed-availability API.
- The PDF is uploaded to your backend and extracted text is sent to the online Edge TTS service. Do not use confidential documents.
- Generated audio files accumulate in `generated/`; clean old job folders periodically.
- For production, add authentication, expiration/cleanup, persistent job storage, request throttling and a supported commercial TTS provider.
