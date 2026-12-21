"""Runs only in GitHub-hosted disposable native desktop sessions, with draft assets."""
import contextlib, hashlib, json, os, subprocess, sys, time, tkinter as tk, unittest
from pathlib import Path
from unittest.mock import patch
assert os.environ.get('GITHUB_ACTIONS')=='true'
sys.stdout.reconfigure(encoding='utf8');sys.stderr.reconfigure(encoding='utf8')
tmp=Path(os.environ['RUNNER_TEMP']).resolve();qa=tmp/'qa-tests';home=tmp/'isolated-home';home.mkdir();os.environ['LOCALAPPDATA']=os.environ['HOME']=str(home);os.environ['LOCAL_RAG_GUI_TESTS']='1';os.umask(0o077)
root=Path.cwd().resolve();sys.path[:0]=[str(root),str(qa)];import desktop, app_update, update_bootstrap, update_trust
from source_text import Anchor
# Real GUI tests never access an actual user's clipboard/documents.
attempts=[];init=tk.Tk.__init__
def guarded(self,*a,**k):
    init(self,*a,**k);self.tk.call('rename','clipboard','');self.createcommand('clipboard',lambda *a:attempts.append(True))
tk.Tk.__init__=guarded
suite=unittest.defaultTestLoader.discover(str(qa),pattern='test*.py');result=unittest.TextTestRunner().run(suite);assert result.wasSuccessful() and not result.skipped and not attempts
release=update_bootstrap.load_release(root);target=release['target'];new=release['version'];old='4.15.9';assert new=='4.16'
archive=tmp/f'local-rag-{target}.zip';signed=(tmp/'ragdesk-update.json').read_bytes();pin=(root/'update-public.der').read_bytes();manifest=update_trust.verify_envelope(signed,pin);asset=manifest['targets'][target]
with archive.open('rb') as f:assert hashlib.file_digest(f,'sha256').hexdigest()==asset['sha256']
# Only the old test installation receives an older on-disk marker. The incoming
# ZIP, signature, embedded trust anchor, launchers and application remain untouched.
(root/'client-release.json').write_text(json.dumps({**release,'version':old}),encoding='utf8');data=desktop.data_dir();data.mkdir(parents=True,exist_ok=True);(data/'folder-prompt-seen').touch();store=data/'app-updates'
# Actual retrieval must keep working before/after activation with existing consent.
allowed=home/'문서';allowed.mkdir();(allowed/'내용.txt').write_text('메모 회의시간은 열시입니다.',encoding='utf8');desktop.native_index.add_folder(data/'native-index.sqlite3',allowed)
class Body:
    def __init__(self,path):self.f=path.open('rb');self.size=path.stat().st_size
    def getheaders(self):return [('Content-Length',str(self.size))]
    def getheader(self,key,default=None):return str(self.size) if key.lower()=='content-length' else default
    def read(self,n):return self.f.read(n)
requests=[]
@contextlib.contextmanager
def draft_response(url,context,cancelled,deadline,*,manifest=False):
    expected='https://github.com/Gyuhyeon-Eom/ragdesk/releases/'+('latest/download/ragdesk-update.json' if manifest else 'download/v4.16/'+archive.name);assert url==expected,(url,expected);requests.append(url)
    b=Body(tmp/'ragdesk-update.json' if manifest else archive)
    try:yield b
    finally:b.f.close()
with patch.object(app_update,'_response',draft_response),patch.object(desktop.App,'start_model',lambda self:None):
    win=tk.Tk();app=desktop.App(win,update_resources=root);app.entry.insert(0,'작성 중인 질문');end=time.monotonic()+110
    try:
        while time.monotonic()<end:
            win.update();s=app.app_update_status.get()
            if '준비 완료' in s:break
            if '현재 앱은 유지' in s or '실패' in s:raise AssertionError(s)
            time.sleep(.04)
        assert '준비 완료' in s and new in s,(s,requests);assert app.app_update_panel.winfo_viewable() and app.app_update_auto.get()=='1' and app.entry.get()=='작성 중인 질문';assert len(requests)==2,requests
        print('PASS: automatic in-app background download, signature and archive verification, visible pending version, unchanged active draft',flush=True)
    finally:app.close();app.app_updates.worker.join(8)
assert update_bootstrap.pending_version(root,store)==new
# Suppress external model traffic in this isolated no-model fixture, not in the executable.
for k in ('HTTP_PROXY','HTTPS_PROXY','ALL_PROXY'):os.environ[k]='http://127.0.0.1:1'
exe=root/'Local RAG.exe' if os.name=='nt' else root.parent/'MacOS'/'LocalRAG'
proc=subprocess.Popen([str(exe)],cwd=root,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
try:
    proc.wait(timeout=90);assert proc.returncode==0,proc.returncode
except subprocess.TimeoutExpired:
    proc.terminate();print('startup status',[(str(p.relative_to(store)),p.is_file()) for p in (store/'v').glob('*/*')],flush=True);raise
healthy=list((store/'v').glob('4.16-*/g'));assert len(healthy)==1 and healthy[0].read_bytes()==b'ready',healthy
assert desktop.native_index.search(data/'native-index.sqlite3','회의시간');assert not attempts
print('PASS: original native shortcut started signed 4.16, real desktop acknowledged healthy, original folder permission and index retained',flush=True)
