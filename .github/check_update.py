"""Run against a signed package, in independent disposable native desktop processes."""
import hashlib, os, subprocess, sys, time, tkinter as tk
from pathlib import Path
from unittest.mock import patch
assert os.environ.get('GITHUB_ACTIONS') == 'true'
tmp=Path(os.environ['RUNNER_TEMP']).resolve();home=tmp/'rename-profile';resources=Path.cwd().resolve()
os.environ.update(HOME=str(home), USERPROFILE=str(home), LOCALAPPDATA=str(home),
                  APPDATA=str(home/'roaming'), XDG_DATA_HOME=str(home/'data'));os.umask(0o077)
sys.path.insert(0,str(resources));import desktop, update_bootstrap, update_trust, restart_state
from conversation import Conversation
from source_text import LinkedText
from chat_storage import ChatStorage

data=desktop.data_dir();store=ChatStorage(data/'chat-storage');db=data/'native-index.sqlite3'
assert data.resolve().is_relative_to(home)
initial='같은 자동 제목';custom='주간 회의 🚀';draft='  미전송 질문 𐐀  '
if len(sys.argv)==1:
    release=update_bootstrap.load_release(resources);assert release['version']=='4.21';target=release['target']
    record=update_trust.verify_envelope((tmp/'ragdesk-update.json').read_bytes(),(resources/'update-public.der').read_bytes())['targets'][target]
    with (tmp/f'local-rag-{target}.zip').open('rb') as f: assert hashlib.file_digest(f,'sha256').hexdigest()==record['sha256']
    data.mkdir(parents=True);(data/'folder-prompt-seen').touch();update_bootstrap.set_enabled(data/'app-updates',False);store.set_enabled(True)
    ids=[]
    for label in ('A','B'):
        content=restart_state.encode(db,[('나',LinkedText('질문 '+label))],Conversation(),draft+label)
        ids.append(store.save_chat(None,initial,content))
    for mode in ('edit','reopen'):
        subprocess.run([sys.executable,'-EsBu',__file__,mode,*ids],cwd=resources,check=True,timeout=100)
    print('PASS: actual title dialog on '+target+', duplicate initial titles, inactive rename, cancel, active save, switch and independent reopen',flush=True);sys.exit(0)

mode,a,b=sys.argv[1:];errors=[];finished=[];original=desktop.App.__init__
def descendants(widget):
    for item in widget.winfo_children():
        yield item
        yield from descendants(item)

def names():return {e.id:e.title for e in store.entries()}

def create(app,root,*args,**kwargs):
    original(app,root,*args,**kwargs)
    def show_row(ident):
        if app.chat_list_tree is None:app.chat_list_button.invoke()
        tree=app.chat_list_tree;deadline=time.monotonic()+8
        while not tree.winfo_viewable():
            assert time.monotonic()<deadline;root.update();time.sleep(.01)
        assert set(tree.get_children())=={a,b}
        tree.selection_set(ident);tree.focus(ident);tree.event_generate('<<TreeviewSelect>>',when='now');return tree
    def rename(ident,title,*,cancel=False):
        tree=show_row(ident);button=app.chat_list_rename_button;assert button.winfo_viewable() and button.instate(['!disabled'])
        before=tree.set(ident,'title');done=[];deadline=time.monotonic()+8
        def respond():
            dialog=root.grab_current()
            if dialog is None or not isinstance(dialog,tk.Toplevel) or not dialog.winfo_viewable():
                if time.monotonic()>deadline:raise AssertionError('Real title prompt did not map')
                root.after(40,respond);return
            entry,= [x for x in descendants(dialog) if isinstance(x,(tk.Entry,desktop.ttk.Entry))]
            assert entry.get()==before
            entry.delete(0,'end');entry.insert(0,title)
            choice=next(x for x in descendants(dialog) if isinstance(x,(tk.Button,desktop.ttk.Button)) and str(x.cget('text')).lower()==('cancel' if cancel else 'ok'))
            done.append(True);choice.invoke()
        root.after(20,respond);button.invoke();assert done
        assert app.chat_list_tree.selection()==(ident,)
    def fail(exc):
        errors.append(exc);import traceback;traceback.print_exception(exc)
        modal=root.grab_current()
        if modal is not None and modal is not root:modal.destroy()
        app.shutdown()
    startup=time.monotonic()+30
    def exercise():
        try:
            if app.sync_cancel is not None or app.busy or not root.winfo_viewable():
                assert time.monotonic()<startup,'Startup did not reach the idle desktop'
                root.after(100,exercise);return
            assert app._active_chat_id==b and app.entry.get()==draft+'B'
            if mode=='edit':
                assert names()=={a:initial,b:initial}
                blobs={i:store.load_chat(i) for i in (a,b)};times={e.id:e.updated for e in store.entries()}
                rename(a,'취소한 이름',cancel=True);assert names()=={a:initial,b:initial}
                rename(a,custom);assert names()=={a:custom,b:initial}
                assert {i:store.load_chat(i) for i in (a,b)}==blobs and {e.id:e.updated for e in store.entries()}==times
                assert app._active_chat_id==b and store.active_id()==b and app.entry.get()==draft+'B'
                rename(b,custom);assert names()=={a:custom,b:custom}
                show_row(a);app.chat_list_open_button.invoke();assert app._active_chat_id==a and app.entry.get()==draft+'A'
                app.entry.insert('end','수정');show_row(b);app.chat_list_open_button.invoke();assert app._active_chat_id==b
            else:
                assert names()=={a:custom,b:custom};tree=show_row(a);assert tree.set(a,'title')==tree.set(b,'title')==custom
                app.chat_list_open_button.invoke();assert app._active_chat_id==a and app.entry.get()==draft+'A수정' and '질문 A' in app.transcript.get('1.0','end')
            root.tk.call(root.protocol('WM_DELETE_WINDOW'));assert app.closing;finished.append(True)
        except BaseException as exc: fail(exc)
    root.report_callback_exception=lambda kind,value,tb:fail(value)
    root.after(150,exercise)

with patch.object(desktop.App,'__init__',create),patch.object(desktop.App,'start_model',lambda self:None):desktop.run_desktop(resources)
if errors:raise errors[0]
assert finished
print('PASS:',mode,flush=True)
