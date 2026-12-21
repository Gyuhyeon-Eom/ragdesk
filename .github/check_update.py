"""Verify the signed candidate through the installed desktop UI on disposable CI only."""
import contextlib
import hashlib
import json
import os
import sys
import time
import tkinter as tk
import unittest
from pathlib import Path
from unittest.mock import patch

assert os.environ.get('GITHUB_ACTIONS') == 'true'
sys.stdout.reconfigure(encoding='utf8')
sys.stderr.reconfigure(encoding='utf8')
tmp = Path(os.environ['RUNNER_TEMP']).resolve()
qa = tmp / 'qa-tests'
home = tmp / 'isolated-home'
home.mkdir()
os.environ.update(HOME=str(home), LOCALAPPDATA=str(home), LOCAL_RAG_GUI_TESTS='1')
for name in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'):
    os.environ[name] = 'http://127.0.0.1:1'  # no real model download in the synthetic workspace
os.umask(0o077)
resources = Path.cwd().resolve()
sys.path[:0] = [str(resources), str(qa)]
import app_update, desktop, update_bootstrap, update_trust

attempts = []
original_tk = tk.Tk.__init__
def guard_clipboard(self, *args, **kwargs):
    original_tk(self, *args, **kwargs)
    self.tk.call('rename', 'clipboard', '')
    self.createcommand('clipboard', lambda *args: attempts.append(True))
tk.Tk.__init__ = guard_clipboard
suite = unittest.defaultTestLoader.discover(str(qa), pattern='test*.py')
result = unittest.TextTestRunner().run(suite)
assert result.wasSuccessful() and not attempts

release = update_bootstrap.load_release(resources)
target = release['target']
version = release['version']
assert version == '4.18'
archive = tmp / f'local-rag-{target}.zip'
envelope = tmp / 'ragdesk-update.json'
record = update_trust.verify_envelope(envelope.read_bytes(), (resources/'update-public.der').read_bytes())['targets'][target]
with archive.open('rb') as f:
    assert hashlib.file_digest(f, 'sha256').hexdigest() == record['sha256']
# Only this earlier fixture's release marker changes. The archive actually
# launched after the click has its genuine embedded identity, binaries and pin.
(resources/'client-release.json').write_text(json.dumps({**release, 'version':'4.17.9'}), encoding='utf8')
data = desktop.data_dir()
data.mkdir(parents=True, exist_ok=True)
(data/'folder-prompt-seen').touch()
store = data/'app-updates'
allowed = home/'문서'; allowed.mkdir()
(allowed/'회의.txt').write_text('회의시간은 오전 열시입니다.', encoding='utf8')
desktop.native_index.add_folder(data/'native-index.sqlite3', allowed)

class Body:
    def __init__(self, path):
        self.f = path.open('rb'); self.size = path.stat().st_size
    def read(self, amount): return self.f.read(amount)
    def getheaders(self): return [('Content-Length', str(self.size))]
    def getheader(self, key, default=None): return str(self.size) if key.lower() == 'content-length' else default
requests = []
@contextlib.contextmanager
def draft_response(url, context, cancelled, deadline, *, manifest=False):
    suffix = 'latest/download/ragdesk-update.json' if manifest else 'download/v4.18/'+archive.name
    assert url == 'https://github.com/Gyuhyeon-Eom/ragdesk/releases/'+suffix
    requests.append(url)
    body = Body(envelope if manifest else archive)
    try: yield body
    finally: body.f.close()

opened, clicks, errors, handoffs = [], [], [], []
# The first activation fails BEFORE handing off, exercising restoration into the old
# app. The next uses the signed native child and real memory-only restore receipt.
native_restart = update_bootstrap.restart_update
def first_fails(*args, **kwargs):
    snapshot = kwargs['snapshot']
    assert isinstance(snapshot, bytes) and snapshot
    handoffs.append(len(snapshot))
    return False if len(handoffs) == 1 else native_restart(*args, **kwargs)
original_init = desktop.App.__init__
draft = '   아직 보내지 않은 질문 😀𐐀  '
question = '채팅 전용 확인 문장 81a63c'
def drive_window(self, root, *args, **kwargs):
    original_init(self, root, *args, **kwargs)
    opened.append(self)
    deadline = time.monotonic() + 180
    def click_if_ready():
        try:
            assert len(opened) <= 2, 'Signed child did not acknowledge restored session'
            status = self.app_update_status.get()
            if time.monotonic() > deadline or '실패' in status: raise AssertionError(status)
            if not (self.restart_button.winfo_viewable() and self.restart_button.instate(['!disabled'])):
                root.after(100, click_if_ready); return
            assert version in status and self.restart_button.cget('text') == '지금 재시작', status
            if not clicks:
                from source_text import search_result
                self.append('나', question)
                self.append('원문 검색 결과', search_result(desktop.native_index.search(self.db, '회의시간', with_refs=True)))
                self.chat.roots = tuple(desktop.native_index.folders(self.db))
                self.chat.remember(question, '답변', ['회의.txt'])
                self.chat.topic = question
                self.entry.insert(0, draft)
            else:
                assert self.entry.get() == draft
                assert self.transcript.get('1.0', 'end').count(question) == 1
                assert tuple(self.chat.turns) == (question,) and self.chat.focus == '회의.txt'
                anchor, = self._source_links.values()
                view = desktop.native_index.read_source_position(self.db, anchor)
                assert '오전 열시' in view.text[view.start:view.end]
            clicks.append(status)
            self.restart_button.invoke()
            assert self.restart_version == version and self.closing
        except BaseException as exc:
            errors.append(exc)
            if not self.closing: self.close()
    root.after(50, click_if_ready)
with patch.object(app_update, '_response', draft_response), patch.object(desktop.App, 'start_model', lambda self: None), patch.object(desktop.App, '__init__', drive_window), patch.object(update_bootstrap, 'restart_update', first_fails):
    # A healthy native desktop deliberately outlives this test process. Do not
    # give its children handles to the runner's stdout/stderr completion pipes.
    out, err = os.dup(1), os.dup(2)
    try:
        with (tmp/'native-restart.log').open('ab', buffering=0) as log:
            os.dup2(log.fileno(), 1); os.dup2(log.fileno(), 2)
            desktop.run_desktop(resources)
    finally:
        os.dup2(out, 1); os.dup2(err, 2); os.close(out); os.close(err)
if errors: raise errors[0]
assert len(opened) == len(clicks) == len(handoffs) == 2 and len(requests) == 2
healthy = list((store/'v').glob('4.18-*/g'))
assert len(healthy) == 1 and healthy[0].read_bytes() == b'ready', healthy
assert desktop.native_index.search(data/'native-index.sqlite3', '회의시간') and not attempts
for path in [tmp/'native-restart.log', *(p for p in data.rglob('*') if not p.is_relative_to(store) and p.is_file() and p.stat().st_size < 10_000_000)]:
    # The restored desktop holds a mandatory byte-range lock on Windows.
    if path == data/'ondevice-session'/'client.lock':
        continue
    content = path.read_bytes()
    for private in (question, draft):
        assert private.encode() not in content and private.encode('utf-16-le') not in content
print('PASS: Korean and non-BMP draft, transcript, follow-up focus and clickable citation survived fallback; signed native 4.18 acknowledged restoration; no chat file or clipboard use', flush=True)
