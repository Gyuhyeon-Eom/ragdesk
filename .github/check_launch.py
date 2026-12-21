"""Exercise the system opener, not a direct invocation of desktop.py. CI only."""
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import subprocess
import sys

assert os.environ.get('GITHUB_ACTIONS') == 'true'
app, home = map(Path, sys.argv[1:])
assert home.resolve().is_relative_to(Path(os.environ['RUNNER_TEMP']).resolve())
release = json.loads((app / 'Contents/Resources/client-release.json').read_text())
entry = home / (release['version'] + '-' + {'macos-arm64':'a', 'macos-x86_64':'x'}[release['target']]); entry.mkdir(mode=0o700)
# The genuine update readiness callback only acknowledges a versioned bundle.
# Rename inside the runner; the contents and their signature remain unchanged.
target = entry / app.name
app.rename(target)
errors = home / 'launcher.stderr'
token = secrets.token_hex(32)
try:
    with socket.socket() as listener:
        listener.bind(('127.0.0.1',0)); listener.listen(1); listener.settimeout(60)
        ready=json.dumps({'port':listener.getsockname()[1],'token':token})
        subprocess.run(['/usr/bin/open','-n','-g','--stderr',str(errors),
                        '--env','HOME='+str(home),'--env','CFFIXED_USER_HOME='+str(home),
                        '--env','RAGDESK_UPDATE_READY='+ready,str(target)],check=True,timeout=60)
        connection,_=listener.accept()
        with connection,connection.makefile('rb') as stream:
            connection.settimeout(5); assert stream.readline(66)==token.encode()+b'\n'
    print('PASS: system opener launched the untouched signed executable; native Tk mainloop acknowledged readiness',flush=True)
finally:
    if errors.exists():print(errors.read_text(errors='replace')[-3000:])
    lease=entry/'l'
    if lease.exists():
        holders=subprocess.run(['/usr/sbin/lsof','-t','--',str(lease)],capture_output=True,text=True)
        for pid in holders.stdout.split():
            if pid.isdecimal():os.kill(int(pid),signal.SIGTERM)
    target.rename(app)
