const KEY = 'td-browser-chats-v1';
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_THREADS = 80;
const newId = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const fresh = () => ({ id: newId(), title: '새 대화', draft: '', messages: [], updated: Date.now() });
const isText = value => typeof value === 'string';

function validate(value) {
  if (value?.version !== 1 || !Array.isArray(value.threads) || !value.threads.length || value.threads.length > MAX_THREADS) throw new Error('저장된 대화 형식을 읽을 수 없습니다.');
  const ids = new Set();
  for (const thread of value.threads) {
    if (!thread || !isText(thread.id) || ids.has(thread.id) || !isText(thread.title) || !isText(thread.draft) || !Number.isFinite(thread.updated) || !Array.isArray(thread.messages)) throw new Error('저장된 대화가 손상되었습니다.');
    ids.add(thread.id);
    for (const message of thread.messages) {
      if (!message || !['user', 'assistant'].includes(message.role) || !isText(message.text) || !Array.isArray(message.citations)) throw new Error('저장된 메시지를 읽을 수 없습니다.');
      for (const citation of message.citations) {
        if (!citation || !['key', 'label', 'location', 'text', 'quote'].every(key => isText(citation[key])) || !Number.isInteger(citation.number) || citation.number < 1 || citation.number > 3 || !citation.quote || !citation.text.includes(citation.quote)) throw new Error('저장된 출처를 읽을 수 없습니다.');
      }
    }
  }
  return value;
}

// One atomic, bounded record. Files, handles and search results never enter this store.
export function createChatStore({ storage, onChange = () => {} } = {}) {
  let threads = [fresh()];
  let activeId = threads[0].id;
  let enabled = false;
  let dirty = false;
  let blocked = false;
  let error = '';
  let backend;
  let lastSaved = null;
  try {
    backend = storage === undefined ? globalThis.localStorage : storage;
    const raw = backend?.getItem(KEY) ?? null;
    lastSaved = raw;
    if (raw !== null) {
      if (new TextEncoder().encode(raw).byteLength > MAX_BYTES) throw new Error('저장된 대화가 크기 제한을 넘었습니다.');
      const saved = validate(JSON.parse(raw));
      threads = saved.threads;
      activeId = threads.some(thread => thread.id === saved.activeId) ? saved.activeId : threads[0].id;
      enabled = true;
    }
  } catch {
    blocked = true;
    error = '이 브라우저의 저장된 대화를 읽지 못했습니다. 기존 저장본은 덮어쓰지 않습니다. 저장본 지우기를 선택하거나 다른 브라우저 설정을 확인하세요.';
  }
  const snapshot = () => ({ threads, activeId, enabled, dirty, blocked, error });
  function persist() {
    if (!backend) throw new Error('브라우저 저장소를 사용할 수 없습니다.');
    const raw = JSON.stringify({ version: 1, threads, activeId });
    if (new TextEncoder().encode(raw).byteLength > MAX_BYTES) throw new Error('저장 한도 2 MB를 넘었습니다. 불필요한 대화를 지운 뒤 저장을 다시 시도하세요.');
    if (backend.getItem(KEY) !== lastSaved) throw new Error('다른 탭에서 저장본을 변경했습니다. 덮어쓰지 않았습니다. 다른 탭의 대화를 확인하고, 필요한 내용을 보관한 뒤 저장본 지우기로 충돌을 해제하세요.');
    backend.setItem(KEY, raw);
    lastSaved = raw;
  }
  function changed() {
    if (enabled) {
      try { persist(); dirty = false; error = ''; }
      catch (cause) { dirty = true; error = `저장하지 못했습니다. 현재 내용은 이 탭에만 남아 있습니다. 탭을 닫지 마세요. ${cause.message || '저장 공간과 브라우저 권한을 확인하세요.'}`; }
    }
    onChange(snapshot());
  }
  function current() { return threads.find(thread => thread.id === activeId); }
  function threadById(id) {
    const thread = threads.find(item => item.id === id);
    if (!thread) throw new Error('대화가 삭제되었습니다.');
    return thread;
  }
  return {
    snapshot, current,
    create() {
      if (threads.length >= MAX_THREADS) throw new Error('대화는 최대 80개입니다. 사용하지 않는 대화를 먼저 지워 주세요.');
      const thread = fresh(); threads.unshift(thread); activeId = thread.id; changed(); return thread;
    },
    select(id) { threadById(id); activeId = id; changed(); },
    updateDraft(text) { current().draft = text; changed(); },
    rename(id, title) {
      const value = title.trim();
      if (!value) throw new Error('대화 이름을 입력하세요.');
      if (value.length > 120) throw new Error('대화 이름은 120자 이내로 입력하세요.');
      const thread = threadById(id); thread.title = value; thread.updated = Date.now(); changed();
    },
    remove(id) {
      threadById(id); threads = threads.filter(thread => thread.id !== id);
      if (!threads.length) threads = [fresh()];
      if (activeId === id) activeId = threads[0].id;
      changed();
    },
    appendAnswer(id, question, answer, citations) {
      const thread = threadById(id);
      // Persist only the user-visible citation snapshot, never an attached File or handle.
      const safeCitations = citations.map(citation => Object.fromEntries(['key', 'number', 'label', 'location', 'text', 'quote'].map(key => [key, citation[key]])));
      thread.messages.push({ role: 'user', text: question, citations: [] }, { role: 'assistant', text: answer, citations: safeCitations });
      if (thread.draft === question) thread.draft = '';
      if (thread.title === '새 대화') thread.title = question.trim().slice(0, 42) || '새 대화';
      thread.updated = Date.now(); changed();
    },
    enable() {
      if (blocked) throw new Error('읽지 못한 저장본을 먼저 명시적으로 지워야 새로 저장할 수 있습니다.');
      try { persist(); enabled = true; dirty = false; error = ''; }
      catch (cause) { error = `저장을 켜지 못했습니다. 현재 대화는 이 탭에만 있습니다. ${cause.message || '브라우저 저장 권한을 확인하세요.'}`; onChange(snapshot()); throw new Error(error); }
      onChange(snapshot());
    },
    disable() {
      try {
        if (!backend) backend = storage === undefined ? globalThis.localStorage : storage;
        if (!backend) throw new Error('저장소에 접근할 수 없습니다.');
        backend.removeItem(KEY);
        lastSaved = null;
      } catch {
        error = '저장본을 지우지 못했습니다. 저장 해제는 완료되지 않았습니다. 브라우저 사이트 데이터 설정에서 삭제해 주세요.';
        onChange(snapshot()); throw new Error(error);
      }
      enabled = false; dirty = false; blocked = false; error = ''; onChange(snapshot());
    },
    retry() { if (enabled) changed(); else this.enable(); },
    search(query) {
      const term = query.trim().toLocaleLowerCase();
      return threads.filter(thread => !term || [thread.title, thread.draft, ...thread.messages.flatMap(message => [message.text, ...message.citations.map(citation => citation.quote)])].some(text => text.toLocaleLowerCase().includes(term))).slice().sort((a, b) => b.updated - a.updated);
    }
  };
}
