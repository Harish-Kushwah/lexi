import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select';
import { Progress } from '@/components/ui/progress';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { BookOpen, ChevronLeft, ChevronRight, Headphones, Menu, Moon, Pause, Play, Settings, Sun, Upload, X } from 'lucide-react';

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '');
const MAX_PREFETCH = 4;
const DEFAULT_VOICE = 'en-US-AriaNeural';
const PDFViewer = lazy(() => import('@embedpdf/viewer-react').then((module) => ({ default: module.PDFViewer })));
const FALLBACK_VOICES = [
  { id: 'hi-IN-SwaraNeural', label: 'Swara · Hindi (India) · Female' },
  { id: 'hi-IN-MadhurNeural', label: 'Madhur · Hindi (India) · Male' },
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
export default function App() {
  const fileInputRef = useRef(null);
  const settingsRef = useRef(null);
  const audioRef = useRef(null);
  const viewerRef = useRef(null);
  const documentIdRef = useRef(null);
  const fileRef = useRef(null);
  const voiceRef = useRef(DEFAULT_VOICE);
  const userPickedVoiceRef = useRef(false);
  const sentencesRef = useRef([]);
  const currentIndexRef = useRef(0);
  const seekPositionRef = useRef(0);
  const runIdRef = useRef(0);
  const playRequestRef = useRef(0);
  const audioCacheRef = useRef(new Map());

  const [selectedFile, setSelectedFile] = useState(null);
  const [viewerKey, setViewerKey] = useState(0);
  const [viewerReady, setViewerReady] = useState(false);
  const [viewerDocumentId, setViewerDocumentId] = useState(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageCount, setPageCount] = useState(0);
  const [fileName, setFileName] = useState('');
  const [voices, setVoices] = useState(FALLBACK_VOICES);
  const [voice, setVoice] = useState(DEFAULT_VOICE);
  const [sentences, setSentences] = useState([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [seekPosition, setSeekPosition] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [status, setStatusText] = useState('Choose a PDF to get started.');
  const [statusError, setStatusError] = useState(false);
  const [retryIndex, setRetryIndex] = useState(null);
  const [busy, setBusy] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [playerRevealed, setPlayerRevealed] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [theme, setTheme] = useState(() => {
    try {
      return localStorage.getItem('pdf-reader-theme') === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  });

  function setStatus(message, isError, failedSentenceIndex = null) {
    setStatusText(message);
    setStatusError(Boolean(isError));
    setRetryIndex(isError ? failedSentenceIndex : null);
  }

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    document.documentElement.style.colorScheme = theme;
    try {
      localStorage.setItem('pdf-reader-theme', theme);
    } catch {
      // The theme still works for this session when storage is unavailable.
    }
  }, [theme]);

  useEffect(() => {
    if (!settingsOpen) return undefined;
    const handlePointerDown = (event) => {
      if (event.target?.closest?.('[data-slot="select-content"]')) return;
      if (!settingsRef.current?.contains(event.target)) setSettingsOpen(false);
    };
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') setSettingsOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [settingsOpen]);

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
    const activeSentence = sentences[currentIndex];
    const viewer = viewerRef.current;
    if (!activeSentence || !viewer || !viewerDocumentId) return undefined;
    let cancelled = false;
    const search = viewer.tryGet('search');
    const stage = viewer.tryGet('stage');
    if (!search || !stage) return undefined;
    const targetPageIndex = activeSentence.page - 1;
    if (stage.getCurrentPageIndex() !== targetPageIndex) {
      stage.goToPage(targetPageIndex, { behavior: 'instant' });
      setPageNumber(activeSentence.page);
    }
    const timer = window.setTimeout(async () => {
      try {
        await search.search({ text: activeSentence.text, ignoreWhitespace: true }, { from: targetPageIndex });
      } catch (error) {
        if (!cancelled) setStatus('Could not highlight this sentence in the PDF.');
      }
    }, 80);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [sentences, currentIndex, viewerDocumentId, viewerReady]);

  useEffect(() => {
    const viewer = viewerRef.current;
    const stage = viewer?.tryGet('stage');
    if (!stage || !viewerDocumentId) return undefined;
    setPageCount(stage.getPageCount());
    setPageNumber(stage.getCurrentPageIndex() + 1);
  }, [viewerDocumentId, viewerReady]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = speed;
  }, [speed]);

  useEffect(() => {
    seekPositionRef.current = currentIndex;
    setSeekPosition(currentIndex);
  }, [currentIndex]);

  useEffect(() => () => {
    runIdRef.current += 1;
    for (const promise of audioCacheRef.current.values()) {
      promise.then((url) => URL.revokeObjectURL(url)).catch(() => {});
    }
  }, []);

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
      if (!audio) throw new Error('Audio player is not ready. Please try again.');
      audio.src = audioUrl;
      audio.playbackRate = speed;
      await audio.play();
      if (runId !== runIdRef.current || playRequestId !== playRequestRef.current) return;
      setPlaying(true);
      setStatus('Playing sentence ' + (index + 1) + ' of ' + targetSentences.length + '.');
    } catch (error) {
      if (runId !== runIdRef.current || playRequestId !== playRequestRef.current) return;
      setPlaying(false);
      setStatus(error.message || 'Could not start audio.', true, index);
    }
  }, [getSentenceAudio, speed]);

  async function processFile(file, selectedVoice, resumeCurrent = false, refreshViewer = false) {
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
    documentIdRef.current = null;
    sentencesRef.current = [];
    currentIndexRef.current = 0;

    if (refreshViewer) {
      setSelectedFile(file);
      setViewerKey((key) => key + 1);
      setViewerDocumentId(null);
      setPageCount(0);
      setPageNumber(1);
    }
    setSentences([]);
    setCurrentIndex(0);
    setPlaying(false);
    setFileName(file.name);
    setBusy(true);
    setStatus('Opening the PDF and checking saved reading data...');

    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('voice', selectedVoice);
      const response = await fetch(API_BASE + '/api/v1/read', { method: 'POST', body: formData });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.detail || 'Could not process this PDF.');
      if (runId !== runIdRef.current) return;

      documentIdRef.current = result.document_id;
      sentencesRef.current = result.sentences;
      let playbackVoice = selectedVoice;
      if (!userPickedVoiceRef.current && result.suggested_voice) {
        playbackVoice = result.suggested_voice;
        voiceRef.current = playbackVoice;
        setVoice(playbackVoice);
      }
      const startIndex = Math.min(resumeIndex, Math.max(result.sentences.length - 1, 0));
      setSentences(result.sentences);
      setCurrentIndex(startIndex);
      setStatus(result.cached
        ? 'Loaded saved text. Reusing any audio already generated with this voice.'
        : 'Extracted ' + result.sentences.length + ' sentences. Preparing audio as you listen.');
      if (result.sentences.length) {
        await playSentence(startIndex, { documentId: result.document_id, voice: playbackVoice, sentences: result.sentences, runId });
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
    void processFile(file, voiceRef.current, false, true);
  }

  function handleVoiceChange(nextVoice) {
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
      audio.play().then(() => setPlaying(true)).catch(() => setStatus('Could not resume playback.', true, currentIndex));
      return;
    }
    playSentence(currentIndex);
  }

  function handlePdfPageClick(event) {
    const interactivePath = event.nativeEvent.composedPath().some((node) =>
      node instanceof Element && node.matches('button, [role="button"], [role="menuitem"], input, select, textarea, a, [command]')
    );
    if (interactivePath) return;
    const audio = audioRef.current;
    if (!audio || !sentences.length) return;
    if (!audio.paused && !audio.ended) {
      audio.pause();
      setPlaying(false);
      return;
    }
    if (audio.src && !audio.ended) {
      audio.play()
        .then(() => setPlaying(true))
        .catch(() => setStatus('Could not resume playback.', true, currentIndex));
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

  function handlePageSelect(value) {
    const requestedPage = Number(value);
    const targetIndex = sentencesRef.current.findIndex((sentence) => sentence.page >= requestedPage);
    if (targetIndex < 0) {
      setStatus('There is no readable text on this page or after it.', true);
      return;
    }
    playSentence(targetIndex);
  }

  const activeSentence = sentences[currentIndex];

  return (
    <TooltipProvider>
    <div className='app-shell'>
      <header className='app-header'>
        <Button type='button' variant='ghost' size='icon' className='header-menu' onClick={() => setSidebarOpen((open) => !open)} aria-label={sidebarOpen ? 'Close navigation' : 'Open navigation'} aria-expanded={sidebarOpen}>
          {sidebarOpen ? <X /> : <Menu />}
        </Button>
        <a className='header-brand' href='#top' aria-label='PDF Audiobook Reader home'>
          <span className='brand-mark' aria-hidden='true'><BookOpen size={18} /></span>
          <span>PDF Reader</span>
        </a>
        <div className='header-spacer' />
        <Button type='button' variant='ghost' size='icon' className='theme-toggle' onClick={() => setTheme((current) => current === 'dark' ? 'light' : 'dark')} aria-label={'Switch to ' + (theme === 'dark' ? 'light' : 'dark') + ' theme'} title={'Switch to ' + (theme === 'dark' ? 'light' : 'dark') + ' theme'}>
          {theme === 'dark' ? <Sun /> : <Moon />}
        </Button>
        <Button type='button' className='open-pdf-cta header-open-cta' onClick={() => fileInputRef.current?.click()}>
          <Upload size={16} /> New PDF
        </Button>
        <input ref={fileInputRef} className='file-input' type='file' accept='application/pdf,.pdf' onChange={handleUpload} aria-label='Choose a PDF file' />
      </header>
      {sidebarOpen && <button type='button' className='sidebar-backdrop' aria-label='Close navigation' onClick={() => setSidebarOpen(false)} />}

    <div className={'app-layout' + (sidebarOpen ? ' sidebar-open' : '')}>
      {sidebarOpen && <aside className='sidebar' aria-label='Reader sidebar'>
        <nav className='side-nav' aria-label='Reader navigation'>
          <a className='side-nav-link active' href='#reader' onClick={() => setSidebarOpen(false)}><BookOpen size={16} /> Reader</a>
          <a className='side-nav-link' href='#playback' onClick={() => setSidebarOpen(false)}><Headphones size={16} /> Playback</a>
        </nav>

        <section className='sidebar-progress' aria-label='Reading progress'>
          <div className='progress-heading'>
            <span>Now reading</span>
            <span>{sentences.length ? Math.round(((currentIndex + 1) / sentences.length) * 100) : 0}%</span>
          </div>
          <div className='progress-file' title={fileName}>{fileName || 'No PDF open'}</div>
          <Progress value={sentences.length ? ((currentIndex + 1) / sentences.length) * 100 : 0} aria-label='Reading progress' />
          <div className='progress-detail'>
            <span>{sentences.length ? 'Sentence ' + (currentIndex + 1) + ' of ' + sentences.length : 'Ready when you are'}</span>
            <span>{pageCount ? 'Page ' + pageNumber + ' of ' + pageCount : ''}</span>
          </div>
        </section>

        <p className='sidebar-note'>Text-based PDFs supported</p>
      </aside>}

      <main id='top' className='main-content'>
      {statusError && <div className='status error' role='alert'>
        <span>{status}</span>
        {retryIndex !== null
          ? <Button type='button' variant='outline' size='sm' className='status-action' onClick={() => playSentence(retryIndex)}>Retry playback</Button>
          : <Button type='button' variant='outline' size='sm' className='status-action' onClick={() => fileInputRef.current?.click()}>Choose a PDF</Button>}
      </div>}
      <div
        className={'reading-player' + (playing ? ' is-playing' : '') + (playerRevealed || settingsOpen ? ' controls-visible' : '')}
        onPointerMove={(event) => {
          const bounds = event.currentTarget.getBoundingClientRect();
          setPlayerRevealed(bounds.bottom - event.clientY <= 110);
        }}
        onPointerLeave={() => setPlayerRevealed(false)}
      >
      <section id='reader' className='reader-panel'>
        <div className='pdf-viewer-shell' onClick={handlePdfPageClick}>
          {selectedFile ? (
            <Suspense fallback={<div className='placeholder'>Loading the PDF viewer…</div>}>
              <PDFViewer
                key={viewerKey + ':' + selectedFile.name + ':' + selectedFile.size + ':' + selectedFile.lastModified}
                src={selectedFile}
                onReady={(viewer) => { viewerRef.current = viewer; setViewerReady(true); }}
                onDocumentChange={(id) => { setViewerDocumentId(id || null); }}
                style={{ height: '100%', width: '100%' }}
                theme={{ preference: theme, accent: '#2563eb', light: { surface: '#ffffff', canvas: '#f3f5f7' }, dark: { surface: '#151922', canvas: '#10141b' } }}
                features={{ annotations: false, shapes: false, stamps: false, comments: false, forms: false, signatures: false, redaction: false, measurement: false, pages: false, attachments: false, snapshots: false }}
                plugins={{ stage: { flow: 'paged', zoom: { mode: 'fit-page' } }, search: { highlight: { color: 'rgb(255 218 78 / 48%)', activeColor: 'rgb(255 191 0 / 62%)', blendMode: 'normal' } } }}
              />
            </Suspense>
          ) : (
            <div className='placeholder'>{busy ? 'Opening your PDF…' : 'Choose a PDF to start reading.'}</div>
          )}
        </div>
      </section>

      {viewerDocumentId && sentences.length > 0 && <section id='playback' className='player-panel'>
        <input
          className='player-timeline'
          type='range'
          min='0'
          max={Math.max(sentences.length - 1, 0)}
          value={sentences.length ? seekPosition : 0}
          disabled={!sentences.length}
          aria-label='Reading position'
          aria-valuetext={sentences.length ? 'Sentence ' + (seekPosition + 1) + ' of ' + sentences.length : 'No PDF loaded'}
          style={{ '--seek-progress': sentences.length > 1 ? (seekPosition / (sentences.length - 1)) * 100 + '%' : '0%' }}
          onChange={(event) => {
            const position = Number(event.target.value);
            seekPositionRef.current = position;
            setSeekPosition(position);
          }}
          onPointerUp={() => { if (sentences.length) playSentence(seekPositionRef.current); }}
          onKeyUp={() => { if (sentences.length) playSentence(seekPositionRef.current); }}
        />
        <div className='player-controls'>
          <Tooltip><TooltipTrigger asChild><Button className='sentence-step-button' size='sm' variant='ghost' disabled={currentIndex <= 0} onClick={() => playSentence(currentIndex - 1)} aria-label='Play previous sentence' title='Play previous sentence'><ChevronLeft /><span>Prev</span></Button></TooltipTrigger><TooltipContent>Play previous sentence</TooltipContent></Tooltip>
          <Button className='play-button' size='icon' disabled={!sentences.length} onClick={handlePlayPause} aria-label={playing ? 'Pause' : 'Play'} title={playing ? 'Pause' : 'Play'}>{playing ? <Pause /> : <Play />}</Button>
          <Tooltip><TooltipTrigger asChild><Button className='sentence-step-button' size='sm' variant='ghost' disabled={currentIndex >= sentences.length - 1} onClick={() => playSentence(currentIndex + 1)} aria-label='Play next sentence' title='Play next sentence'><span>Next</span><ChevronRight /></Button></TooltipTrigger><TooltipContent>Play next sentence</TooltipContent></Tooltip>
          {viewerDocumentId && sentences.length > 0 && <Select value={String(pageNumber)} onValueChange={handlePageSelect}>
            <SelectTrigger className='page-jump-select' aria-label='Start reading from page'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Array.from({ length: pageCount }, (_, index) => <SelectItem key={index + 1} value={String(index + 1)}>Page {index + 1}</SelectItem>)}
            </SelectContent>
          </Select>}
        </div>
        <span className='player-current'>{activeSentence ? 'Sentence ' + (currentIndex + 1) + ' of ' + sentences.length : 'Ready to read'}</span>
        <div className='player-settings-wrap' ref={settingsRef}>
          <Button size='icon-sm' variant='ghost' className='player-settings-trigger' aria-label='Audio settings' title='Audio settings' aria-expanded={settingsOpen} onClick={() => setSettingsOpen((open) => !open)}><Settings /></Button>
          {settingsOpen && <div className='player-settings-popover' role='group' aria-label='Audio settings'>
                <label className='player-setting'>
                  <span>Voice</span>
                  <Select value={voice} onValueChange={handleVoiceChange}>
                    <SelectTrigger aria-label='Reading voice' className='player-select'><SelectValue /></SelectTrigger>
                    <SelectContent>{voices.map((option) => <SelectItem key={option.id} value={option.id}>{option.label}</SelectItem>)}</SelectContent>
                  </Select>
                </label>
                <label className='player-setting speed-setting'>
                  <span>Speed</span>
                  <Select value={String(speed)} onValueChange={(value) => setSpeed(Number(value))}>
                    <SelectTrigger aria-label='Playback speed' className='player-select speed-select'><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value='0.85'>0.85×</SelectItem><SelectItem value='1'>1× Normal</SelectItem>
                      <SelectItem value='1.15'>1.15×</SelectItem><SelectItem value='1.3'>1.3×</SelectItem>
                    </SelectContent>
                  </Select>
                </label>
          </div>}
        </div>
      </section>}
      <audio ref={audioRef} preload='none' onEnded={handleAudioEnded} onPause={() => setPlaying(false)} />
      </div>
      </main>
    </div>
    </div>
    </TooltipProvider>
  );
}
