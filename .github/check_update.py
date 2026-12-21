"""Ordinary close/reopen in independent, disposable native desktop processes."""
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import time
from unittest.mock import patch

assert os.environ.get('GITHUB_ACTIONS') == 'true'
tmp = Path(os.environ['RUNNER_TEMP']).resolve()
home = tmp / 'isolated-chat-home'
os.environ.update(HOME=str(home), USERPROFILE=str(home), LOCALAPPDATA=str(home))
os.umask(0o077)
resources = Path.cwd().resolve()
sys.path.insert(0, str(resources))
import desktop, update_bootstrap, update_trust, native_index
from source_text import search_result
from chat_storage import ChatStorage

directory = desktop.data_dir()
db = directory / 'native-index.sqlite3'
store = ChatStorage(directory/'chat-storage')
question = '지난 회의는 몇 시였지?'
draft = '   👩‍💻 다음 질문 𐐀   '
newdraft = '  수정한 질문 ☆  '
folder = home/'문서'

if len(sys.argv) == 1:
    release = update_bootstrap.load_release(resources)
    assert release['version'] == '4.19'
    record = update_trust.verify_envelope((tmp/'ragdesk-update.json').read_bytes(), (resources/'update-public.der').read_bytes())['targets'][release['target']]
    with (tmp/f"local-rag-{release['target']}.zip").open('rb') as f:
        assert hashlib.file_digest(f,'sha256').hexdigest() == record['sha256']
    directory.mkdir(parents=True); (directory/'folder-prompt-seen').touch()
    update_bootstrap.set_enabled(directory/'app-updates', False)
    folder.mkdir(); (folder/'회의.txt').write_text('지난 회의시간은 오전 열시였습니다.', encoding='utf8')
    native_index.add_folder(db, folder)
    for step in ('write', 'resume', 'clear', 'after-clear', 'disable', 'after-disable'):
        subprocess.run([sys.executable,'-EsBu',__file__,step], cwd=resources, check=True, timeout=90)
    print('PASS: signed native app preserved the draft, conversation focus and clickable citation across ordinary process exits; New chat and opting out removed the saved record', flush=True)
    sys.exit(0)

step = sys.argv[1]; errors=[]; closed=[]; consent=[]
app_init = desktop.App.__init__
def create(self, win, *args, **kwargs):
    app_init(self, win, *args, **kwargs)
    deadline=time.monotonic()+45
    def exercise():
        try:
            if self.sync_cancel is not None or self.busy:
                assert time.monotonic()<deadline; win.after(100, exercise); return
            text=self.transcript.get('1.0','end')
            if step in ('write','after-clear','after-disable'):
                assert question not in text and not self.entry.get() and not self.chat.turns
                if step=='after-clear':assert store.load() is None
                if step=='after-disable':assert store.preference() is False and store.load() is None
                if step!='after-disable':
                    self.append('나', question);self.append('원문 검색 결과', search_result(native_index.search(db,'회의시간',with_refs=True)))
                    self.chat.roots=tuple(native_index.folders(db));self.chat.remember(question,'답변',['회의.txt']);self.chat.topic=question
                    self.entry.insert(0,draft)
            else:
                assert text.count(question)==1 and self.entry.get()==(newdraft if step=='clear' else draft)
                assert tuple(self.chat.turns)==(question,) and self.chat.topic==question and self.chat.focus=='회의.txt'
                anchor,=self._source_links.values();view=native_index.read_source_position(db,anchor);assert '오전 열시' in view.text[view.start:view.end]
                if step=='resume':self.entry.delete(0,'end');self.entry.insert(0,newdraft)
                if step=='clear':self.new_chat();assert store.load() is None
                if step=='disable':
                    toggle=self.chat_storage_button
                    assert toggle.winfo_viewable();toggle.invoke();assert store.preference() is False and store.load() is None
            win.tk.call(win.protocol('WM_DELETE_WINDOW'))
            assert self.closing
            closed.append(True)
        except BaseException as exc:
            errors.append(exc)
            if win.winfo_exists(): win.quit()
    win.after(150,exercise)

def choose(*args,**kwargs):
    assert step=='write' and not consent, 'unexpected consent prompt'
    consent.append(True);return True

def unexpected(*args,**kwargs):raise AssertionError('unexpected modal or inference')
with patch.object(desktop.App,'__init__',create),patch.object(desktop.App,'start_model',lambda self:None),patch.object(desktop.App,'query',unexpected),patch.object(desktop.messagebox,'askyesnocancel',choose),patch.object(desktop.messagebox,'showerror',unexpected):
    desktop.run_desktop(resources)
if errors:raise errors[0]
assert closed and bool(consent)==(step=='write')
if step in ('write','resume','after-clear'):assert store.load() is not None
print('PASS:',step,flush=True)
