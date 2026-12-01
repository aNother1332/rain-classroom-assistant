#!/bin/sh
set -eu
cd /opt/rain-backend/deploy/ecs
docker compose exec -T backend python3 - <<'PY'
import datetime
import os
from pathlib import Path
import sqlite3

os.umask(0o077)
root = Path('/app/data')
directory = root / 'backups'
directory.mkdir(mode=0o700, exist_ok=True)
name = 'rain-' + datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '.sqlite'
target = directory / name
# SQLite's backup API includes a consistent snapshot of the live WAL database.
with sqlite3.connect('file:/app/data/rain.sqlite?mode=ro', uri=True) as source:
    with sqlite3.connect(target) as output:
        source.backup(output)
        if output.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
            raise RuntimeError('Backup integrity check failed')
print('Verified SQLite backup:', name, target.stat().st_size, 'bytes')
PY
