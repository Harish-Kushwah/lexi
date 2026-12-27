import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '');
const MAX_PREFETCH = 4;
const DEFAULT_VOICE = 'en-US-AriaNeural';
const FALLBACK_VOICES = [
  { id: 'en-US-AriaNeural', label: 'Aria · English (US) · Female' },
  { id: 'en-US-JennyNeural', label: 'Jenny · English (US) · Female' },
  { id: 'en-US-GuyNeural', label: 'Guy · English (US) · Male' },
  { id: 'en-US-ChristopherNeural', label: 'Christopher · English (US) · Male' },
  { id: 'en-GB-SoniaNeural', label: 'Sonia · English (UK) · Female' },
  { id: 'en-GB-RyanNeural', label: 'Ryan · English (UK) · Male' },
  { id: 'en-IN-NeerjaNeural', label: 'Neerja · English (India) · Female' },
  { id: 'en-IN-PrabhatNeural', label: 'Prabhat · English (India) · Male' },
  { id: 'en-AU-NatashaNeural', label: 'Natasha · English (Australia) · Female' },
];
let pdfjsLibPromise;

function loadPdfJs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import('pdfjs-dist').then((pdfjsLib) => {
      pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
      return pdfjsLib;
    });
  }
  return pdfjsLibPromise;
}

function words(value) {
  return value.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
}

function getPageFitHeight() {
  const reservedHeight = window.innerWidth <= 560 ? 550 : window.innerWidth <= 880 ? 500 : 340;
  return Math.max(200, window.innerHeight - reservedHeight);
}

function findSentenceRects(pdfjsLib, textContent, sentence, viewport) {
  const targets = words(sentence);
  if (!targets.length) return [];
  const tokens = [];
  textContent.items.forEach((item, itemIndex) => {
    if (typeof item.str !== 'string') return;
    words(item.str).forEach((token) => tokens.push({ token, itemIndex }));
  });

  let start = -1;
  for (let index = 0; index <= tokens.length - targets.length; index += 1) {
    if (targets.every((word, offset) => tokens[index + offset].token === word)) {
      start = index;
      break;
    }
  }
  if (start < 0) return [];

  const indexes = new Set(tokens.slice(start, start + targets.length).map((token) => token.itemIndex));
  return [...indexes].map((itemIndex) => {
    const item = textContent.items[itemIndex];
    const transform = pdfjsLib.Util.transform(viewport.transform, item.transform);
    const height = Math.max((item.height || 8) * viewport.scale, 8);
    return {
      left: transform[4],
      top: transform[5] - height,
      width: Math.max((item.width || 0) * viewport.scale, 3),
      height,
    };
  });
}

export default function App() {
  const fileInputRef = useRef(null);
  const canvasRef = useRef(null);
  const pageStageRef = useRef(null);
  const audioRef = useRef(null);
  const documentRef = useRef(null);
  const documentIdRef = useRef(null);
  const fileRef = useRef(null);
  const voiceRef = useRef(DEFAULT_VOICE);
  const userPickedVoiceRef = useRef(false);
  const sentencesRef = useRef([]);
  const currentIndexRef = useRef(0);
  const runIdRef = useRef(0);
  const playRequestRef = useRef(0);
  const audioCacheRef = useRef(new Map());

  const [pdfDocument, setPdfDocument] = useState(null);
  const [pdfjsLib, setPdfjsLib] = useState(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageWidth, setPageWidth] = useState(0);
  const [pageHeight, setPageHeight] = useState(getPageFitHeight);
  const [renderedPage, setRenderedPage] = useState(null);
  const [fileName, setFileName] = useState('');
  const [voices, setVoices] = useState(FALLBACK_VOICES);
  const [voice, setVoice] = useState(DEFAULT_VOICE);
  const [sentences, setSentences] = useState([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [status, setStatusText] = useState('Choose a PDF to get started.');
  const [statusError, setStatusError] = useState(false);
  const [busy, setBusy] = useState(false);

  function setStatus(message, isError) {
    setStatusText(message);
    setStatusError(Boolean(isError));
  }

  useEffect(() => {
    const element = pageStageRef.current;
    if (!element) return undefined;
    const observer = new ResizeObserver((entries) => {
      setPageWidth(entries[0].contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const updatePageHeight = () => setPageHeight(getPageFitHeight());
    window.addEventListener('resize', updatePageHeight);
    return () => window.removeEventListener('resize', updatePageHeight);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch(API_BASE + '/api/v1/voices')
      .then(async (response) => {
        if (!response.ok) throw new Error('Voice list is unavailable.');
        return response.json();
      })
      .then((result) => {
        if (cancelled || !Array.isArray(result.voices) || !result.voices.length) return;
        setVoices(result.voices);
        if (!userPickedVoiceRef.current && result.default_voice) {
          voiceRef.current = result.default_voice;
          setVoice(result.default_voice);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!pdfDocument || !pdfjsLib || !pageWidth) return undefined;
    let cancelled = false;
    let renderTask = null;

    async function renderPage() {
      try {
        const page = await pdfDocument.getPage(pageNumber);
        const baseViewport = page.getViewport({ scale: 1 });
        const fitScale = Math.max(Math.min(pageWidth / baseViewport.width, pageHeight / baseViewport.height), 0.2);
        const renderPixelRatio = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale: fitScale * renderPixelRatio });
        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;

        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        canvas.style.width = (baseViewport.width * fitScale) + 'px';
        canvas.style.height = (baseViewport.height * fitScale) + 'px';
        const context = canvas.getContext('2d', { alpha: false });
        renderTask = page.render({ canvasContext: context, viewport });
        await renderTask.promise;
        if (cancelled) return;

        const textContent = await page.getTextContent();
        if (!cancelled) setRenderedPage({ pageNumber, viewport, textContent, renderPixelRatio });
      } catch (error) {
        if (error?.name !== 'RenderingCancelledException' && !cancelled) {
          setStatus('Could not render this PDF page. Try opening the file again.');
        }
      }
    }

    renderPage();
    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [pdfDocument, pdfjsLib, pageNumber, pageWidth, pageHeight]);

  useEffect(() => {
    const activeSentence = sentences[currentIndex];
    if (activeSentence) setPageNumber(activeSentence.page);
  }, [currentIndex, sentences]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = speed;
  }, [speed]);

  useEffect(() => () => {
    runIdRef.current += 1;
    if (documentRef.current) documentRef.current.destroy();
    for (const promise of audioCacheRef.current.values()) {
      promise.then((url) => URL.revokeObjectURL(url)).catch(() => {});
    }
  }, []);

  const highlightRects = useMemo(() => {
    const activeSentence = sentences[currentIndex];
    if (!activeSentence || !renderedPage || renderedPage.pageNumber !== activeSentence.page) return [];
    if (!pdfjsLib) return [];
    return findSentenceRects(pdfjsLib, renderedPage.textContent, activeSentence.text, renderedPage.viewport);
  }, [sentences, currentIndex, renderedPage, pdfjsLib]);

  const getSentenceAudio = useCallback((targetDocumentId, targetVoice, index) => {
    const key = targetDocumentId + ':' + targetVoice + ':' + index;
    if (audioCacheRef.current.has(key)) return audioCacheRef.current.get(key);

    const promise = fetch(API_BASE + '/api/v1/documents/' + targetDocumentId + '/audio/' + index + '?voice=' + encodeURIComponent(targetVoice))
      .then(async (response) => {
        if (!response.ok) {
          const body = await response.json().catch(() => ({}));
          throw new Error(body.detail || 'Could not prepare sentence ' + (index + 1) + '.');
        }
        return URL.createObjectURL(await response.blob());
      })
      .catch((error) => {
        audioCacheRef.current.delete(key);
        throw error;
      });

    audioCacheRef.current.set(key, promise);
    return promise;
  }, []);

  const playSentence = useCallback(async (index, context) => {
    const targetDocumentId = context?.documentId || documentIdRef.current;
    const targetVoice = context?.voice || voiceRef.current;
    const targetSentences = context?.sentences || sentencesRef.current;
    const runId = context?.runId ?? runIdRef.current;
    if (!targetDocumentId || index < 0 || index >= targetSentences.length) return;

    const playRequestId = playRequestRef.current + 1;
    playRequestRef.current = playRequestId;
    audioRef.current?.pause();
    if (audioRef.current) {
      audioRef.current.removeAttribute('src');
      audioRef.current.load();
    }
    currentIndexRef.current = index;
    setCurrentIndex(index);
    setStatus('Preparing sentence ' + (index + 1) + ' of ' + targetSentences.length + '...');
    for (let next = index; next < Math.min(targetSentences.length, index + MAX_PREFETCH); next += 1) {
      getSentenceAudio(targetDocumentId, targetVoice, next).catch(() => {});
    }

    try {
      const audioUrl = await getSentenceAudio(targetDocumentId, targetVoice, index);
      if (runId !== runIdRef.current || playRequestId !== playRequestRef.current || targetDocumentId !== documentIdRef.current) return;
      const audio = audioRef.current;
      audio.src = audioUrl;
      audio.playbackRate = speed;
      await audio.play();
      if (runId !== runIdRef.current || playRequestId !== playRequestRef.current) return;
      setPlaying(true);
      setStatus('Playing sentence ' + (index + 1) + ' of ' + targetSentences.length + '.');
    } catch (error) {
      if (runId !== runIdRef.current || playRequestId !== playRequestRef.current) return;
      setPlaying(false);
      setStatus((error.message || 'Could not start audio.') + ' Press Play to retry.', true);
    }
  }, [getSentenceAudio, speed]);

  async function processFile(file, selectedVoice, resumeCurrent = false) {
    const resumeIndex = resumeCurrent ? currentIndexRef.current : 0;

    const runId = runIdRef.current + 1;
    runIdRef.current = runId;
    audioRef.current?.pause();
    if (audioRef.current) {
      audioRef.current.removeAttribute('src');
      audioRef.current.load();
    }
    for (const promise of audioCacheRef.current.values()) {
      promise.then((url) => URL.revokeObjectURL(url)).catch(() => {});
    }
    audioCacheRef.current.clear();
    documentRef.current?.destroy();
    documentRef.current = null;
    documentIdRef.current = null;
    sentencesRef.current = [];
    currentIndexRef.current = 0;

    setPdfDocument(null);
    setRenderedPage(null);
    setPageNumber(1);
    setSentences([]);
    setCurrentIndex(0);
    setPlaying(false);
    setFileName(file.name);
    setBusy(true);
    setStatus('Opening the PDF and checking saved reading data...');

    try {
      const loadedPdfJs = await loadPdfJs();
      if (runId !== runIdRef.current) return;
      setPdfjsLib(loadedPdfJs);
      const loadingTask = loadedPdfJs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
      const nextPdfDocument = await loadingTask.promise;
      if (runId !== runIdRef.current) {
        nextPdfDocument.destroy();
        return;
      }
      documentRef.current = nextPdfDocument;
      setPdfDocument(nextPdfDocument);

      const formData = new FormData();
      formData.append('file', file);
      formData.append('voice', selectedVoice);
      const response = await fetch(API_BASE + '/api/v1/read', { method: 'POST', body: formData });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.detail || 'Could not process this PDF.');
      if (runId !== runIdRef.current) return;

      documentIdRef.current = result.document_id;
      sentencesRef.current = result.sentences;
      const startIndex = Math.min(resumeIndex, Math.max(result.sentences.length - 1, 0));
      setSentences(result.sentences);
      setCurrentIndex(startIndex);
      setStatus(result.cached
        ? 'Loaded saved text. Reusing any audio already generated with this voice.'
        : 'Extracted ' + result.sentences.length + ' sentences. Preparing audio as you listen.');
      if (result.sentences.length) {
        await playSentence(startIndex, { documentId: result.document_id, voice: selectedVoice, sentences: result.sentences, runId });
      }
    } catch (error) {
      if (runId === runIdRef.current) {
        setPlaying(false);
        setStatus(error.message || 'Could not open this PDF.', true);
      }
    } finally {
      if (runId === runIdRef.current) setBusy(false);
    }
  }

  function handleUpload(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    fileRef.current = file;
    void processFile(file, voiceRef.current);
  }

  function handleVoiceChange(event) {
    const nextVoice = event.target.value;
    userPickedVoiceRef.current = true;
    voiceRef.current = nextVoice;
    setVoice(nextVoice);
    if (fileRef.current && (documentIdRef.current || busy)) {
      void processFile(fileRef.current, nextVoice, true);
    }
  }

  function handlePlayPause() {
    const audio = audioRef.current;
    if (!audio || !sentences.length) return;
    if (!audio.paused && !audio.ended) {
      audio.pause();
      setPlaying(false);
      return;
    }
    if (audio.src && !audio.ended) {
      audio.play().then(() => setPlaying(true)).catch(() => setStatus('Could not start playback. Press Play to retry.', true));
      return;
    }
    playSentence(currentIndex);
  }

  function handleAudioEnded() {
    setPlaying(false);
    const next = currentIndexRef.current + 1;
    if (next < sentencesRef.current.length) {
      playSentence(next);
    } else {
      setStatus('You have reached the end of the audiobook.');
    }
  }

  const activeSentence = sentences[currentIndex];

  return (
    <div className='app-layout'>
      <aside className='sidebar' aria-label='Reader sidebar'>
        <a className='brand' href='#top' aria-label='PDF Audiobook Reader home'>
          <span className='brand-mark' aria-hidden='true'>P</span>
          <span>PDF Reader</span>
        </a>

        <button type='button' className='open-pdf-cta' onClick={() => fileInputRef.current?.click()}>
          <span aria-hidden='true'>＋</span> {fileName ? 'Change PDF' : 'Open PDF'}
        </button>
        <input ref={fileInputRef} className='file-input' type='file' accept='application/pdf,.pdf' onChange={handleUpload} aria-label='Choose a PDF file' />

        <nav className='side-nav' aria-label='Reader navigation'>
          <a className='side-nav-link active' href='#reader'><span aria-hidden='true'>▤</span> Reader</a>
          <a className='side-nav-link' href='#playback'><span aria-hidden='true'>▶</span> Playback</a>
        </nav>

        <section className='side-section' aria-labelledby='settings-heading'>
          <h2 id='settings-heading'>Audio settings</h2>
          <label className='side-field'>
            <span>Voice</span>
            <select value={voice} onChange={handleVoiceChange} aria-label='Reading voice'>
              {voices.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select>
          </label>
          <label className='side-field'>
            <span>Playback speed</span>
            <select value={speed} onChange={(event) => setSpeed(Number(event.target.value))}>
              <option value='0.85'>0.85×</option>
              <option value='1'>1× Normal</option>
              <option value='1.15'>1.15×</option>
              <option value='1.3'>1.3×</option>
            </select>
          </label>
        </section>

        <section className='sidebar-progress' aria-label='Reading progress'>
          <div className='progress-heading'>
            <span>Now reading</span>
            <span>{sentences.length ? Math.round(((currentIndex + 1) / sentences.length) * 100) : 0}%</span>
          </div>
          <div className='progress-file' title={fileName}>{fileName || 'No PDF open'}</div>
          <div className='progress-track' role='progressbar' aria-valuemin='0' aria-valuemax={sentences.length || 1} aria-valuenow={sentences.length ? currentIndex + 1 : 0}>
            <span style={{ width: (sentences.length ? ((currentIndex + 1) / sentences.length) * 100 : 0) + '%' }} />
          </div>
          <div className='progress-detail'>
            <span>{sentences.length ? 'Sentence ' + (currentIndex + 1) + ' of ' + sentences.length : 'Ready when you are'}</span>
            <span>{pdfDocument ? 'Page ' + pageNumber + ' of ' + pdfDocument.numPages : ''}</span>
          </div>
        </section>

        <p className='sidebar-note'>Text-based PDFs supported</p>
      </aside>

      <main id='top' className='main-content'>
      <header className='topbar'>
        <div>
          <div className='eyebrow'>YOUR PERSONAL READING SPACE</div>
          <h1>PDF Audiobook Reader</h1>
        </div>
      </header>

      <div className={'status' + (statusError ? ' error' : '')} role='status' aria-live='polite'>{status}</div>

      <section id='reader' className='reader-panel'>
        <div className='panel-heading'>
          <div><h2>PDF Preview</h2><p>{activeSentence ? 'Current sentence is highlighted on the page' : 'Original document'}</p></div>
          <div className='page-controls'>
            <button type='button' className='small-button' disabled={!pdfDocument || pageNumber <= 1} onClick={() => setPageNumber((page) => Math.max(1, page - 1))}>←</button>
            <span>{pdfDocument ? 'Page ' + pageNumber + ' / ' + pdfDocument.numPages : 'Page —'}</span>
            <button type='button' className='small-button' disabled={!pdfDocument || pageNumber >= (pdfDocument?.numPages || 1)} onClick={() => setPageNumber((page) => Math.min(pdfDocument.numPages, page + 1))}>→</button>
          </div>
        </div>
        <div className='page-stage' ref={pageStageRef}>
          {!pdfDocument && <div className='placeholder'>{busy ? 'Opening your PDF…' : 'Your PDF preview will appear here.'}</div>}
          {pdfDocument && (
            <div className='pdf-page'>
              <canvas ref={canvasRef} aria-label={'PDF page ' + pageNumber} />
              {renderedPage?.pageNumber === pageNumber && (
                <div
                  className='highlight-layer'
                  style={{
                    width: renderedPage.viewport.width,
                    height: renderedPage.viewport.height,
                    transform: 'scale(' + (1 / renderedPage.renderPixelRatio) + ')',
                  }}
                  aria-hidden='true'
                >
                  {activeSentence?.page === pageNumber && highlightRects.map((rect, index) => (
                    <span key={index} className='highlight-rect' style={rect} />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      <section id='playback' className='player-panel'>
        <div className='player-controls'>
          <button type='button' className='control-button' disabled={!sentences.length} title='Previous sentence' onClick={() => playSentence(Math.max(0, currentIndex - 1))}>⏮</button>
          <button type='button' className='play-button' disabled={!sentences.length} onClick={handlePlayPause}>{playing ? 'Ⅱ Pause' : '▶ Play'}</button>
          <button type='button' className='control-button' disabled={!sentences.length} title='Next sentence' onClick={() => playSentence(Math.min(sentences.length - 1, currentIndex + 1))}>⏭</button>
        </div>
        <span className='player-current'>{activeSentence ? 'Sentence ' + (currentIndex + 1) + ' of ' + sentences.length : 'Ready to read'}</span>
        <audio ref={audioRef} preload='none' onEnded={handleAudioEnded} onPause={() => setPlaying(false)} />
      </section>
      </main>
    </div>
  );
}
