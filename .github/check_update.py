"""Signed v4.20: real Tk controls, isolated processes, and a framed v4.19 fixture."""
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import time
from unittest.mock import patch

assert os.environ.get('GITHUB_ACTIONS') == 'true'
tmp = Path(os.environ['RUNNER_TEMP']).resolve()
profile = sys.argv[2] if len(sys.argv) > 2 else 'fresh'
assert profile in ('fresh', 'legacy')
home = tmp / 'isolated-chat-home' / profile
os.environ.update(HOME=str(home), USERPROFILE=str(home), LOCALAPPDATA=str(home),
                  APPDATA=str(home / 'roaming'), XDG_DATA_HOME=str(home / 'data'))
os.umask(0o077)
resources = Path.cwd().resolve()
sys.path.insert(0, str(resources))
import desktop, native_index, restart_state, update_bootstrap, update_trust
from chat_storage import ChatStorage
from conversation import Conversation
from source_text import LinkedText, search_result

directory = desktop.data_dir()
assert directory.resolve().is_relative_to(home)
db = directory / 'native-index.sqlite3'
store = ChatStorage(directory / 'chat-storage')
folder = home / '문서'
expectations = home / 'qa-expectations.json'
A = {'question': 'A 지난 회의는 몇 시였지? 𐐀',
     'followup': '그럼 회의 장소는 어디였지? 👩‍💻',
     'draft': '   👩‍💻 A 다음 질문 𐐀   ',
     'file': '회의𐐀.txt', 'term': '회의시간',
     'source': '회의시간은 오전 열시이고 장소는 서울 회의실입니다. 𐐀 👩‍💻'}
B = {'question': 'B 별도 예산은 얼마였지? 🛰',
     'followup': '그럼 예산 담당자는 누구였지? 🧑‍🚀',
     'draft': '  🛰 B 예산 질문 𐐷  ',
     'file': '예산𐐷.txt', 'term': '예산금액',
     'source': '예산금액은 삼백만원이고 담당자는 김예산입니다. 𐐷 🛰'}
EDIT = '그리고 A 후속 일정도 확인해 줘 𐐀'
EDIT_DRAFT = '   수정한 A 질문 👩‍💻 𐐀   '


def unexpected(*args, **kwargs):
    raise AssertionError('Unexpected modal, network, clipboard, or inference operation')


def fixture_messages(spec):
    result = search_result(native_index.search(db, spec['term'], with_refs=True))
    assert result.links and spec['source'] in result.text
    return [('나', LinkedText(spec['question'])), ('원문 검색 결과', result),
            ('나', LinkedText(spec['followup'])), ('원문 검색 결과', result)]


def fixture_conversation(spec):
    chat = Conversation()
    chat.roots = tuple(native_index.folders(db))
    chat.remember(spec['followup'], '답변', [spec['file']])
    chat.topic = spec['question']
    return chat


if len(sys.argv) == 1:
    release = update_bootstrap.load_release(resources)
    assert release['version'] == '4.20'
    manifest = update_trust.verify_envelope(
        (tmp / 'ragdesk-update.json').read_bytes(),
        (resources / 'update-public.der').read_bytes())
    assert manifest['version'] == release['version']
    record = manifest['targets'][release['target']]
    with (tmp / f"local-rag-{release['target']}.zip").open('rb') as stream:
        assert hashlib.file_digest(stream, 'sha256').hexdigest() == record['sha256']
    print('PASS: v4.20 package hash matches its public-key-verified release manifest', flush=True)
    for scenario in ('fresh', 'legacy'):
        steps = ('seed', 'create-a' if scenario == 'fresh' else 'migrated-a',
                 'create-b', 'switch', 'delete', 'opt-out', 'after-opt-out')
        for step in steps:
            subprocess.run([sys.executable, '-EsBu', __file__, step, scenario],
                           cwd=resources, check=True, timeout=90)
    print('PASS: signed native v4.20 collection, independent reopen, v4.19 migration, '
          'renewed consent, deletion and opt-out on ' + release['target'], flush=True)
    sys.exit(0)

step = sys.argv[1]
if step == 'seed':
    directory.mkdir(parents=True)
    (directory / 'folder-prompt-seen').touch()
    update_bootstrap.set_enabled(directory / 'app-updates', False)
    folder.mkdir()
    for spec in (A, B):
        (folder / spec['file']).write_text(spec['source'], encoding='utf-8')
    native_index.add_folder(db, folder)
    expectations.write_text('{}', encoding='utf-8')
    if profile == 'legacy':
        # v4.19's fixed session framing, not the v4.20 writer/migration API.
        # The payload is the published version-1 restart codec with a real grant
        # and indexed citations, decoded before any collection reader touches it.
        payload = restart_state.encode(db, fixture_messages(A), fixture_conversation(A), A['draft'])
        assert json.loads(payload)['version'] == 1
        messages, chat, draft = restart_state.decode(db, payload)
        assert draft == A['draft'] and tuple(chat.turns) == (A['followup'],)
        assert chat.focus == A['file'] and chat.topic == A['question']
        assert messages[1][1].links and A['source'] in messages[1][1].text
        assert len(payload) <= 8 * 1024 * 1024 - 13
        storage_dir = directory / 'chat-storage'
        storage_dir.mkdir(mode=0o700)
        with (storage_dir / 'session').open('xb') as stream:
            stream.write(struct.pack('>8sBI', b'RAGCHAT\x01', 1, len(payload)))
            stream.write(payload)
        (home / 'legacy-payload.sha256').write_text(hashlib.sha256(payload).hexdigest(), encoding='ascii')
        print('PASS: validated v4.19 framed version-1 snapshot with granted synthetic source', flush=True)
    else:
        print('PASS: empty private runner profile with synthetic granted documents', flush=True)
    sys.exit(0)

state = json.loads(expectations.read_text(encoding='utf-8'))
errors, closed, prompts = [], [], []
app_init = desktop.App.__init__


def choose(kind, *args, **kwargs):
    assert prompts, f'Unexpected {kind} consent/confirmation: {args!r}'
    expected_kind, answer = prompts.pop(0)
    assert kind == expected_kind
    assert kwargs.get('default') == (desktop.messagebox.NO if kind == 'yesno' else desktop.messagebox.CANCEL)
    return answer


def click(widget):
    # Flush layout only. Draining the entire event loop from a callback also
    # runs unrelated model/index timers on the disposable runner.
    widget.update_idletasks()
    assert widget.winfo_viewable(), 'Required native control is not visible'
    if isinstance(widget, desktop.ttk.Widget):
        assert not widget.instate(['disabled']), 'Required native control is disabled'
    else:
        assert str(widget.cget('state')) != 'disabled', 'Required native control is disabled'
    widget.invoke()


def assert_chat(app, spec, *, edited=False):
    other = B if spec is A else A
    text = app.transcript.get('1.0', 'end')
    assert text.count(spec['question']) == 1 and text.count(spec['followup']) == 1
    assert spec['source'] in text
    assert other['question'] not in text and other['followup'] not in text
    assert other['source'] not in text and other['draft'] not in text
    assert app.entry.get() == (EDIT_DRAFT if edited else spec['draft'])
    assert app.entry.get() != other['draft']
    assert tuple(app.chat.turns) == (EDIT if edited else spec['followup'],)
    assert app.chat.topic == spec['question'] and app.chat.focus == spec['file']
    assert app.chat.roots == tuple(native_index.folders(db))
    assert (EDIT in text) == edited
    assert app._source_links, 'Restored transcript lost its clickable source links'
    for anchor in app._source_links.values():
        view = native_index.read_source_position(db, anchor)
        assert spec['source'] in view.text[view.start:view.end]
        assert other['source'] not in view.text


def assert_blank(app):
    text = app.transcript.get('1.0', 'end')
    assert not app.entry.get() and not app.chat.turns and app._active_chat_id is None
    assert not app._source_links
    for spec in (A, B):
        assert spec['question'] not in text and spec['source'] not in text


def populate(app, spec):
    for speaker, value in fixture_messages(spec):
        app.append(speaker, value)
    app.chat.roots = tuple(native_index.folders(db))
    app.chat.remember(spec['followup'], '답변', [spec['file']])
    app.chat.topic = spec['question']
    app.entry.insert(0, spec['draft'])
    assert_chat(app, spec)


def show_list(app, expected_ids):
    click(app.chat_list_button)
    tree = app.chat_list_tree
    # Transient windows on Windows map on a native window-message turn, not
    # necessarily during update_idletasks(). Wait for the real mapped table.
    until = time.monotonic() + 5
    while not (app.chat_list_window.winfo_viewable() and tree.winfo_viewable()):
        if time.monotonic() >= until:
            raise AssertionError('Conversation list failed to map')
        app.root.update()
        time.sleep(.01)
    assert tuple(tree.cget('columns')) == ('title', 'updated')
    assert set(tree.get_children()) == set(expected_ids)
    titles = [str(tree.set(identifier, 'title')) for identifier in expected_ids]
    assert all(titles) and len(set(titles)) == len(titles)
    assert all(tree.set(identifier, 'updated') for identifier in expected_ids)
    entries = {entry.id: entry for entry in store.entries()}
    assert set(entries) == set(expected_ids)
    for identifier in expected_ids:
        assert tree.set(identifier, 'title') == entries[identifier].title
    return tree


def open_row(app, identifier, *, doubleclick=False):
    tree = app.chat_list_tree
    tree.selection_set(identifier)
    tree.focus(identifier)
    tree.see(identifier)
    tree.update_idletasks()
    tree.event_generate('<<TreeviewSelect>>', when='now')
    if doubleclick:
        x, y, width, height = tree.bbox(identifier)
        assert width > 0 and height > 0
        # Tk disallows event_generate('<Double-Button-1>'); dispatch a real
        # timed press/release/press sequence through the mapped row instead.
        for event, timestamp in (('<ButtonPress-1>', 1000), ('<ButtonRelease-1>', 1010),
                                 ('<ButtonPress-1>', 1100)):
            tree.event_generate(event, x=x + width // 2, y=y + height // 2, time=timestamp)
    else:
        click(app.chat_list_open_button)
    app.root.update_idletasks()
    assert app._active_chat_id == identifier
    assert store.active_id() == identifier
    assert app.chat_list_window is None


def close_list(app):
    window = app.chat_list_window
    window.tk.call(window.protocol('WM_DELETE_WINDOW'))
    assert app.chat_list_window is None


def create(self, win, *args, **kwargs):
    app_init(self, win, *args, **kwargs)
    deadline = time.monotonic() + 45

    def fail(exc):
        errors.append(exc)
        # Neutral quit would re-enter normal-close consent. Use teardown so
        # the update worker is actually stopped before run_desktop joins it.
        import traceback as diagnostics
        diagnostics.print_exception(exc)
        self.shutdown()

    def exercise():
        try:
            if self.sync_cancel is not None or self.busy:
                assert time.monotonic() < deadline, 'Native startup did not become idle'
                win.after(100, exercise)
                return
            assert win.winfo_viewable(), 'Native desktop never mapped'
            if step == 'create-a':
                assert_blank(self)
                assert store.preference() is None and not store.entries()
                populate(self, A)
                prompts.append(('yesnocancel', True))
            elif step == 'migrated-a':
                assert_chat(self, A)
                entry, = store.entries()
                assert self._active_chat_id == entry.id == store.active_id()
                state['a'] = entry.id
                assert store.preference() is True and store.expansion_allowed() is False
                assert hashlib.sha256(store.load_chat(entry.id)).hexdigest() == (home / 'legacy-payload.sha256').read_text(encoding='ascii')
                show_list(self, [entry.id])
                open_row(self, entry.id)
                print('PASS: migrated v4.19 A is visible before a second conversation; expanded consent is not inherited', flush=True)
            elif step == 'create-b':
                assert_chat(self, A)
                assert self._active_chat_id == state['a']
                click(self.new_chat_button)
                assert_blank(self)
                assert {entry.id for entry in store.entries()} == {state['a']}
                populate(self, B)
                if profile == 'legacy':
                    assert store.expansion_allowed() is False
                    tree = show_list(self, [state['a']])
                    tree.selection_set(state['a'])
                    tree.event_generate('<<TreeviewSelect>>', when='now')
                    prompts.append(('yesno', False))
                    click(self.chat_list_open_button)
                    assert not prompts and self._active_chat_id is None
                    assert_chat(self, B)
                    assert store.expansion_allowed() is False
                    assert {entry.id for entry in store.entries()} == {state['a']}
                    prompts.append(('yesno', True))
                    open_row(self, state['a'])
                    assert not prompts and store.expansion_allowed() is True
                    assert_chat(self, A)
                    state['b'], = set(entry.id for entry in store.entries()) - {state['a']}
                    show_list(self, [state['a'], state['b']])
                    open_row(self, state['b'])
                    assert_chat(self, B)
                    print('PASS: declining expanded consent preserves unsaved B; accepting saves B without replacing migrated A', flush=True)
            elif step == 'switch':
                assert_chat(self, B)
                assert self._active_chat_id == state['b']
                show_list(self, [state['a'], state['b']])
                open_row(self, state['a'])
                assert_chat(self, A)
                self.append('나', EDIT)
                self.chat.remember(EDIT, '답변', [A['file']])
                self.entry.delete(0, 'end')
                self.entry.insert(0, EDIT_DRAFT)
                assert_chat(self, A, edited=True)
                show_list(self, [state['a'], state['b']])
                open_row(self, state['b'], doubleclick=True)
                assert_chat(self, B)
                print('PASS: visible list button opens A without B leakage; native row double-click saves edited A and restores B', flush=True)
            elif step == 'delete':
                assert_chat(self, B)
                show_list(self, [state['a'], state['b']])
                open_row(self, state['a'])
                assert_chat(self, A, edited=True)
                show_list(self, [state['a'], state['b']])
                open_row(self, state['b'])
                survivor = store.load_chat(state['b'])
                tree = show_list(self, [state['a'], state['b']])
                tree.selection_set(state['a'])
                tree.event_generate('<<TreeviewSelect>>', when='now')
                prompts.append(('yesno', False))
                click(self.chat_list_delete_button)
                assert set(tree.get_children()) == {state['a'], state['b']}
                assert {entry.id for entry in store.entries()} == {state['a'], state['b']}
                prompts.append(('yesno', True))
                click(self.chat_list_delete_button)
                assert set(tree.get_children()) == {state['b']}
                assert {entry.id for entry in store.entries()} == {state['b']}
                assert store.load_chat(state['b']) == survivor
                assert_chat(self, B)
                open_row(self, state['b'])
                print('PASS: independent reopen preserves both IDs and A edit; delete cancellation is safe and confirmed A deletion preserves B', flush=True)
            elif step == 'opt-out':
                assert_chat(self, B)
                assert self._active_chat_id == state['b']
                show_list(self, [state['b']])
                open_row(self, state['b'])
                payload_paths = [path for path in (directory / 'chat-storage').iterdir()
                                 if path.is_file() and path.name not in ('session', 'lock')]
                assert payload_paths, 'No durable conversation payload found before purge'
                click(self.chat_storage_button)
                assert store.preference() is False and not store.entries() and store.active_id() is None
                assert all(not path.exists() for path in payload_paths)
                show_list(self, [])
                close_list(self)
                print('PASS: opt-out removes every collection payload and empties the visible saved list', flush=True)
            elif step == 'after-opt-out':
                assert_blank(self)
                assert store.preference() is False and not store.entries() and store.active_id() is None
                show_list(self, [])
                close_list(self)
                for path in (directory / 'chat-storage').iterdir():
                    if path.is_file():
                        data = path.read_bytes()
                        for spec in (A, B):
                            assert spec['question'].encode('utf-8') not in data
                            assert spec['draft'].encode('utf-8') not in data
                print('PASS: independent reopen after opt-out restores neither deleted chats nor the legacy fixed record', flush=True)
            else:
                raise AssertionError('Unknown native acceptance step: ' + step)
            win.tk.call(win.protocol('WM_DELETE_WINDOW'))
            assert self.closing and not prompts
            closed.append(True)
        except BaseException as exc:
            fail(exc)

    win.report_callback_exception = lambda kind, value, traceback: fail(value)
    win.after(150, exercise)
    win.after(55000, lambda: fail(AssertionError('Native GUI acceptance deadline exceeded')))


with ExitStack() as patches:
    patches.enter_context(patch.object(desktop.App, '__init__', create))
    patches.enter_context(patch.object(desktop.App, 'start_model', lambda self: None))
    patches.enter_context(patch.object(desktop.App, 'query', unexpected))
    patches.enter_context(patch.object(desktop.messagebox, 'askyesnocancel', lambda *a, **k: choose('yesnocancel', *a, **k)))
    patches.enter_context(patch.object(desktop.messagebox, 'askyesno', lambda *a, **k: choose('yesno', *a, **k)))
    patches.enter_context(patch.object(desktop.messagebox, 'showerror', unexpected))
    patches.enter_context(patch.object(socket.socket, 'connect', unexpected))
    patches.enter_context(patch.object(socket.socket, 'connect_ex', unexpected))
    patches.enter_context(patch.object(socket, 'getaddrinfo', unexpected))
    for method in ('clipboard_get', 'clipboard_clear', 'clipboard_append'):
        patches.enter_context(patch.object(desktop.tk.Misc, method, unexpected))
    desktop.run_desktop(resources)
if errors:
    raise errors[0]
assert closed and not prompts
if step == 'create-a':
    entry, = store.entries()
    state['a'] = entry.id
    assert store.active_id() == entry.id and store.expansion_allowed() is True
elif step == 'create-b':
    state['b'], = set(entry.id for entry in store.entries()) - {state['a']}
    assert state['a'] != state['b'] and store.active_id() == state['b']
if step in ('opt-out', 'after-opt-out'):
    assert store.preference() is False and not store.entries()
expectations.write_text(json.dumps(state), encoding='utf-8')
print(f'PASS: {profile}/{step} completed through ordinary native window close', flush=True)
