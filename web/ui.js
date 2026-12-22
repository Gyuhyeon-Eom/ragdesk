import { createLibrary } from './library.js';
import { askModel } from './model-api.js';
import { createChatStore } from './chat-store.js';

const $ = id => document.getElementById(id);
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text, action, className) {
  const node = element('button', text, className); node.type = 'button'; node.addEventListener('click', action); return node;
}
function notice(text = '', error = false) {
  $('notice').textContent = text; $('notice').hidden = !text; $('notice').classList.toggle('error', error);
}
const failure = cause => notice(cause?.message || '작업을 완료하지 못했습니다. 다시 시도하세요.', true);
const sourceReferences = new Map();
let preview = null;
let pending = null;
let renameId = null;
let library;
const store = createChatStore({ onChange: () => { renderStorage(); renderThreads(); } });
library = createLibrary({ onChange: () => { if (library) renderLibrary(); } });

function renderLibrary() {
  const stats = library.stats();
  $('file-count').textContent = `${stats.files}개 · 폴더 ${stats.folders}개`;
  $('library-status').textContent = stats.status || (stats.busy ? '문서를 읽고 있습니다…' : '아직 선택한 문서가 없습니다.');
  for (const id of ['add-folder', 'add-files', 'add-example', 'refresh-library', 'clear-library']) $(id).disabled = stats.busy;
  $('local-search').disabled = stats.busy;
  $('prepare-send').disabled = stats.busy || Boolean(pending);
}
function renderStorage() {
  const state = store.snapshot();
  $('save-chats').checked = state.enabled;
  $('storage-status').textContent = state.error || (state.enabled ? '대화·초안 저장 중 · 같은 브라우저와 사이트에서만 복원됩니다.' : '저장 꺼짐 · 대화와 초안은 이 탭을 닫으면 사라집니다.');
  $('storage-status').classList.toggle('error-text', Boolean(state.error));
  $('retry-save').hidden = !state.dirty;
  $('clear-saved').hidden = !state.enabled && !state.blocked;
  $('draft-status').textContent = state.dirty ? '초안 저장 실패 · 탭을 닫지 마세요' : state.enabled ? '초안도 이 브라우저에 저장' : '초안은 이 탭에만';
}
function renderThreads() {
  const list = $('thread-list'); list.replaceChildren();
  const state = store.snapshot();
  $('thread-count').textContent = `${state.threads.length}개`;
  const threads = store.search($('thread-search').value);
  if (!threads.length) list.append(element('p', '일치하는 대화가 없습니다.', 'hint'));
  for (const thread of threads) {
    const row = element('div', undefined, `thread-row${thread.id === state.activeId ? ' active' : ''}`);
    const select = button(thread.title, () => { store.select(thread.id); renderCurrent(); }, 'thread-select');
    select.setAttribute('aria-current', thread.id === state.activeId ? 'true' : 'false'); select.title = thread.title;
    const rename = button('이름', () => {
      renameId = thread.id; $('rename-input').value = thread.title; $('rename-error').textContent = ''; $('rename-dialog').showModal(); $('rename-input').focus(); $('rename-input').select();
    }, 'thread-action');
    rename.setAttribute('aria-label', `${thread.title} 이름 바꾸기`);
    const remove = button('×', () => {
      if (!window.confirm(`“${thread.title}” 대화와 초안을 삭제할까요? 되돌릴 수 없습니다.`)) return;
      if (pending?.threadId === thread.id) pending.controller.abort();
      for (const message of thread.messages) for (const citation of message.citations) sourceReferences.delete(citation.key);
      store.remove(thread.id); renderCurrent();
    }, 'thread-action');
    remove.setAttribute('aria-label', `${thread.title} 삭제`);
    row.append(select, rename, remove); list.append(row);
  }
}
function renderCurrent() {
  const thread = store.current();
  $('chat-title').textContent = thread.title;
  if ($('question').value !== thread.draft) $('question').value = thread.draft;
  $('search-results').hidden = true; $('search-results').replaceChildren();
  const conversation = $('conversation'); conversation.replaceChildren();
  if (!thread.messages.length) {
    const empty = element('div', undefined, 'empty-state');
    empty.append(element('div', '↗', 'empty-mark'), element('h2', '문서는 내 곁에.\n답은 더 가까이.'));
    empty.append(element('p', '폴더나 파일을 선택하고, 필요한 내용을 찾아보세요. 검색은 이 브라우저 안에서만 이루어집니다.'));
    empty.append(element('p', '처음이라면 왼쪽의 가상 회의록으로 시작하세요. 답변 서버에는 직접 확인한 질문과 발췌문만 보냅니다.', 'empty-tips'));
    conversation.append(empty);
  }
  for (const message of thread.messages) {
    const article = element('article', undefined, `message ${message.role}`);
    article.append(element('div', message.role === 'user' ? '나' : 'TD · 문서 기반 답변', 'message-label'), element('div', message.text, 'message-text'));
    if (message.citations.length) {
      const citations = element('div', undefined, 'citations');
      for (const citation of message.citations) {
        const link = button(`[${citation.number}] ${citation.label} · ${citation.location} ↗`, () => openCitation(citation), 'citation');
        link.setAttribute('aria-label', `출처 ${citation.number} ${citation.label} 열기`); citations.append(link);
      }
      article.append(citations);
    }
    conversation.append(article);
  }
  if (pending?.threadId === thread.id) {
    const item = element('article', undefined, 'message pending');
    item.append(element('div', pending.question, 'message-text'), element('p', '확인한 내용으로 답변을 요청하고 있습니다…', 'hint')); conversation.append(item);
  }
  conversation.scrollTop = conversation.scrollHeight;
}
async function runLibrary(action) {
  try { notice(); await action(); }
  catch (cause) { failure(cause); }
  finally { renderLibrary(); }
}
function getHits(question) {
  if (library.stats().busy) throw new Error('문서를 읽는 중입니다. 완료된 뒤 검색해 주세요.');
  if (!question.trim()) throw new Error('먼저 질문을 입력하세요.');
  return library.search(question).slice(0, 3).filter(hit => typeof hit.text === 'string' && hit.text.trim()).map(hit => ({ source: hit, text: Array.from(hit.text).slice(0, 1600).join('') }));
}
function showSearch(question = $('question').value) {
  try {
    notice(); const hits = getHits(question); const panel = $('search-results'); panel.replaceChildren(); panel.hidden = false;
    panel.append(element('h2', `로컬 검색 · ${hits.length}개 발췌문 · 서버 전송 없음`));
    if (!hits.length) panel.append(element('p', '관련 문서를 찾지 못했습니다. 문서를 선택하거나 질문의 단어를 바꿔 보세요.', 'hint'));
    for (const hit of hits) {
      const row = element('article', undefined, 'search-hit');
      row.append(element('p', hit.text), button(`${hit.source.label} · ${hit.source.location} · 원문 열기 ↗`, () => openLocalSource(hit.source, hit.text))); panel.append(row);
    }
  } catch (cause) { failure(cause); }
}
function prepareSend() {
  if (pending) return;
  try {
    notice(); const question = $('question').value;
    if (Array.from(question).length > 4096) throw new Error('전송할 질문은 4,096자 이내로 줄여 주세요. 긴 초안은 그대로 유지됩니다.');
    const hits = getHits(question);
    if (!hits.length) { showSearch(question); notice('근거로 보낼 문서가 없어 답변을 요청하지 않았습니다.'); return; }
    preview = { threadId: store.snapshot().activeId, question, hits, selected: new Set(hits.map((_, index) => index)) };
    $('preview-question').textContent = question; $('preview-error').textContent = ''; $('preview-excerpts').replaceChildren();
    hits.forEach((hit, index) => {
      const row = element('div', undefined, 'excerpt'); const label = element('label');
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = true;
      checkbox.addEventListener('change', () => {
        if (!preview) return;
        if (checkbox.checked) preview.selected.add(index); else preview.selected.delete(index);
        $('confirm-send').disabled = !preview.selected.size;
      });
      label.append(checkbox, document.createTextNode(`발췌문 ${index + 1} · ${Array.from(hit.text).length}자`));
      row.append(label, element('pre', hit.text)); $('preview-excerpts').append(row);
    });
    $('confirm-send').disabled = false; $('send-dialog').showModal();
  } catch (cause) { failure(cause); }
}
function closePreview() { preview = null; $('send-dialog').close(); }
async function sendConfirmed() {
  if (!preview || pending || !preview.selected.size) return;
  const request = preview;
  const selected = request.hits.filter((_, index) => request.selected.has(index));
  const controller = new AbortController();
  pending = { threadId: request.threadId, question: request.question, controller };
  closePreview(); $('cancel-request').hidden = false; renderLibrary(); renderCurrent();
  try {
    // No names, paths, source handles, or conversation history cross this boundary.
    const result = await askModel(request.question, selected.map(hit => ({ text: hit.text })), { signal: controller.signal });
    if (controller.signal.aborted) throw new Error('요청을 중단했습니다. 이미 전송된 내용은 취소할 수 없습니다. 초안은 유지됩니다.');
    if (!result || typeof result.answer !== 'string' || !result.answer.trim() || !Array.isArray(result.evidence) || !result.evidence.length) throw new Error('문서에서 확인할 수 있는 인용 근거가 없어 답변을 표시하지 않았습니다.');
    const citations = result.evidence.map(evidence => {
      const hit = selected[evidence.id - 1];
      if (!Number.isInteger(evidence.id) || !hit || typeof evidence.quote !== 'string' || !evidence.quote.trim() || !hit.text.includes(evidence.quote)) throw new Error('응답의 인용 근거를 검증하지 못해 답변을 표시하지 않았습니다.');
      return { key: crypto.randomUUID(), number: evidence.id, label: hit.source.label, location: hit.source.location, text: hit.text, quote: evidence.quote };
    });
    store.appendAnswer(request.threadId, request.question, result.answer, citations);
    citations.forEach(citation => sourceReferences.set(citation.key, selected[citation.number - 1].source));
    notice('답변의 정확성을 인용 원문에서 확인하세요. 다른 대화의 내용은 전송하지 않았습니다.');
  } catch (cause) {
    if (controller.signal.aborted) notice('요청을 중단했습니다. 이미 전송된 내용은 취소할 수 없습니다. 초안은 유지됩니다.');
    else failure(cause);
  } finally {
    pending = null; $('cancel-request').hidden = true; renderLibrary(); renderCurrent();
  }
}
async function openLocalSource(hit, quote) {
  $('source-title').textContent = `${hit.label} · ${hit.location}`;
  const container = element('div'); $('source-content').replaceChildren(container);
  if (!$('source-dialog').open) $('source-dialog').showModal();
  try { await library.openSource(hit, quote, container); }
  catch (cause) { container.replaceChildren(element('p', cause?.message || '원본을 열지 못했습니다. 파일을 다시 선택해 주세요.', 'error-text')); }
}
function openCitation(citation) {
  const hit = sourceReferences.get(citation.key);
  if (hit) { openLocalSource(hit, citation.quote); return; }
  $('source-title').textContent = `${citation.label} · 저장된 인용`;
  const container = $('source-content'); container.replaceChildren();
  container.append(element('p', '아래 내용은 대화에 저장된 발췌문입니다. 현재 원본 파일을 확인한 결과가 아닙니다.', 'hint'), element('blockquote', citation.quote));
  container.append(element('p', '원본 접근 권한은 저장하지 않습니다. 파일이나 폴더를 직접 다시 선택한 뒤 로컬 검색 결과에서 원문을 여세요. 파일 이름만으로 예전 출처에 자동 연결하지 않습니다.', 'hint'));
  container.append(button('파일 다시 선택', () => { $('source-dialog').close(); $('file-input').click(); }), document.createTextNode(' '), button('폴더 다시 선택', () => { $('source-dialog').close(); runLibrary(() => library.addFolder()); }));
  container.append(button('인용문으로 로컬 검색', () => { $('source-dialog').close(); showSearch(citation.quote); }));
  $('source-dialog').showModal();
}

$('new-chat').addEventListener('click', () => { try { store.create(); notice(); renderCurrent(); $('question').focus(); } catch (cause) { failure(cause); } });
$('thread-search').addEventListener('input', renderThreads);
$('question').addEventListener('input', () => store.updateDraft($('question').value));
$('question-form').addEventListener('submit', event => { event.preventDefault(); prepareSend(); });
$('question').addEventListener('keydown', event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) { event.preventDefault(); prepareSend(); } });
$('local-search').addEventListener('click', () => showSearch());
$('add-folder').addEventListener('click', () => runLibrary(() => library.addFolder()));
$('add-files').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', async event => { const files = Array.from(event.target.files || []); event.target.value = ''; if (files.length) await runLibrary(() => library.addFiles(files)); });
$('refresh-library').addEventListener('click', () => runLibrary(() => library.refresh()));
$('clear-library').addEventListener('click', () => { if (window.confirm('이 탭의 문서 연결과 검색 내용을 지울까요? 저장된 대화·인용문과 원본 파일은 지우지 않습니다.')) runLibrary(async () => { await library.clear(); sourceReferences.clear(); $('search-results').replaceChildren(); $('search-results').hidden = true; }); });
$('add-example').addEventListener('click', () => runLibrary(async () => {
  await library.addExample();
  if (!store.current().draft) { store.updateDraft('다음 회의는 언제인가요?'); $('question').value = store.current().draft; }
  notice('실제 문서가 아닌 가상 회의록을 추가했습니다. 문서만 검색하거나 전송 미리보기를 확인해 보세요.');
}));
$('save-chats').addEventListener('change', () => {
  try {
    if ($('save-chats').checked) {
      if (!window.confirm('이 탭의 모든 대화·초안·인용 발췌문·출처 이름을 이 브라우저에 저장할까요? 파일 원본은 저장하지 않으며 다른 기기로 동기화되지 않습니다.')) { renderStorage(); return; }
      store.enable();
    } else {
      if (!window.confirm('대화 저장을 끄고 이 사이트에 저장한 모든 대화·초안을 지울까요? 현재 탭의 대화는 탭을 닫을 때까지 유지됩니다.')) { renderStorage(); return; }
      store.disable();
    }
  } catch (cause) { failure(cause); renderStorage(); }
});
$('clear-saved').addEventListener('click', () => { if (window.confirm('이 사이트의 저장된 대화·초안을 모두 지우고 저장을 끌까요? 복구할 수 없습니다.')) { try { store.disable(); } catch (cause) { failure(cause); } } });
$('retry-save').addEventListener('click', () => { try { store.retry(); } catch (cause) { failure(cause); } });
$('confirm-send').addEventListener('click', sendConfirmed);
$('cancel-preview').addEventListener('click', closePreview); $('close-preview').addEventListener('click', closePreview);
$('send-dialog').addEventListener('cancel', () => { preview = null; });
$('cancel-request').addEventListener('click', () => pending?.controller.abort());
$('close-source').addEventListener('click', () => $('source-dialog').close());
$('source-dialog').addEventListener('close', () => $('source-content').replaceChildren());
$('cancel-rename').addEventListener('click', () => $('rename-dialog').close());
$('rename-form').addEventListener('submit', event => {
  event.preventDefault();
  try { store.rename(renameId, $('rename-input').value); $('rename-dialog').close(); $('chat-title').textContent = store.current().title; }
  catch (cause) { $('rename-error').textContent = cause.message; }
});
window.addEventListener('beforeunload', event => {
  const state = store.snapshot();
  if (pending || state.dirty || (!state.enabled && state.threads.some(thread => thread.draft || thread.messages.length))) { event.preventDefault(); event.returnValue = ''; }
});
renderLibrary(); renderStorage(); renderThreads(); renderCurrent();
