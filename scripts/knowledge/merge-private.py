"""Install one verified project into a running service without replacing its database.

Usage: python3 merge-private.py STAGED_DIRECTORY SERVICE_STATE SOURCE
Supply an offline SQLite project containing one private library and its read
token. A project must be new. Back up the destination before running.
"""
from pathlib import Path
import hashlib
import os
import re
import sqlite3
import sys


def install(staged, home, source):
    if not re.fullmatch('[a-z0-9][a-z0-9_-]{0,63}', source):
        raise ValueError('Invalid source')
    main = home / 'knowledge.sqlite'
    db = sqlite3.connect(main.as_uri() + '?mode=rw', uri=True, timeout=20)
    target = home / 'tokens' / source
    token = (staged / 'tokens' / source).read_bytes()
    if not re.fullmatch(rb'[a-zA-Z0-9_-]{43}\n?', token):
        raise ValueError('Invalid staged reader')
    created = False
    try:
        db.execute('PRAGMA foreign_keys=ON')
        if any(p.stat().st_size for p in staged.glob('knowledge.sqlite-wal')):
            raise ValueError('Staging database must be checkpointed and closed')
        db.execute('ATTACH ? AS incoming', ((staged / 'knowledge.sqlite').as_uri() + '?mode=ro&immutable=1',))
        if db.execute('PRAGMA incoming.integrity_check').fetchone() != ('ok',) or db.execute('PRAGMA incoming.foreign_key_check').fetchall():
            raise ValueError('Invalid staging database')
        db.execute('BEGIN IMMEDIATE')
        if db.execute('SELECT source,private FROM incoming.library_ids').fetchall() != [(source, 1)]:
            raise ValueError('Expected exactly one private library')
        if db.execute('SELECT 1 FROM main.library_ids WHERE source=?', (source,)).fetchone():
            raise ValueError('Target already exists')
        for table in ('members', 'releases'):
            if db.execute(f'SELECT DISTINCT source FROM incoming.{table}').fetchall() != [(source,)]:
                raise ValueError('Unexpected origin')
        if db.execute('SELECT count(*) FROM incoming.proposals').fetchone()[0] or not db.execute(
                "SELECT 1 FROM incoming.members WHERE role='admin' AND tokenHash IS NOT NULL").fetchone():
            raise ValueError('Expected a new project with its own administrator')
        for digest, body in db.execute('SELECT hash, body FROM incoming.blobs'):
            if hashlib.sha256(body).hexdigest() != digest:
                raise ValueError('Invalid content')
        db.execute('INSERT OR IGNORE INTO main.blobs SELECT * FROM incoming.blobs')
        if db.execute('SELECT * FROM incoming.blobs EXCEPT SELECT * FROM main.blobs LIMIT 1').fetchone():
            raise ValueError('Content collision')
        for table in ('library_ids', 'releases', 'files', 'release_ids', 'members'):
            columns = [c[1] for c in db.execute(f'PRAGMA main.table_info({table})')]
            if columns != [c[1] for c in db.execute(f'PRAGMA incoming.table_info({table})')]:
                raise ValueError('Schema mismatch')
            db.execute(f'INSERT INTO main.{table} SELECT * FROM incoming.{table}')
            if db.execute(f'SELECT * FROM incoming.{table} EXCEPT SELECT * FROM main.{table} LIMIT 1').fetchone():
                raise ValueError('Incomplete import')
        if db.execute('PRAGMA main.foreign_key_check').fetchall():
            raise ValueError('Foreign key check failed')
        owner = main.stat()
        with target.open('xb') as handle:
            created = True
            os.fchmod(handle.fileno(), 0o600)
            os.fchown(handle.fileno(), owner.st_uid, owner.st_gid)
            handle.write(token)
            handle.flush()
            os.fsync(handle.fileno())
        db.commit()
    except Exception:
        db.rollback()
        if created:
            target.unlink()
        raise
    finally:
        db.close()


if __name__ == '__main__':
    os.umask(0o077)
    install(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), sys.argv[3])
