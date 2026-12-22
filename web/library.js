const LIMITS = Object.freeze({folders: 8, files: 200, entries: 2000, depth: 12,
  textBytes: 2 * 1024 * 1024, pdfBytes: 20 * 1024 * 1024,
  bytes: 64 * 1024 * 1024, fileChars: 250000, chars: 2000000, chunk: 1200});
const LIMIT_NOTICE = '한도: 폴더 8개 · 파일 200개 · 전체 64 MiB · TXT/MD 2 MiB, PDF 20 MiB/파일 · 추출문 25만 자/파일, 전체 200만 자. 폴더당 항목 2,000개, 하위 12단계까지 확인합니다. 한도 초과 파일/폴더는 자르지 않고 제외합니다.';
const EXAMPLE = '# 가상 회의록\n\n이 문서는 공개 테스트를 위한 가상의 회의록입니다. 실제 사람, 기관 또는 일정과 관련이 없습니다.\n\n## 다음 회의\n다음 회의는 금요일 오후 2시에 시작합니다. 회의 장소는 가상 회의실 A입니다. 회의 시간은 1시간입니다.\n\n## 준비할 일\n참가자는 목요일 오후 6시까지 발표 자료를 준비합니다. 회의에서는 시제품의 화면 구성과 사용 방법을 논의합니다.\n\n## 문서 이용\n문서는 이 브라우저 안에서 검색합니다. 답변 요청 시 미리 확인하고 동의한 질문과 발췌문만 전송합니다.';
const STOP = new Set(['어떻게', '무엇', '뭐', '어떤', '언제', '언제인가요', '되나요', '인가요', '있나요', '알려줘', '알려주세요', '주세요', '해줘', '해', '줘', '설명', '설명해줘', '대해', '대한', '관해', '관련', '좀', '문서', '파일', '내용', '요약', '요약해줘', '정리', '정리해줘', '핵심', '그럼', '그러면', '그리고', '그', '이', '저', '해당', '전체', '전부', '모두', '그것', '이것', '더', '자세히', '추가', 'the', 'a', 'an', 'is', 'are', 'what', 'how', 'please', 'summary', 'summarize', 'summarise', 'it', 'this', 'that']);
const normalize = text => text.normalize('NFKC').toLocaleLowerCase('ko-KR');
const pause = () => new Promise(resolve => setTimeout(resolve, 0));
const extension = name => /\.([^.]+)$/.exec(name)?.[1].toLowerCase() || '';
const stamp = file => `${file.size}:${file.lastModified}`;
const permissionError = error => ['NotAllowedError', 'SecurityError'].includes(error?.name);

function termsFor(text) {
  const words = normalize(text).match(/[\p{L}\p{N}]+/gu) || [];
  return [...new Set(words.map(word => {
    if (/^[가-힣]{3,}$/.test(word)) {
      return word.replace(/(?:에서는|으로는|이라고|이라는|에서|까지|부터|에게|으로|하고|이랑|이나|이며|은|는|이|가|을|를|의|에|도|와|과)$/u, '');
    }
    return word;
  }).filter(word => word && !STOP.has(word) && !/^(?:요약|정리|설명)(?:해|해주세요|해줘요|해줄래|해봐)$/.test(word)))].slice(0, 24);
}

async function digest(buffer) {
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', buffer));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function fingerprint(file) {
  return digest(await file.arrayBuffer());
}

function chunksFor(pages) {
  const chunks = [];
  for (const {page, text} of pages) {
    // Exact contiguous source ranges, preferring paragraphs and then sentences.
    // Packing short paragraphs also bounds the number of index objects.
    let start = 0;
    while (start < text.length) {
      while (start < text.length && /\s/.test(text[start])) start++;
      if (start === text.length) break;
      let stop = Math.min(start + LIMITS.chunk, text.length);
      if (stop < text.length) {
        const paragraph = text.lastIndexOf('\n\n', stop);
        if (paragraph > start + 200) stop = paragraph;
        else {
          const window = text.slice(start, stop);
          const sentences = /[.!?。！？](?:\s|$)/g;
          let match, boundary = -1;
          while ((match = sentences.exec(window))) boundary = match.index + 1;
          if (boundary > LIMITS.chunk / 2) stop = start + boundary;
          else {
            const space = text.lastIndexOf(' ', stop);
            if (space > start + LIMITS.chunk / 2) stop = space;
          }
        }
        if (/[\uD800-\uDBFF]/.test(text[stop - 1])) stop--;
      }
      chunks.push({text: text.slice(start, stop), start, page, ordinal: chunks.length + 1});
      start = stop;
    }
  }
  return chunks;
}

export function createLibrary({onChange = () => {}} = {}) {
  const roots = new Map();
  let sources = new WeakMap();
  let rootSerial = 0;
  let recordSerial = 0;
  let generation = 0;
  let pending = 0;
  let queue = Promise.resolve();
  let notice = '파일 또는 폴더를 선택해 주세요. 원본 문서는 저장하거나 업로드하지 않습니다.';
  let previous = {records: new Set(), terms: []};
  const notify = () => onChange();
  const current = (root, token) => generation === token && roots.get(root.id) === root;
  const folderCount = () => [...roots.values()].filter(root => root.kind === 'directory' || root.kind === 'folder-input').length;
  const totals = excluding => {
    let files = 0, bytes = 0, chars = 0;
    for (const root of roots.values()) {
      if (root === excluding) continue;
      for (const record of root.records.values()) {
        files++; bytes += record.file.size; chars += record.chars;
      }
    }
    return {files, bytes, chars};
  };
  const enqueue = operation => {
    const token = generation;
    pending++;
    notify();
    const work = queue.then(() => token === generation ? operation(token) : undefined);
    queue = work.catch(() => {});
    return work.finally(() => { pending--; notify(); });
  };
  const makeRoot = (kind, label, handle = null) => {
    const root = {id: ++rootSerial, kind, label, handle, records: new Map(), warnings: [], scanning: false};
    roots.set(root.id, root);
    return root;
  };
  const clearRoot = root => { root.records.clear(); root.scanning = false; };
  const warn = (root, label, message) => root.warnings.push(`${label}: ${message}`);

  async function indexFile(file, handle, label, root, budget, old) {
    const ext = extension(file.name);
    if (!['txt', 'md', 'pdf'].includes(ext)) return null;
    const max = ext === 'pdf' ? LIMITS.pdfBytes : LIMITS.textBytes;
    if (file.size > max) { warn(root, label, `${ext === 'pdf' ? '20' : '2'} MiB 파일 한도 초과로 제외`); return null; }
    if (budget.files >= LIMITS.files || budget.bytes + file.size > LIMITS.bytes) {
      warn(root, label, '전체 파일 200개 또는 64 MiB 한도 초과로 제외'); return null;
    }
    let checkedHash;
    if (old && old.stamp === stamp(file) && old.handle === handle) {
      // Metadata alone misses same-size edits made within a filesystem timestamp tick.
      checkedHash = await fingerprint(file);
      if (checkedHash === old.hash) {
        if (budget.chars + old.chars > LIMITS.chars) { warn(root, label, '전체 추출문 200만 자 한도 초과로 제외'); return null; }
        budget.files++; budget.bytes += file.size; budget.chars += old.chars;
        return old;
      }
    }
    let pages, hash;
    try {
      if (ext === 'pdf') {
        hash = checkedHash || await fingerprint(file);
        const pdf = await import('./pdf.js');
        pages = await pdf.readPdf(file);
      } else {
        const buffer = await file.arrayBuffer();
        hash = checkedHash || await digest(buffer);
        let text;
        try { text = new TextDecoder('utf-8', {fatal: true}).decode(buffer); }
        catch { throw new Error('UTF-8 텍스트가 아닙니다. UTF-8로 저장한 뒤 다시 선택해 주세요.'); }
        if (text.includes('\u0000')) throw new Error('일반 텍스트가 아닌 파일입니다. TXT/MD UTF-8 파일을 선택해 주세요.');
        pages = [{page: null, text}];
      }
      if (!Array.isArray(pages) || pages.some(page => typeof page.text !== 'string')) throw new Error('문서 텍스트를 읽을 수 없습니다.');
      const chars = pages.reduce((sum, page) => sum + page.text.length, 0);
      if (chars > LIMITS.fileChars) throw new Error('추출문 25만 자/파일 한도 초과로 파일 전체를 제외했습니다.');
      if (budget.chars + chars > LIMITS.chars) throw new Error('전체 추출문 200만 자 한도 초과로 파일 전체를 제외했습니다.');
      const chunks = chunksFor(pages);
      if (!chunks.length) throw new Error('검색할 텍스트가 없습니다.');
      const heading = /^#{1,6}[ \t]+(.+)$/m.exec(pages[0]?.text || '')?.[1].slice(0, 240) || '';
      const record = {id: ++recordSerial, root, label, title: normalize(`${label} ${heading}`), file, handle, stamp: stamp(file), hash, chunks, chars, ext};
      budget.files++; budget.bytes += file.size; budget.chars += chars;
      return record;
    } catch (error) {
      if (permissionError(error)) throw error;
      warn(root, label, error?.message || '파일을 읽을 수 없어 제외했습니다. 다시 선택해 주세요.');
      return null;
    }
  }

  async function scanDirectory(root, token) {
    root.scanning = true;
    root.warnings = [];
    notify();
    try {
      if (root.handle.queryPermission && await root.handle.queryPermission({mode: 'read'}) !== 'granted') {
        throw new DOMException('폴더 접근 권한이 없습니다.', 'NotAllowedError');
      }
      const candidates = [];
      const unsupported = new Map();
      let entries = 0;
      async function walk(directory, prefix, depth) {
        for await (const [name, handle] of directory.entries()) {
          if (!current(root, token)) return;
          entries++;
          if (entries > LIMITS.entries) throw new Error('폴더당 항목 2,000개 한도를 넘겨 이 폴더 전체를 제외했습니다. 더 작은 하위 폴더를 선택해 주세요.');
          if (entries % 32 === 0) await pause();
          const path = `${prefix}/${name}`;
          if (handle.kind === 'directory') {
            if (depth >= LIMITS.depth) throw new Error('하위 폴더 12단계 한도를 넘겨 이 폴더 전체를 제외했습니다. 더 작은 하위 폴더를 선택해 주세요.');
            await walk(handle, path, depth + 1);
          } else if (handle.kind === 'file') {
            const ext = extension(name);
            if (['txt', 'md', 'pdf'].includes(ext)) candidates.push({label: path, handle});
            else unsupported.set(ext || '확장자 없음', (unsupported.get(ext || '확장자 없음') || 0) + 1);
          }
        }
      }
      await walk(root.handle, root.label, 0);
      if (!current(root, token)) return;
      for (const [ext, count] of unsupported) warn(root, root.label, `지원하지 않는 형식 ${ext} ${count}개 제외 (TXT/MD/PDF만 지원)`);
      candidates.sort((a, b) => a.label.localeCompare(b.label, 'ko'));
      const next = new Map();
      const budget = totals(root);
      for (const candidate of candidates) {
        if (!current(root, token)) return;
        try {
          const file = await candidate.handle.getFile();
          let old = root.records.get(candidate.label);
          // Directory iteration can return a new JS handle for the same disk entry.
          if (old && old.handle !== candidate.handle) {
            if (old.handle?.isSameEntry && await old.handle.isSameEntry(candidate.handle)) candidate.handle = old.handle;
            else old = null;
          }
          const record = await indexFile(file, candidate.handle, candidate.label, root, budget, old);
          if (record) next.set(candidate.label, record);
        } catch (error) {
          if (permissionError(error)) throw error;
          warn(root, candidate.label, '파일이 이동/삭제되었거나 읽을 수 없어 제외했습니다.');
        }
        await pause();
      }
      if (current(root, token)) root.records = next;
    } catch (error) {
      if (!current(root, token)) return;
      clearRoot(root);
      if (permissionError(error)) {
        roots.delete(root.id);
        notice = `${root.label}: 접근 권한을 잃어 이 폴더 연결과 검색 내용, 출처 연결을 모두 지웠습니다. 폴더를 다시 선택해 주세요.`;
        notify();
      } else {
        root.warnings = [`${root.label}: ${error?.message || '폴더를 읽을 수 없어 이 폴더의 검색 내용을 지웠습니다.'}`];
      }
    } finally {
      if (current(root, token)) { root.scanning = false; notify(); }
    }
  }

  async function indexSelection(root, files, token, replace) {
    root.scanning = true;
    root.warnings = [];
    const next = replace ? new Map() : new Map(root.records);
    const budget = totals(root);
    if (!replace) for (const record of next.values()) {
      budget.files++; budget.bytes += record.file.size; budget.chars += record.chars;
    }
    const labels = new Set();
    try {
      for (const file of files) {
        if (!current(root, token)) return;
        const label = root.kind === 'folder-input' ? file.webkitRelativePath || file.name : file.name;
        if (labels.has(label)) { warn(root, label, '같은 선택에 동일한 표시 이름의 파일이 둘 이상 있어 해당 이름의 파일을 제외했습니다. 폴더 선택으로 구분해 주세요.');
          const duplicate = next.get(label);
          if (duplicate) { budget.files--; budget.bytes -= duplicate.file.size; budget.chars -= duplicate.chars; next.delete(label); }
          continue;
        }
        labels.add(label);
        if (root.kind === 'folder-input' && label.split('/').length - 2 > LIMITS.depth) {
          throw new Error('하위 폴더 12단계 한도를 넘겨 이 폴더 전체를 제외했습니다. 더 작은 하위 폴더를 선택해 주세요.');
        }
        const old = next.get(label);
        if (old) { budget.files--; budget.bytes -= old.file.size; budget.chars -= old.chars; next.delete(label); }
        if (!['txt', 'md', 'pdf'].includes(extension(file.name))) {
          warn(root, label, '지원하지 않는 형식으로 제외 (TXT/MD/PDF만 지원)'); continue;
        }
        // A new user selection always receives a new identity, including same-name files.
        const record = await indexFile(file, null, label, root, budget, null);
        if (record) next.set(label, record);
        await pause();
      }
      if (current(root, token)) root.records = next;
    } catch (error) {
      if (current(root, token)) { clearRoot(root); warn(root, root.label, error?.message || '파일을 다시 선택해 주세요.'); }
    } finally {
      if (current(root, token)) { root.scanning = false; notify(); }
    }
  }

  function addFiles(fileList) {
    if (!fileList?.length) { notice = '파일 선택을 취소했습니다. 기존 선택은 유지됩니다.'; notify(); return Promise.resolve(); }
    if (fileList.length > LIMITS.entries) {
      notice = '한 번에 2,000개를 넘는 파일을 선택해 이번 선택 전체를 제외했습니다. 더 작은 폴더나 파일 묶음을 선택해 주세요.';
      notify(); return Promise.resolve();
    }
    const groups = new Map();
    for (const file of fileList) {
      const name = file.webkitRelativePath?.split('/')[0] || '';
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(file);
    }
    return enqueue(async token => {
      notice = '파일 선택을 반영했습니다. 파일 선택 및 Safari 폴더 선택은 선택 당시 사본입니다. 변경·추가·삭제를 반영하려면 같은 파일/폴더를 다시 선택해 주세요.';
      for (const [name, files] of groups) {
        if (token !== generation) return;
        let root = [...roots.values()].find(item => name ? item.kind === 'folder-input' && item.label === name : item.kind === 'files');
        if (name && !root && folderCount() >= LIMITS.folders) { notice += `\n${name}: 폴더 8개 한도 초과로 제외했습니다.`; continue; }
        if (!root) root = makeRoot(name ? 'folder-input' : 'files', name || '선택한 파일');
        await indexSelection(root, files, token, Boolean(name));
      }
    });
  }

  function fallbackFolder() {
    return new Promise(resolve => {
      const input = document.createElement('input');
      input.type = 'file'; input.multiple = true;
      input.setAttribute('webkitdirectory', ''); input.setAttribute('directory', '');
      input.hidden = true;
      document.body.append(input);
      let settled = false, focusTimer;
      function finish(files) {
        if (settled) return;
        settled = true;
        clearTimeout(focusTimer);
        globalThis.removeEventListener('focus', focused);
        input.remove();
        if (files?.length) resolve(addFiles(files));
        else { notice = '폴더 선택을 취소했거나 읽을 파일이 없는 폴더입니다. 기존 선택은 유지됩니다. 빈 폴더의 삭제 내역은 확인할 수 없으므로 선택을 비운 뒤 다시 선택해 주세요.'; notify(); resolve(); }
      }
      function focused() { focusTimer = setTimeout(() => finish(input.files), 500); }
      input.addEventListener('change', () => finish(input.files), {once: true});
      input.addEventListener('cancel', () => finish(null), {once: true});
      globalThis.addEventListener('focus', focused, {once: true});
      input.click();
    });
  }

  async function addFolder() {
    if (typeof globalThis.showDirectoryPicker !== 'function') return fallbackFolder();
    const token = generation;
    let handle;
    try { handle = await globalThis.showDirectoryPicker({mode: 'read'}); }
    catch (error) {
      notice = error?.name === 'AbortError' ? '폴더 선택을 취소했습니다. 기존 선택은 유지됩니다.'
        : '폴더 접근을 허용하지 않았거나 선택기를 열 수 없습니다. 다시 선택하거나 파일 추가를 이용해 주세요.';
      notify(); return;
    }
    if (token !== generation) return;
    return enqueue(async active => {
      let root;
      for (const candidate of roots.values()) {
        if (candidate.kind === 'directory' && (candidate.handle === handle || await candidate.handle.isSameEntry?.(handle))) { root = candidate; break; }
      }
      if (!root && folderCount() >= LIMITS.folders) { notice = '폴더 8개 한도에 도달했습니다. 선택을 비우거나 이미 선택한 폴더를 다시 선택해 주세요.'; return; }
      if (!root) root = makeRoot('directory', handle.name, handle);
      else root.handle = handle;
      notice = '폴더를 연결했습니다. 폴더 추가를 반복하면 여러 폴더를 함께 검색합니다. 이 페이지가 보이는 동안 약 15초마다 추가·변경·삭제를 확인합니다.';
      await scanDirectory(root, active);
    });
  }

  function addExample() {
    return enqueue(async token => {
      let root = [...roots.values()].find(item => item.kind === 'example');
      if (!root) root = makeRoot('example', '공개 예제');
      await indexSelection(root, [new File([EXAMPLE], '가상-회의록.md', {type: 'text/markdown', lastModified: 0})], token, true);
      if (token === generation) notice = '공개 테스트용 가상 회의록을 추가했습니다. 예: “다음 회의 시간이 언제인가요?” (금요일 오후 2시, 가상 회의실 A).';
    });
  }

  function refresh(automatic = false) {
    if (automatic && (pending || document.visibilityState !== 'visible' || ![...roots.values()].some(root => root.kind === 'directory'))) return Promise.resolve();
    return enqueue(async token => {
      const directories = [...roots.values()].filter(root => root.kind === 'directory');
      if (!automatic) notice = directories.length ? '연결된 폴더의 추가·변경·삭제를 다시 확인했습니다.' : '자동 갱신 가능한 폴더가 없습니다.';
      for (const root of directories) {
        if (!current(root, token)) return;
        await scanDirectory(root, token);
      }
      if (!automatic && [...roots.values()].some(root => ['files', 'folder-input'].includes(root.kind))) {
        notice += '\n파일 선택 및 Safari 폴더 선택은 디스크 변경을 확인할 수 없습니다. 같은 파일/폴더를 다시 선택해 주세요. 삭제한 개별 파일은 선택 비우기 후 남은 파일을 다시 선택해 주세요.';
      }
    });
  }

  function clear() {
    generation++;
    for (const root of roots.values()) clearRoot(root);
    roots.clear();
    sources = new WeakMap();
    previous = {records: new Set(), terms: []};
    notice = '선택한 원본과 검색 내용을 메모리에서 비웠습니다. 저장된 대화의 출처는 파일/폴더를 다시 선택하고 질문을 다시 보내야 열 수 있습니다.';
    notify();
  }

  function search(question) {
    if (typeof question !== 'string' || !question.trim()) return [];
    if (question.length > 8000) { notice = '로컬 검색 질문은 8,000자까지 입력해 주세요. 긴 질문을 잘라 검색하지 않았습니다.'; notify(); return []; }
    const normalized = normalize(question);
    const summary = /요약|정리|핵심|summari[sz]e|summary/.test(normalized);
    let terms = termsFor(normalized);
    const followup = /^(그럼|그러면|그리고|그\s|그것|이것|더|추가)|자세히|\b(it|that|more)\b/.test(normalized)
      || (terms.length === 1 && /(?:은|는)\s*[?？]$/.test(normalized));
    if (!terms.length && followup && !summary) terms = previous.terms;
    const allDocuments = /전체|모두|전부|\ball\b/.test(normalized);
    const focused = !allDocuments && (followup || (summary && !terms.length)) && previous.records.size > 0;
    const ranked = [];
    const compare = (a, b) => b.score - a.score || a.record.id - b.record.id || a.chunk.ordinal - b.chunk.ordinal;
    for (const root of roots.values()) {
      if (root.scanning) continue;
      for (const record of root.records.values()) {
        if (focused && !previous.records.has(record.id)) continue;
        const titleMatches = terms.filter(term => record.title.includes(term));
        for (const chunk of record.chunks) {
          const content = terms.length ? normalize(chunk.text) : '';
          let matches = 0, score = 0;
          for (const term of terms) {
            if (content.includes(term)) { matches++; score += 3; }
            else if (titleMatches.includes(term)) { matches++; score += 1; }
          }
          if (terms.length && !matches) continue;
          if (!terms.length && !summary && !followup) continue;
          score += matches === terms.length && terms.length ? 4 : 0;
          if (/^#{1,6}\s/.test(chunk.text) && !chunk.text.includes('\n')) score -= 2;
          const candidate = {record, chunk, score};
          if (ranked.length === 3 && compare(candidate, ranked[2]) >= 0) continue;
          const position = ranked.findIndex(item => compare(candidate, item) < 0);
          ranked.splice(position === -1 ? ranked.length : position, 0, candidate);
          if (ranked.length > 3) ranked.pop();
        }
      }
    }
    const selected = ranked;
    if (selected.length) previous = {records: new Set(selected.map(item => item.record.id)), terms};
    return selected.map(({record, chunk}) => {
      const hit = {id: `${record.id}:${chunk.ordinal}`, label: record.label, text: chunk.text,
        location: chunk.page === null ? `문단 ${chunk.ordinal}` : `${chunk.page}쪽`};
      sources.set(hit, {rootId: record.root.id, label: record.label, recordId: record.id, ordinal: chunk.ordinal});
      return hit;
    });
  }

  async function openSource(hit, quote, container) {
    // Each request owns a child so a late PDF render cannot overwrite a newer citation.
    const view = document.createElement('div');
    container.replaceChildren(view);
    container = view;
    const renderMessage = message => { container.replaceChildren(); const p = document.createElement('p'); p.textContent = message; container.append(p); };
    const source = hit && typeof hit === 'object' ? sources.get(hit) : null;
    if (!source) { renderMessage('이 출처는 현재 페이지에서 선택한 원본과 연결되어 있지 않습니다. 파일/폴더를 다시 선택하고 질문을 다시 보내 새 출처를 열어 주세요.'); return; }
    const record = roots.get(source.rootId)?.records.get(source.label);
    if (!record || record.id !== source.recordId) { renderMessage('파일이 변경·삭제되었거나 선택을 비워 이전 출처를 열 수 없습니다. 파일/폴더를 다시 선택하거나 갱신한 뒤 질문을 다시 보내 주세요.'); return; }
    const chunk = record.chunks[source.ordinal - 1];
    const active = () => roots.get(record.root.id) === record.root && record.root.records.get(record.label) === record;
    const invalidate = message => {
      if (!active()) return;
      record.root.records.delete(record.label);
      warn(record.root, record.label, message);
      notify();
    };
    if (typeof quote !== 'string' || !quote.trim() || !chunk.text.includes(quote)) {
      renderMessage('인용문이 선택한 발췌문과 정확히 일치하지 않아 원문을 열지 않았습니다. 질문을 다시 보내 주세요.'); return;
    }
    const token = generation;
    renderMessage('선택한 원본과 인용문을 확인하고 있습니다…');
    try {
      let file = record.file;
      if (record.handle) {
        if (record.root.handle.queryPermission && await record.root.handle.queryPermission({mode: 'read'}) !== 'granted') throw new DOMException('폴더 접근 권한이 없습니다.', 'NotAllowedError');
        file = await record.handle.getFile();
      }
      const buffer = await file.arrayBuffer();
      if (stamp(file) !== record.stamp || await digest(buffer) !== record.hash || !active() || token !== generation) {
        invalidate('원본 내용이 바뀌어 이전 검색 내용을 지웠습니다. 갱신하거나 다시 선택해 주세요.');
        renderMessage('원본이 변경되었거나 현재 선택과 달라 이전 인용을 열 수 없습니다. 폴더를 갱신하거나 파일을 다시 선택한 뒤 질문을 다시 보내 주세요.'); return;
      }
      if (record.ext === 'pdf') {
        const pdf = await import('./pdf.js');
        if (!active()) { renderMessage('원본 선택이 바뀌었습니다. 질문을 다시 보내 주세요.'); return; }
        await pdf.showPdf(record.file, chunk.page, quote, container);
        if (!active()) renderMessage('원본 선택이 바뀌었습니다. 질문을 다시 보내 주세요.');
      } else {
        const text = new TextDecoder('utf-8', {fatal: true}).decode(buffer);
        const start = chunk.start + chunk.text.indexOf(quote);
        if (text.slice(start, start + quote.length) !== quote) throw new Error('인용문이 원문 위치와 일치하지 않습니다. 다시 검색해 주세요.');
        container.replaceChildren();
        const heading = document.createElement('p');
        heading.textContent = `${record.label} · ${chunk.page === null ? `문단 ${chunk.ordinal}` : `${chunk.page}쪽`}${record.handle ? '' : ' · 선택 당시 원본 사본 (디스크 변경은 다시 선택해야 반영됩니다)'}`;
        const pre = document.createElement('pre');
        pre.style.whiteSpace = 'pre-wrap';
        const before = document.createTextNode(text.slice(0, start));
        const mark = document.createElement('mark'); mark.textContent = quote;
        const after = document.createTextNode(text.slice(start + quote.length));
        pre.append(before, mark, after); container.append(heading, pre);
        mark.scrollIntoView?.({block: 'center'});
      }
    } catch (error) {
      if (permissionError(error) && active()) {
        clearRoot(record.root);
        roots.delete(record.root.id);
        notice = `${record.root.label}: 접근 권한을 잃어 이 폴더 연결과 검색 내용, 출처 연결을 모두 지웠습니다. 폴더를 다시 선택해 주세요.`;
        notify();
      }
      if (['NotFoundError', 'NotReadableError'].includes(error?.name)) invalidate('원본이 삭제되었거나 읽을 수 없어 이전 검색 내용을 지웠습니다.');
      renderMessage(permissionError(error) ? '폴더 접근 권한을 잃어 원본 연결을 지웠습니다. 폴더를 다시 선택해 주세요.'
        : ['NotFoundError', 'NotReadableError'].includes(error?.name) ? '원본이 삭제되었거나 읽을 수 없습니다. 파일/폴더를 다시 선택하고 질문을 다시 보내 주세요.'
        : error?.message || '원본을 읽을 수 없습니다. 파일/폴더를 다시 선택하고 질문을 다시 보내 주세요.');
    }
  }

  function stats() {
    const warnings = [...roots.values()].flatMap(root => root.warnings);
    return {files: totals().files, folders: folderCount(), busy: pending > 0,
      status: [notice, pending ? '선택한 문서를 로컬에서 확인 중입니다…' : '', ...warnings, LIMIT_NOTICE].filter(Boolean).join('\n')};
  }

  const timer = setInterval(() => { void refresh(true).catch(() => {}); }, 15000);
  const onVisible = () => { if (document.visibilityState === 'visible') void refresh(true).catch(() => {}); };
  document.addEventListener('visibilitychange', onVisible);
  globalThis.addEventListener('pagehide', event => {
    if (!event.persisted) { clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); clear(); }
  });
  return {addFolder, addFiles, addExample, refresh, clear, search, stats, openSource};
}
