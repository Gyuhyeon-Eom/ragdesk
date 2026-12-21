"""Exercise signed desktop chat search in disposable, independent native processes."""
import hashlib
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import tkinter as tk
import unicodedata
from unittest.mock import patch

assert os.environ.get('GITHUB_ACTIONS') == 'true'
tmp = Path(os.environ['RUNNER_TEMP']).resolve()
resources = Path.cwd().resolve()
home = (Path(os.environ['RAGDESK_SEARCH_QA_HOME']).resolve() if len(sys.argv) > 1
        else Path(tempfile.mkdtemp(prefix='chat-search-422-', dir=tmp)).resolve())
assert home.is_relative_to(tmp) and home.name.startswith('chat-search-422-')
os.environ.update(HOME=str(home), USERPROFILE=str(home), LOCALAPPDATA=str(home),
                  APPDATA=str(home / 'roaming'), XDG_DATA_HOME=str(home / 'data'),
                  RAGDESK_SEARCH_QA_HOME=str(home))
os.umask(0o077)
sys.path.insert(0, str(resources))
import desktop
import restart_state
import update_bootstrap
import update_trust
from chat_storage import ChatStorage
from conversation import Conversation
from source_text import LinkedText

data = desktop.data_dir()
assert data.resolve().is_relative_to(home)
store = ChatStorage(data / 'chat-storage')
db = data / 'native-index.sqlite3'
duplicate_title = '같은 자동 제목'
title_only = 'ONLYTITLE Straße 🚀'
drafts = {'A': '  임시 원고 A  ', 'B': '  미전송우체통 B 🚲  ', 'C': '보조 메모'}
unsaved_suffix = ' 아직 저장하지 않은 편집'

if len(sys.argv) == 1:
    release = update_bootstrap.load_release(resources)
    assert release['version'] == '4.22'
    target = release['target']
    manifest = update_trust.verify_envelope(
        (tmp / 'ragdesk-update.json').read_bytes(),
        (resources / 'update-public.der').read_bytes())
    assert manifest['version'] == '4.22'
    record = manifest['targets'][target]
    with (tmp / f'local-rag-{target}.zip').open('rb') as archive:
        assert hashlib.file_digest(archive, 'sha256').hexdigest() == record['sha256']
    data.mkdir(parents=True)
    (data / 'folder-prompt-seen').touch()
    update_bootstrap.set_enabled(data / 'app-updates', False)
    store.set_enabled(True)
    ids = []
    for label, title, question, answer in (
            ('A', duplicate_title, '질문 A: 초록단풍 회의',
             '답변 A: 보랏빛기린 ' + unicodedata.normalize('NFD', '한글구름') + ' 𐐀'),
            ('B', duplicate_title, '질문 B: 별빛바다 일정', '답변 B: 평범한 안내'),
            ('C', title_only, '질문 C: 보조 대화', '답변 C: 일반 기록')):
        payload = restart_state.encode(
            db, [('나', LinkedText(question)), ('도우미', LinkedText(answer))],
            Conversation(), drafts[label])
        ids.append(store.save_chat(None, title, payload))
    # A valid but unauthorized synthetic workspace: never grant or visit this path.
    hidden_workspace = [[1, str(home / 'never-granted'), 1, 1, 'synthetic-other-consent']]
    with patch.object(restart_state.native_index, 'restart_workspace', return_value=hidden_workspace):
        payload = restart_state.encode(
            db, [('나', LinkedText('숨김보안표식 초록단풍 별빛바다 보랏빛기린 한글구름 𐐀'))],
            Conversation(), '미전송우체통')
    hidden = store.save_chat(None, '숨김보안표식 ONLYTITLE Straße ' + duplicate_title, payload)
    store.select(ids[1])
    for mode in ('edit', 'reopen'):
        subprocess.run([sys.executable, '-EsBu', __file__, mode, *ids, hidden],
                       cwd=resources, check=True, timeout=150)
    print('PASS: signed v4.22 native chat search on ' + target, flush=True)
    sys.exit(0)

mode, a, b, c, hidden = sys.argv[1:]
assert mode in ('edit', 'reopen')
allowed = {a, b, c}
titles = {a: duplicate_title, b: duplicate_title, c: title_only}
errors = []
finished = []
original_init = desktop.App.__init__


def create(app, root, *args, **kwargs):
    original_init(app, root, *args, **kwargs)

    def await_window(predicate, description, timeout=8):
        deadline = time.monotonic() + timeout
        while True:
            root.update()
            if errors:
                raise errors[0]
            if predicate():
                return
            assert time.monotonic() < deadline, description
            time.sleep(.01)

    def default_order():
        return tuple(row.id for row in store.entries() if row.id in allowed)

    def await_rows(wanted):
        expected = tuple(ident for ident in default_order() if ident in wanted)
        tree = app.chat_list_tree
        await_window(
            lambda: tree.winfo_viewable()
            and tuple(tree.get_children()) == expected
            and '검색 중' not in app.chat_list_status.get(),
            f'Visible search rows did not become {expected}; query={app.chat_list_search_entry.get()!r}')
        assert hidden not in tree.get_children()
        for ident in expected:
            assert tree.bbox(ident), f'Row {ident} is not actually visible'
            assert tree.set(ident, 'title') == titles[ident]
        if not expected:
            assert not tree.selection()
            assert app.chat_list_open_button.instate(['disabled'])
        return tree

    def show_list():
        app.chat_list_button.invoke()
        await_window(lambda: app.chat_list_tree is not None
                     and app.chat_list_tree.winfo_viewable()
                     and app.chat_list_search_entry.winfo_viewable(),
                     'Real chat list and editable search field did not map')
        entry = app.chat_list_search_entry
        assert isinstance(entry, desktop.ttk.Entry)
        assert entry.instate(['!disabled', '!readonly']) and entry.get() == ''
        await_rows(allowed)
        return entry

    def type_query(text):
        entry = app.chat_list_search_entry
        entry.focus_force()
        await_window(lambda: root.focus_get() == entry, 'Search entry did not receive focus')
        entry.selection_range(0, 'end')
        entry.event_generate('<KeyPress-BackSpace>')
        entry.event_generate('<KeyRelease-BackSpace>')
        assert entry.get() == ''
        for char in text:
            keysym = {' ': 'space', '[': 'bracketleft', ']': 'bracketright',
                      '.': 'period', '*': 'asterisk'}.get(char, char)
            if char.isascii():
                entry.event_generate('<KeyPress>', keysym=keysym)
                entry.event_generate('<KeyRelease>', keysym=keysym)
            else:
                # IME commits Unicode text through the real Entry edit command;
                # there is no portable native keycode for Hangul or non-BMP text.
                entry.insert('end', char)
                entry.event_generate('<KeyRelease>')
        assert entry.get() == text

    def unchanged_state():
        return (app._active_chat_id, store.active_id(), app.entry.get(),
                app.transcript.get('1.0', 'end'), store.entries(),
                tuple((ident, store.load_chat(ident)) for ident in sorted(allowed)))

    def test_search_without_mutation():
        show_list()
        before = unchanged_state()
        cases = (
            ('  초록단풍  ', {a}),                 # User question only, outer trim.
            ('보랏빛기린', {a}),                   # Visible assistant answer only.
            ('한글구름', {a}),                     # Decomposed saved Hangul.
            (unicodedata.normalize('NFD', '초록단풍'), {a}),
            ('𐐨', {a}),                           # Non-BMP casefold of saved 𐐀.
            ('onlytitle', {c}),                   # Title only, ASCII casefold.
            ('strasse', {c}),                     # Full Unicode casefold of Straße.
            ('미전송우체통', {b}),                 # Saved unsent draft only.
            ('[.*]', set()),                      # Literal substring, not regex.
            ('존재하지않는검색어', set()),
            ('숨김보안표식', set()),               # No hidden title/body disclosure.
            (duplicate_title, {a, b}),            # Duplicate titles remain distinct.
        )
        for query, wanted in cases:
            type_query(query)
            await_rows(wanted)
            assert unchanged_state() == before, f'Search mutated chat state: {query!r}'
            type_query('')
            await_rows(allowed)
            assert unchanged_state() == before, 'Clearing search mutated chat state'
        type_query('초록단풍')
        type_query('별빛바다')                     # Edit before debounce finishes.
        await_rows({b})
        assert unchanged_state() == before, 'Rapid edit mutated chat state'
        type_query('   ')
        await_rows(allowed)
        assert unchanged_state() == before, 'Whitespace query mutated chat state'
        print('PASS: test_search_without_mutation (' + mode + ')', flush=True)

    def click_row(ident):
        tree = app.chat_list_tree
        tree.see(ident)
        root.update_idletasks()
        x, y, width, height = tree.bbox(ident)
        tree.event_generate('<ButtonPress-1>', x=x + min(width // 2, 30), y=y + height // 2)
        tree.event_generate('<ButtonRelease-1>', x=x + min(width // 2, 30), y=y + height // 2)
        await_window(lambda: tree.selection() == (ident,)
                     and app.chat_list_open_button.instate(['!disabled']),
                     'Clicked chat ID did not become the enabled open target')
        app.chat_list_open_button.invoke()
        await_window(lambda: app._active_chat_id == ident and app.chat_list_tree is None,
                     'Open action did not load the clicked chat ID')
        assert store.active_id() == ident

    def test_open_duplicate_ids():
        type_query('초록단풍')
        await_rows({a})
        click_row(a)
        assert app.entry.get() == drafts['A']
        assert '질문 A: 초록단풍' in app.transcript.get('1.0', 'end')
        assert '질문 B:' not in app.transcript.get('1.0', 'end')
        show_list()
        type_query(duplicate_title)
        tree = await_rows({a, b})
        assert tree.set(a, 'title') == tree.set(b, 'title') == duplicate_title
        click_row(b)
        assert app.entry.get() == drafts['B'] + unsaved_suffix
        assert '질문 B: 별빛바다' in app.transcript.get('1.0', 'end')
        assert '질문 A:' not in app.transcript.get('1.0', 'end')
        print('PASS: test_open_duplicate_ids (' + mode + ')', flush=True)

    def fail(exc):
        if errors:
            return
        errors.append(exc)
        import traceback
        traceback.print_exception(exc)
        modal = root.grab_current()
        if modal is not None and modal is not root:
            modal.destroy()
        app.shutdown()

    startup = time.monotonic() + 30

    def exercise():
        try:
            if app.sync_cancel is not None or app.busy or not root.winfo_viewable():
                assert time.monotonic() < startup, 'Startup did not reach the idle desktop'
                root.after(100, exercise)
                return
            assert app._active_chat_id == store.active_id() == b
            assert {row.id: row.title for row in store.entries() if row.id in allowed} == titles
            if mode == 'edit':
                assert app.entry.get() == drafts['B']
                app.entry.insert('end', unsaved_suffix)
            else:
                assert app.entry.get() == drafts['B'] + unsaved_suffix
                assert '질문 B: 별빛바다' in app.transcript.get('1.0', 'end')
                print('PASS: test_independent_reopen', flush=True)
            test_search_without_mutation()
            test_open_duplicate_ids()
            root.tk.call(root.protocol('WM_DELETE_WINDOW'))
            assert app.closing
            finished.append(True)
        except BaseException as exc:
            fail(exc)

    root.report_callback_exception = lambda kind, value, tb: fail(value)
    root.after(150, exercise)


with patch.object(desktop.App, '__init__', create), \
        patch.object(desktop.App, 'start_model', lambda self: None), \
        patch.object(socket.socket, 'connect', side_effect=AssertionError('Native QA must not connect')), \
        patch.object(socket.socket, 'connect_ex', side_effect=AssertionError('Native QA must not connect')):
    desktop.run_desktop(resources)
if errors:
    raise errors[0]
assert finished
print('PASS:', mode, flush=True)
