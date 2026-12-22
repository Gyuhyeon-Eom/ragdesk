// All document bytes stay in this browser. Only fixed, same-origin vendor assets load.
const asset = (path) => new URL(`./vendor/${path}`, import.meta.url).href;
const cache = new WeakMap();
const views = new WeakMap();
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_PAGES = 100;
const MAX_CHARS = 250_000;
const MAX_PIXELS = 4_000_000;
let pdfLibrary;

class PdfError extends Error {}
const guidance = 'PDF를 작은 파일로 나누거나 일반 PDF로 다시 저장한 뒤 선택해 주세요.';
function failure(error) {
  if (error instanceof PdfError) return error;
  if (error?.name === 'PasswordException') return new PdfError('암호로 잠긴 PDF입니다. 직접 암호를 해제한 사본을 선택해 주세요.');
  return new PdfError(`PDF를 안전하게 처리하지 못했습니다. 손상·지원하지 않는 형식 또는 브라우저 리소스 제한일 수 있습니다. ${guidance}`);
}
function validateFile(file) {
  if (!(file instanceof Blob) || !file.size) throw new PdfError('비어 있거나 읽을 수 없는 PDF입니다.');
  if (file.size > MAX_BYTES) throw new PdfError(`PDF는 파일당 20 MiB까지 지원합니다. ${guidance}`);
}
async function library() {
  pdfLibrary ??= import('./vendor/pdfjs/pdf.min.mjs').catch(() => {
    pdfLibrary = null;
    throw new PdfError('PDF 처리 구성요소를 불러오지 못했습니다. 인터넷 연결을 확인하고 최신 Safari 또는 Chrome에서 다시 열어 주세요.');
  });
  return pdfLibrary;
}

// Raw worker ownership is intentional: even a parser or OCR startup that never
// answers can be terminated, rather than falling back to main-thread parsing.
class Operation {
  constructor(duration = 180_000) {
    this.workers = new Set();
    this.renders = new Set();
    this.canvases = new Set();
    this.controller = new AbortController();
    this.timer = setTimeout(() => this.stop(new PdfError(`PDF 처리 시간이 180초를 넘었습니다. ${guidance}`)), duration);
  }
  check() {
    if (this.controller.signal.aborted) throw this.controller.signal.reason;
  }
  stop(reason = new PdfError('PDF 열기가 취소되었습니다.')) {
    if (this.controller.signal.aborted) return;
    this.controller.abort(reason);
    clearTimeout(this.timer);
    for (const render of this.renders) render.cancel();
    // Destroy the transport before terminating its owned worker. Do not await a
    // potentially unresponsive parser's shutdown acknowledgement.
    this.task?.destroy().catch(() => {});
    this.pdfWorker?.destroy();
    for (const worker of this.workers) worker.terminate();
    for (const canvas of this.canvases) canvas.width = canvas.height = 0;
    this.workers.clear();
    this.canvases.clear();
  }
  async run(promise, milliseconds = 30_000, message = `PDF 처리 단계가 30초를 넘었습니다. ${guidance}`) {
    this.check();
    let timer, abort;
    const interrupted = new Promise((_, reject) => {
      abort = () => reject(this.controller.signal.reason);
      this.controller.signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => this.stop(new PdfError(message)), milliseconds);
    });
    try {
      const value = await Promise.race([promise, interrupted]);
      this.check();
      return value;
    } finally {
      clearTimeout(timer);
      this.controller.signal.removeEventListener('abort', abort);
    }
  }
  worker(url, options) {
    this.check();
    const worker = new Worker(url, options);
    this.workers.add(worker);
    return worker;
  }
}

async function open(file, operation) {
  validateFile(file);
  const pdf = await operation.run(library());
  const data = new Uint8Array(await operation.run(file.arrayBuffer()));
  if (!new TextDecoder('ascii').decode(data.subarray(0, 1024)).includes('%PDF-')) throw new PdfError('PDF 형식이 아닌 파일입니다. 원본 앱에서 PDF로 저장해 주세요.');
  const port = operation.worker(asset('pdfjs/pdf.worker.min.mjs'), { type: 'module' });
  // PDF.js can resolve a render after an operator-stream error or substituting
  // a failed image/font. Reject an incomplete original instead. Message shapes
  // and StreamKind.ERROR (5) are pinned with the vendored PDF.js version.
  port.addEventListener('message', ({ data: message }) => {
    if (message.stream === 5) {
      operation.stop(new PdfError(`PDF 페이지를 안전하게 처리하지 못했습니다. 이미지 크기 제한(1,600만 픽셀) 또는 지원하지 않는 내용일 수 있습니다. ${guidance}`));
      return;
    }
    if (message.action !== 'obj' && message.action !== 'commonobj') return;
    const values = message.data;
    const type = message.action === 'obj' ? 2 : 1;
    if (!Array.isArray(values)) return;
    if ((values[type] === 'Image' && !values[type + 1]) || (values[type] === 'Font' && values[type + 1]?.error)) {
      operation.stop(new PdfError(`원본 PDF의 이미지 또는 글꼴을 정확히 표시할 수 없습니다. ${guidance}`));
    }
  });
  operation.pdfWorker = pdf.PDFWorker.create({ port });
  operation.task = pdf.getDocument({
    data, worker: operation.pdfWorker,
    cMapUrl: asset('pdfjs/cmaps/'), cMapPacked: true,
    standardFontDataUrl: asset('pdfjs/standard_fonts/'),
    wasmUrl: asset('pdfjs/wasm/'), iccUrl: asset('pdfjs/iccs/'),
    useWorkerFetch: true, useSystemFonts: false,
    enableXfa: false, isEvalSupported: false, stopAtErrors: true,
    disableWorkerRendering: true, disableAutoFetch: true,
    disableStream: true, disableRange: true,
    maxImageSize: 16_000_000, canvasMaxAreaInBytes: MAX_PIXELS * 4,
    verbosity: 0,
  });
  const doc = await operation.run(operation.task.promise);
  if (doc.numPages > MAX_PAGES) throw new PdfError(`PDF는 파일당 100쪽까지 지원합니다. ${guidance}`);
  if (doc.isPureXfa) throw new PdfError(`XFA 양식 PDF는 지원하지 않습니다. ${guidance}`);
  return { pdf, doc };
}

function viewportFor(page, preferredScale) {
  const base = page.getViewport({ scale: 1 });
  if (![base.width, base.height].every((v) => Number.isFinite(v) && v > 0 && v <= 4000)) throw new PdfError(`PDF 페이지 크기가 지원 범위를 벗어났습니다. ${guidance}`);
  const scale = Math.min(preferredScale, Math.sqrt(MAX_PIXELS / (base.width * base.height)), 4096 / Math.max(base.width, base.height));
  return page.getViewport({ scale });
}
async function renderPage(page, viewport, operation) {
  operation.check();
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  operation.canvases.add(canvas);
  const render = page.render({ canvasContext: canvas.getContext('2d', { alpha: false }), viewport, annotationMode: 0, background: 'rgb(255,255,255)' });
  operation.renders.add(render);
  try { await operation.run(render.promise); }
  finally { operation.renders.delete(render); }
  return canvas;
}
function textRecord(content) {
  let text = '';
  const ranges = [];
  const items = content.items.filter((item) => typeof item.str === 'string');
  if (items.length > 20_000) throw new PdfError(`PDF 한 페이지의 텍스트 요소가 너무 많습니다. ${guidance}`);
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (item.str) {
      ranges.push({ start: text.length, end: text.length + item.str.length, index });
      text += item.str;
    }
    if (item.hasEOL) text += '\n';
    else if (item.str && index + 1 < items.length) {
      // Preserve adjacent fragments (including Korean syllables); introduce a
      // separator only for a genuine geometric gap or a different text baseline.
      const next = items[index + 1];
      const height = Math.max(1, Math.hypot(...item.transform.slice(2, 4)));
      const horizontal = Math.abs(item.transform[1]) < 0.01 && Math.abs(next.transform[1]) < 0.01 && item.dir !== 'ttb';
      if (horizontal && Math.abs(item.transform[5] - next.transform[5]) > height * 0.5) text += '\n';
      else if (horizontal && next.transform[4] - (item.transform[4] + item.width) > height * 0.15 && !/\s$/.test(text) && !/^\s/.test(next.str)) text += ' ';
    }
    if (text.length > 50_000) throw new PdfError(`PDF 한 페이지의 텍스트가 5만 자를 넘었습니다. ${guidance}`);
  }
  return { text, ranges, kind: 'text' };
}

// Tesseract.js 7's pinned worker protocol. Owning this small transport lets us
// terminate initialization as well as recognition on deadline or navigation.
function ocrTransport(operation) {
  const worker = operation.worker(asset('tesseract/worker.min.js'));
  const pending = new Map();
  let sequence = 0;
  worker.onmessage = ({ data }) => {
    const job = pending.get(data.jobId);
    if (!job || data.status === 'progress') return;
    pending.delete(data.jobId);
    if (data.status === 'resolve') job.resolve(data.data);
    else job.reject(new PdfError('이 페이지의 로컬 OCR에 실패했습니다. 선명하고 똑바른 스캔 또는 텍스트가 포함된 PDF를 선택해 주세요.'));
  };
  worker.onerror = () => operation.stop(new PdfError('로컬 OCR 구성요소를 실행하지 못했습니다. 최신 Safari 또는 Chrome과 인터넷 연결을 확인해 주세요.'));
  return (action, payload, transfer = []) => operation.run(new Promise((resolve, reject) => {
    operation.check();
    const jobId = String(++sequence);
    pending.set(jobId, { resolve, reject });
    worker.postMessage({ workerId: 'local-pdf', jobId, action, payload }, transfer);
  }), 30_000, '로컬 OCR 단계가 30초를 넘었습니다. 페이지를 작게 나누거나 텍스트 PDF를 사용해 주세요.');
}
async function initializeOcr(operation) {
  const send = ocrTransport(operation);
  await send('load', { options: { lstmOnly: true, corePath: asset('tesseract/tesseract-core-lstm.wasm.js'), logging: false } });
  await send('loadLanguage', { langs: 'kor+eng', options: { langPath: asset('tesseract/lang/'), cacheMethod: 'none', gzip: true, lstmOnly: true } });
  await send('initialize', { langs: 'kor+eng', oem: 1, config: { tessedit_pageseg_mode: '3' } });
  return send;
}
function ocrRecord(data, width, height) {
  let text = '';
  const ranges = [];
  for (const block of data.blocks || []) for (const paragraph of block.paragraphs || []) for (const line of paragraph.lines || []) {
    for (const word of line.words || []) {
      const value = word.text;
      if (!value?.trim()) continue;
      if (text && !text.endsWith('\n')) text += ' ';
      const start = text.length;
      text += value;
      const b = word.bbox;
      if (b && [b.x0, b.y0, b.x1, b.y1].every(Number.isFinite) && b.x0 >= 0 && b.y0 >= 0 && b.x1 <= width && b.y1 <= height && b.x1 > b.x0 && b.y1 > b.y0) ranges.push({ start, end: text.length, box: [b.x0 / width, b.y0 / height, b.x1 / width, b.y1 / height] });
      if (text.length > 50_000) throw new PdfError(`OCR 한 페이지의 텍스트가 5만 자를 넘었습니다. ${guidance}`);
    }
    if (text && !text.endsWith('\n')) text += '\n';
  }
  return { text, ranges, kind: 'ocr' };
}
async function extract(file) {
  const operation = new Operation();
  try {
    const { doc } = await open(file, operation);
    const records = [];
    let send, ocrPages = 0, characters = 0;
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
      const page = await operation.run(doc.getPage(pageNumber));
      viewportFor(page, 1);
      const content = await operation.run(page.getTextContent());
      let record = textRecord(content);
      if (!record.text.trim()) {
        if (++ocrPages > 8) throw new PdfError(`텍스트가 없는 스캔 페이지는 파일당 8쪽까지 로컬 OCR을 지원합니다. ${guidance}`);
        const canvas = await renderPage(page, viewportFor(page, 2), operation);
        try {
          send ??= await initializeOcr(operation);
          const blob = await operation.run(new Promise((resolve) => canvas.toBlob(resolve, 'image/png')));
          if (!blob) throw new PdfError('스캔 페이지를 로컬 OCR 이미지로 변환하지 못했습니다.');
          const image = new Uint8Array(await operation.run(blob.arrayBuffer()));
          const data = await send('recognize', { image, options: { rotateAuto: false, rotateRadians: 0 }, output: { text: true, blocks: true } }, [image.buffer]);
          record = ocrRecord(data, canvas.width, canvas.height);
        } finally {
          canvas.width = canvas.height = 0;
          operation.canvases.delete(canvas);
        }
      }
      characters += record.text.length;
      if (characters > MAX_CHARS) throw new PdfError(`PDF의 추출 텍스트가 25만 자를 넘었습니다. ${guidance}`);
      records.push({ ...record, page: pageNumber });
      page.cleanup();
    }
    if (!records.some((record) => record.text.trim())) throw new PdfError('로컬 OCR로도 읽을 수 있는 텍스트를 찾지 못했습니다. 선명하고 똑바른 한글·영문 스캔 또는 텍스트 PDF를 사용해 주세요.');
    return records;
  } catch (error) { throw failure(error); }
  finally { operation.stop(); }
}
function recordsFor(file) {
  validateFile(file);
  let records = cache.get(file);
  if (!records) {
    records = extract(file).catch((error) => { cache.delete(file); throw error; });
    cache.set(file, records);
  }
  return records;
}
export async function readPdf(file) {
  const records = await recordsFor(file);
  return records.map(({ page, text }) => ({ page, text }));
}

const layerCSS = `
:host { display:block; overflow:auto; max-width:100%; color:#17212d; }
.page { position:relative; background:white; isolation:isolate; }
canvas { display:block; }
.textLayer { position:absolute; inset:0; overflow:clip; line-height:1; text-align:initial; letter-spacing:normal; word-spacing:normal; text-size-adjust:none; -webkit-text-size-adjust:none; transform-origin:0 0; --min-font-size:1; --text-scale-factor:calc(var(--total-scale-factor) * var(--min-font-size)); --min-font-size-inv:calc(1 / var(--min-font-size)); }
.textLayer span,.textLayer br { position:absolute; color:transparent; white-space:pre; transform-origin:0% 0%; }
.textLayer span { font-size:calc(var(--text-scale-factor) * var(--font-height)); transform:rotate(var(--rotate,0deg)) scaleX(var(--scale-x,1)) scale(var(--min-font-size-inv)); }
.textLayer[data-main-rotation="90"] { transform:rotate(90deg) translateY(-100%); }
.textLayer[data-main-rotation="180"] { transform:rotate(180deg) translate(-100%,-100%); }
.textLayer[data-main-rotation="270"] { transform:rotate(270deg) translateX(-100%); }
.highlight { position:absolute; pointer-events:none; background:rgba(255,205,0,.32); outline:1px solid #a66c00; mix-blend-mode:multiply; }
p { font:14px/1.6 system-ui,sans-serif; margin:8px 0; }
`;
function matchingRanges(record, quote) {
  if (typeof quote !== 'string' || !quote.trim() || quote.length > 4096) return null;
  const start = record.text.indexOf(quote);
  if (start < 0 || record.text.indexOf(quote, start + 1) !== -1) return null;
  const end = start + quote.length;
  const ranges = record.ranges.filter((range) => range.end > start && range.start < end);
  // Every non-whitespace quoted character must have a real text/word geometry.
  let position = start;
  for (const range of ranges) {
    if (record.text.slice(position, Math.max(position, range.start)).trim()) return null;
    position = Math.min(end, range.end);
  }
  if (record.text.slice(position, end).trim()) return null;
  return { start, end, ranges };
}
function drawBoxes(boxes, surface, viewport) {
  if (!boxes.length || boxes.some((b) => !b.every(Number.isFinite) || b[0] < -1 || b[1] < -1 || b[2] > viewport.width + 1 || b[3] > viewport.height + 1 || b[2] <= b[0] || b[3] <= b[1])) return false;
  for (const [left, top, right, bottom] of boxes) {
    const mark = document.createElement('div');
    mark.className = 'highlight';
    mark.style.cssText = `left:${left}px;top:${top}px;width:${right - left}px;height:${bottom - top}px`;
    surface.append(mark);
  }
  return true;
}
export async function showPdf(file, pageNumber, quote, container) {
  views.get(container)?.stop();
  const operation = new Operation();
  views.set(container, operation);
  const host = document.createElement('div');
  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = layerCSS;
  const notice = document.createElement('p');
  notice.setAttribute('role', 'status');
  notice.textContent = '원본 PDF 페이지를 이 기기에서 여는 중입니다…';
  root.append(style, notice);
  container.replaceChildren(host);
  // Closing/replacing a source view must also terminate its outstanding workers.
  const observer = new MutationObserver(() => { if (!host.isConnected) operation.stop(); });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  let layer;
  try {
    const records = await operation.run(recordsFor(file), 180_000);
    const record = records[pageNumber - 1];
    if (!Number.isInteger(pageNumber) || !record) throw new PdfError('요청한 PDF 페이지가 없습니다.');
    const { pdf, doc } = await open(file, operation);
    const page = await operation.run(doc.getPage(pageNumber));
    const base = viewportFor(page, 1);
    const viewport = viewportFor(page, Math.min(2, Math.max(300, Math.min(1000, container.clientWidth - 20)) / base.width));
    const canvas = await renderPage(page, viewportFor(page, viewport.scale * Math.min(2, window.devicePixelRatio || 1)), operation);
    canvas.style.width = `${viewport.width}px`;
    canvas.style.height = `${viewport.height}px`;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `PDF 원본 ${pageNumber}쪽`);
    const surface = document.createElement('div');
    surface.className = 'page';
    surface.style.width = `${viewport.width}px`;
    surface.style.height = `${viewport.height}px`;
    surface.append(canvas);
    root.append(surface);
    const match = matchingRanges(record, quote);
    let highlighted = false;
    if (match && record.kind === 'ocr') {
      const boxes = match.ranges.map(({ box }) => [box[0] * viewport.width, box[1] * viewport.height, box[2] * viewport.width, box[3] * viewport.height]);
      highlighted = drawBoxes(boxes, surface, viewport);
    } else if (match) {
      const content = await operation.run(page.getTextContent());
      // Reopened source must still have exactly the indexed text and ordering.
      if (textRecord(content).text === record.text) {
        const textContainer = document.createElement('div');
        textContainer.className = 'textLayer';
        textContainer.style.setProperty('--total-scale-factor', viewport.scale * viewport.userUnit);
        surface.append(textContainer);
        layer = new pdf.TextLayer({ textContentSource: content, container: textContainer, viewport });
        await operation.run(layer.render());
        const origin = surface.getBoundingClientRect();
        const boxes = [];
        for (const range of match.ranges) {
          const node = layer.textDivs[range.index]?.firstChild;
          if (!node || node.nodeType !== Node.TEXT_NODE || node.textContent !== record.text.slice(range.start, range.end)) { boxes.length = 0; break; }
          const domRange = document.createRange();
          domRange.setStart(node, Math.max(match.start, range.start) - range.start);
          domRange.setEnd(node, Math.min(match.end, range.end) - range.start);
          for (const rect of domRange.getClientRects()) boxes.push([rect.left - origin.left, rect.top - origin.top, rect.right - origin.left, rect.bottom - origin.top]);
        }
        highlighted = drawBoxes(boxes, surface, viewport);
        textContainer.remove();
      }
    }
    notice.textContent = highlighted
      ? `${pageNumber}쪽 · ${record.kind === 'ocr' ? '로컬 OCR 인식 문구의 단어 영역입니다. 오인식이 있을 수 있으므로 원본을 확인하세요.' : '대소문자와 문구가 정확히 일치하는 원본 위치입니다.'}`
      : `${pageNumber}쪽 · 인용문이 없거나, 중복되거나, 원본 위치를 확실히 확인할 수 없어 강조하지 않았습니다. 원본을 직접 확인해 주세요.`;
    // Preserve only the finished bitmap, never a live PDF/OCR worker.
    operation.canvases.delete(canvas);
  } catch (error) {
    if (views.get(container) === operation && host.isConnected) notice.textContent = failure(error).message;
    throw failure(error);
  } finally {
    layer?.cancel();
    observer.disconnect();
    operation.stop();
    if (views.get(container) === operation) views.delete(container);
  }
}
