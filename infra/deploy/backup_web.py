"""Write a private daily PostgreSQL/texture archive on CT115."""

from datetime import datetime, timedelta, timezone
import json
import os
import re
import uuid

from migration_web import (BACKUP_ROOT, TARGET_CATALOG, TARGET_CONTAINER, TARGET_DATABASE, capture, digest_stream,
                           load_archive, require_private, secure_root, utcstamp)


RETENTION = timedelta(days=14)
FILES = ('data.dump', 'textures.tar', 'manifest.json')
DAILY_NAME = re.compile(r'daily-(\d{8}T\d{6}Z)-[0-9a-f]{8}')


def sync_directory(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def prune(now):
    removed = 0
    for archive in BACKUP_ROOT.iterdir():
        match = DAILY_NAME.fullmatch(archive.name)
        if not match:
            continue
        created = datetime.strptime(match[1], '%Y%m%dT%H%M%SZ').replace(tzinfo=timezone.utc)
        if now - created < RETENTION:
            continue
        require_private(archive, directory=True)
        if {entry.name for entry in archive.iterdir()} != set(FILES):
            raise RuntimeError('An expired archive has unexpected files')
        load_archive(archive)
        for name in FILES:
            (archive / name).unlink()
        archive.rmdir()
        removed += 1
    return removed


def backup():
    os.umask(0o077)
    secure_root()
    archive = BACKUP_ROOT / ('daily-' + utcstamp() + '-' + uuid.uuid4().hex[:8])
    staging = archive.with_name('.' + archive.name + '.staging')
    staging.mkdir(mode=0o700)

    def save(name, source):
        with (staging / name).open('xb') as destination:
            recorded = digest_stream(source, destination)
            destination.flush()
            os.fsync(destination.fileno())
            return recorded

    try:
        manifest = capture(TARGET_CONTAINER, TARGET_DATABASE, TARGET_CATALOG, save)
        load_archive(staging)
        sync_directory(staging)
        staging.rename(archive)
        sync_directory(BACKUP_ROOT)
    except BaseException:
        if staging.exists():
            for name in FILES:
                (staging / name).unlink(missing_ok=True)
            staging.rmdir()
        raise
    print(json.dumps({'archive': str(archive), 'tables': manifest['snapshot']['tables'],
                      'textures': len(manifest['textures']), 'pruned': prune(datetime.now(timezone.utc))}))


if __name__ == '__main__':
    backup()
