import * as pdfjsLib from "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc =
  "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.worker.min.mjs";

const $ = (id) => document.getElementById(id);
const fileInput = $("pdfFile");
const audio = $("audio");

let pdfDocument = null;
let pdfPageNumber = 1;
let sentences = [];
let currentIndex = 0;
let isPlaying = false;
let jobId = null;
let pdfObjectUrl = null;
let renderedPages = new Map();
let activeTextLayerViewport = null;
const audioCache = new Map();
const MAX_PREFETCH_AHEAD = 4;

function setStatus(message, isError = false) {
  $("status").textContent = message;
  $("status").classList.toggle("error", isError);
}

async function renderPdfPage(pageNumber) {
  if (!pdfDocument) return;
  pdfPageNumber = Math.max(1, Math.min(pageNumber, pdfDocument.numPages));
  const page = await pdfDocument.getPage(pdfPageNumber);
  const viewport = page.getViewport({ scale: 1.25 });
  const canvas = $("pdfCanvas");
  const context = canvas.getContext("2d");
  const pageContainer = $("pdfPage");
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  pageContainer.hidden = false;
  $("pdfPlaceholder").hidden = true;
  await page.render({ canvasContext: context, viewport }).promise;
  const textLayer = $("pdfTextLayer");
  textLayer.replaceChildren();
  textLayer.style.width = `${viewport.width}px`;
  textLayer.style.height = `${viewport.height}px`;
  const textContent = await page.getTextContent();
  const layer = new pdfjsLib.TextLayer({ textContentSource: textContent, container: textLayer, viewport });
  await layer.render();
  const displayScale = canvas.clientWidth / viewport.width;
  textLayer.style.transform = `scale(${displayScale})`;
  activeTextLayerViewport = viewport;
  pageContainer.style.height = `${canvas.clientHeight}px`;
  renderedPages.set(pdfPageNumber, { textContent, viewport });
  updatePdfHighlight();
  $("pageLabel").textContent = `Page ${pdfPageNumber} / ${pdfDocument.numPages}`;
  $("prevPage").disabled = pdfPageNumber <= 1;
  $("nextPage").disabled = pdfPageNumber >= pdfDocument.numPages;
}

window.addEventListener("resize", () => {
  if (!activeTextLayerViewport || $("pdfPage").hidden) return;
  const scale = $("pdfCanvas").clientWidth / activeTextLayerViewport.width;
  $("pdfTextLayer").style.transform = `scale(${scale})`;
  updatePdfHighlight();
});

function words(value) {
  return (value.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
}

function updatePdfHighlight() {
  const overlay = $("pdfHighlight");
  overlay.replaceChildren();
  overlay.hidden = true;
  const item = sentences[currentIndex];
  const pageData = item && renderedPages.get(pdfPageNumber);
  if (!item || item.page !== pdfPageNumber || !pageData) return;

  const targets = words(item.text);
  if (!targets.length) return;
  const tokens = [];
  pageData.textContent.items.forEach((textItem, itemIndex) => {
    words(textItem.str).forEach(token => tokens.push({ token, itemIndex }));
  });
  let matchStart = -1;
  for (let start = 0; start <= tokens.length - targets.length; start++) {
    if (targets.every((token, offset) => tokens[start + offset].token === token)) {
      matchStart = start;
      break;
    }
  }
  if (matchStart < 0) return;

  const itemIndexes = new Set(tokens.slice(matchStart, matchStart + targets.length).map(token => token.itemIndex));
  for (const itemIndex of itemIndexes) {
    const textItem = pageData.textContent.items[itemIndex];
    const tx = pdfjsLib.Util.transform(pageData.viewport.transform, textItem.transform);
    const height = Math.max(textItem.height * pageData.viewport.scale, 8);
    const width = Math.max(textItem.width * pageData.viewport.scale, 3);
    const box = document.createElement("div");
    box.className = "pdf-highlight-line";
    box.style.left = `${tx[4]}px`;
    box.style.top = `${tx[5] - height}px`;
    box.style.width = `${width}px`;
    box.style.height = `${height}px`;
    overlay.appendChild(box);
  }
  const scale = $("pdfCanvas").clientWidth / pageData.viewport.width;
  overlay.style.width = `${pageData.viewport.width}px`;
  overlay.style.height = `${pageData.viewport.height}px`;
  overlay.style.transform = `scale(${scale})`;
  overlay.hidden = false;
}

function renderSentenceList() {
  const container = $("sentences");
  container.innerHTML = "";
  sentences.forEach((item, index) => {
    const row = document.createElement("div");
    row.className = "sentence";
    row.id = `sentence-${index}`;
    row.textContent = item.text;
    row.title = `PDF page ${item.page} — click to read`;
    row.addEventListener("click", () => playSentence(index));
    container.appendChild(row);
  });
  $("sentenceCount").textContent = `${sentences.length} sentences`;
}

function setCurrentSentence(index) {
  currentIndex = index;
  document.querySelectorAll(".sentence.active").forEach(el => el.classList.remove("active"));
  const active = $(`sentence-${index}`);
  if (active) {
    active.classList.add("active");
    active.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  const item = sentences[index];
  if (!item) return;
  $("nowReading").textContent = item.text;
  if (pdfDocument && item.page !== pdfPageNumber) {
    renderPdfPage(item.page).catch(err => setStatus(err.message, true));
  } else {
    updatePdfHighlight();
  }
}

/*
 * Ask the backend to generate audio only when we need it.
 * The Promise is cached so the same sentence is not requested twice.
 */
function getSentenceAudio(index) {
  if (audioCache.has(index)) return audioCache.get(index);

  const promise = fetch(`/api/jobs/${jobId}/audio/${index}`, { method: "POST" })
    .then(async response => {
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.detail || `Could not generate sentence ${index + 1}.`);
      }
      const blob = await response.blob();
      return URL.createObjectURL(blob);
    })
    .catch(error => {
      audioCache.delete(index);
      throw error;
    });

  audioCache.set(index, promise);
  return promise;
}

/*
 * Generate a few upcoming sentences in the background.
 * Playback does not wait for the whole PDF to be converted.
 */
function prefetchNextSentences(startIndex) {
  const end = Math.min(sentences.length, startIndex + MAX_PREFETCH_AHEAD);
  for (let index = startIndex; index < end; index++) {
    getSentenceAudio(index).catch(error => {
      setStatus(error.message, true);
    });
  }
}

async function playSentence(index) {
  if (!sentences.length || index < 0 || index >= sentences.length) return;

  setCurrentSentence(index);
  setStatus(`Preparing audio for sentence ${index + 1} of ${sentences.length}...`);

  // Start generating upcoming audio while this sentence is being prepared/played.
  prefetchNextSentences(index);

  try {
    const audioUrl = await getSentenceAudio(index);
    // Ignore an older request if the user selected another sentence meanwhile.
    if (index !== currentIndex) return;

    audio.src = audioUrl;
    audio.playbackRate = Number($("speed").value);
    await audio.play();
    isPlaying = true;
    updatePlayButton();
    setStatus(`Playing sentence ${index + 1} of ${sentences.length}. More audio is preparing in the background.`);
  } catch (error) {
    isPlaying = false;
    updatePlayButton();
    setStatus(`${error.message} Press Play to retry.`, true);
  }
}

function updatePlayButton() {
  $("playPause").textContent = isPlaying ? "Ⅱ Pause" : "▶ Play";
}

fileInput.addEventListener("change", async () => {
  const file = fileInput.files[0];
  if (!file) return;

  // Reset previous reading session and release generated browser audio URLs.
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
  for (const value of audioCache.values()) {
    value.then(url => URL.revokeObjectURL(url)).catch(() => {});
  }
  audioCache.clear();
  sentences = [];
  renderedPages.clear();
  activeTextLayerViewport = null;
  jobId = null;
  currentIndex = 0;
  isPlaying = false;
  updatePlayButton();

  if (pdfObjectUrl) URL.revokeObjectURL(pdfObjectUrl);
  pdfObjectUrl = URL.createObjectURL(file);
  $("fileName").textContent = file.name;
  setStatus("Showing your PDF and extracting its text...");

  try {
    // Render the PDF locally right away, without waiting for audio.
    const loadingTask = pdfjsLib.getDocument(pdfObjectUrl);
    pdfDocument = await loadingTask.promise;
    await renderPdfPage(1);

    const formData = new FormData();
    formData.append("file", file);
    const response = await fetch("/api/read", { method: "POST", body: formData });
    const result = await response.json();
    if (!response.ok) throw new Error(result.detail || "Could not process this PDF.");

    jobId = result.job_id;
    sentences = result.sentences;
    renderSentenceList();

    $("playPause").disabled = false;
    $("previousSentence").disabled = false;
    $("nextSentence").disabled = false;
    $("nowReading").textContent = sentences[0]?.text || "No readable text found.";

    // Kick off first audio plus a small background buffer.
    setStatus(result.cached
      ? `Loaded ${sentences.length} sentences from the saved PDF. Reusing any audio already generated...`
      : `Text extracted: ${sentences.length} sentences. Preparing the first audio while the rest generates in the background...`);
    prefetchNextSentences(0);

    // Try autoplay. Browsers may block this until the user presses Play once.
    await playSentence(0);
  } catch (error) {
    setStatus(error.message, true);
  }
});

$("playPause").addEventListener("click", async () => {
  if (!sentences.length) return;

  if (audio.paused) {
    if (!audio.src || audio.ended) {
      await playSentence(currentIndex);
    } else {
      try {
        await audio.play();
        isPlaying = true;
        updatePlayButton();
      } catch (error) {
        setStatus("Could not start playback. Please try again.", true);
      }
    }
  } else {
    audio.pause();
    isPlaying = false;
    updatePlayButton();
  }
});

audio.addEventListener("ended", () => {
  isPlaying = false;
  updatePlayButton();

  if (currentIndex < sentences.length - 1) {
    playSentence(currentIndex + 1);
  } else {
    setStatus("You have reached the end of the audiobook.");
  }
});

audio.addEventListener("pause", () => {
  if (!audio.ended) {
    isPlaying = false;
    updatePlayButton();
  }
});

$("previousSentence").addEventListener("click", () => {
  playSentence(Math.max(0, currentIndex - 1));
});
$("nextSentence").addEventListener("click", () => {
  playSentence(Math.min(sentences.length - 1, currentIndex + 1));
});
$("prevPage").addEventListener("click", () => renderPdfPage(pdfPageNumber - 1));
$("nextPage").addEventListener("click", () => renderPdfPage(pdfPageNumber + 1));
$("speed").addEventListener("change", () => {
  audio.playbackRate = Number($("speed").value);
});
