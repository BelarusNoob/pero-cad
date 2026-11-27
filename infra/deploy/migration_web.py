"""Capture, transfer and verify the web archive without copying sessions or credentials."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shlex
import stat
import subprocess
import tarfile
import uuid

from migration_schema import TARGET_CONTAINER, TARGET_DATABASE, on_target, sql_literal, target_database

BACKUP_ROOT_NAME = '/var/backups/pero-cad'
BACKUP_ROOT = Path(BACKUP_ROOT_NAME)
TARGET_CATALOG = Path('/opt/pero-cad/textures')
PRIMARY = ('web_projects', 'web_turns', 'web_attachments', 'web_revisions')
RECEIPTS = 'web_model_receipts'
DIMENSION_REVIEWS = 'web_dimension_reviews'
DIMENSION_PROVENANCE = 'web_revision_dimension_reviews'
DIMENSIONS = (DIMENSION_REVIEWS, DIMENSION_PROVENANCE)
CHECKPOINTS = 'web_turn_checkpoints'
OPTIONAL = (RECEIPTS, *DIMENSIONS, CHECKPOINTS)
RECEIPT_TELEMETRY = ('operation', 'duration_ms', 'prompt_tokens', 'completion_tokens', 'reasoning_tokens', 'cached_tokens')
RECEIPT_DIAGNOSTICS = ('reasoning_effort', 'attempted_operation', 'rejection_kind', 'schema_path')
RECEIPT_BEFORE_TELEMETRY = 'pre-009'
RECEIPT_WITH_TELEMETRY = '009'
RECEIPT_WITH_DIAGNOSTICS = '012'
RECEIPT_PROJECTIONS = {
    RECEIPT_BEFORE_TELEMETRY: (),
    RECEIPT_WITH_TELEMETRY: RECEIPT_TELEMETRY,
    RECEIPT_WITH_DIAGNOSTICS: RECEIPT_TELEMETRY + RECEIPT_DIAGNOSTICS,
}
MAX_TEXTURE = 8 * 1024 * 1024
BLOCK = 1024 * 1024

TABLE_FIELDS = {
    'web_projects': 'to_jsonb(t)',
    'web_turns': 'to_jsonb(t)',
    RECEIPTS: 'to_jsonb(t)',
    DIMENSION_REVIEWS: 'to_jsonb(t)',
    DIMENSION_PROVENANCE: 'to_jsonb(t)',
    CHECKPOINTS: 'to_jsonb(t)',
    'web_attachments': "jsonb_build_array(t.id,t.turn_id,t.position,t.name,t.mime_type,encode(sha256(t.bytes),'hex'))",
    'web_revisions': """jsonb_build_array(t.id,t.project_id,t.turn_id,t.number,t.spec,t.scene,t.estimate,t.preview_version,t.created_at,
                      encode(sha256(t.glb),'hex'),encode(sha256(t.b3d),'hex'))""",
}


def utcstamp():
    return datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')


def require_private(path, directory=False):
    info = path.lstat()
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if not expected(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise RuntimeError('Archive access permissions are unsafe')


def pg(container, database, tool, *options):
    return ('docker', 'exec', '-i', container, tool, *options, '-U', 'pero', '-d', database)


def sql(container, database, statement):
    result = subprocess.run(pg(container, database, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1'),
                            input=statement.encode('utf-8'), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if result.returncode:
        raise RuntimeError(f'PostgreSQL verification failed (exit {result.returncode})')
    return result.stdout.decode('utf-8').strip()


@contextmanager
def session(container, database):
    proc = subprocess.Popen(pg(container, database, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1'),
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        yield proc
    finally:
        proc.stdin.close()
        proc.stdout.close()
        if proc.wait() != 0:
            raise RuntimeError('PostgreSQL session rejected the operation')


def send(proc, command):
    proc.stdin.write(command.encode('utf-8') + b'\n')
    proc.stdin.flush()


def tagged(proc, tag):
    prefix = (tag + '=').encode('utf-8')
    for line in proc.stdout:
        if line.startswith(prefix):
            return json.loads(line[len(prefix):])
    raise RuntimeError('PostgreSQL did not provide the expected result')


def artifact_check(revision_id, sha256):
    if revision_id is None and sha256 is None:
        return None
    if not isinstance(revision_id, str) or not re.fullmatch(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', revision_id):
        raise ValueError('The control artifact requires a revision UUID')
    if not isinstance(sha256, str) or not re.fullmatch(r'[0-9a-fA-F]{64}', sha256):
        raise ValueError('The control artifact requires a SHA-256 digest')
    return str(uuid.UUID(revision_id)), sha256.lower()


def table_fingerprint(table, payload):
    key = "t.id::text || ':' || t.version::text" if table == DIMENSION_REVIEWS else 't.id::text'
    order = 't.id,t.version' if table == DIMENSION_REVIEWS else 't.id'
    return f"""(SELECT jsonb_build_object('count',count(*),'sha256',
              encode(sha256(convert_to(coalesce(string_agg({key} || '|' ||
                encode(sha256(convert_to(({payload})::text,'UTF8')),'hex'),E'\\n' ORDER BY {order}),''),'UTF8')),'hex'))
              FROM public.{table} t)"""


def receipt_columns_sql(fields):
    return 'ARRAY[' + ','.join(sql_literal(field) for field in fields) + ']::text[]'


def receipt_projection(source):
    send(source, f"""
SELECT 'PERO_RECEIPT_COLUMNS=' || to_jsonb(ARRAY(
  SELECT attname::text FROM pg_catalog.pg_attribute
  WHERE attrelid=to_regclass('public.{RECEIPTS}') AND attnum>0 AND NOT attisdropped
    AND attname::text=ANY({receipt_columns_sql(RECEIPT_PROJECTIONS[RECEIPT_WITH_DIAGNOSTICS])})
))::text;
""")
    found = set(tagged(source, 'PERO_RECEIPT_COLUMNS'))
    for projection, fields in RECEIPT_PROJECTIONS.items():
        if found == set(fields):
            return projection
    raise RuntimeError('The receipt table has an incomplete telemetry schema')


def matching_snapshot(destination, actual, expected, projection, target_projection):
    expected_receipts = expected['tables'].get(RECEIPTS)
    if actual == expected and (projection is None or projection == target_projection or not expected_receipts['count']):
        return actual
    actual_receipts = actual['tables'].get(RECEIPTS)
    if (expected_receipts is None or actual_receipts is None or
            actual_receipts['count'] != expected_receipts['count']):
        return None
    projected = {**actual, 'tables': {**actual['tables'], RECEIPTS: expected_receipts}}
    if projected != expected:
        return None
    archive_columns = RECEIPT_PROJECTIONS[projection or RECEIPT_BEFORE_TELEMETRY]
    added = tuple(field for field in RECEIPT_PROJECTIONS[target_projection] if field not in archive_columns)
    if not added:
        return None
    fields = ' OR '.join(f't.{field} IS NOT NULL' for field in added)
    payload = f"({TABLE_FIELDS[RECEIPTS]}) - {receipt_columns_sql(added)}"
    send(destination, f"""
SELECT 'PERO_LEGACY_RECEIPTS=' || jsonb_build_object(
 'allTelemetryNull', NOT EXISTS (SELECT 1 FROM public.{RECEIPTS} t WHERE {fields}),
 'fingerprint', {table_fingerprint(RECEIPTS, payload)}
)::text;
""")
    legacy = tagged(destination, 'PERO_LEGACY_RECEIPTS')
    return projected if legacy['allTelemetryNull'] is True and legacy['fingerprint'] == expected_receipts else None


def manifest_query(tables, artifact_id=None):
    values = []
    for table in tables:
        values.extend((sql_literal(table), table_fingerprint(table, TABLE_FIELDS[table])))
    artifact = 'NULL::jsonb'
    if artifact_id is not None:
        artifact = f"""(SELECT jsonb_build_object('id',id,'projectId',project_id,'number',number,'bytes',octet_length(b3d),
                                      'sha256',encode(sha256(b3d),'hex'))
                        FROM public.web_revisions WHERE id={sql_literal(artifact_id)}::uuid)"""
    return f"""SET LOCAL TIME ZONE 'UTC';
SELECT 'PERO_MANIFEST=' || jsonb_build_object(
 'tables',jsonb_build_object({','.join(values)}),
 'unfinished',(SELECT count(*) FROM public.web_turns WHERE status IN ('queued','running') OR lease_token IS NOT NULL OR lease_until IS NOT NULL),
 'artifact',{artifact}
)::text;
"""


def archive_tables(names):
    present = set(names)
    tables = tuple(table for table in (*PRIMARY, *OPTIONAL) if table in present)
    if set(tables) != present or not set(PRIMARY).issubset(present):
        raise RuntimeError('The archive has an unexpected table scope')
    if bool(DIMENSION_REVIEWS in present) != bool(DIMENSION_PROVENANCE in present):
        raise RuntimeError('The dimension review schema is incomplete')
    return tables


def present_tables(connection):
    selection = ','.join(f"{sql_literal(table)},to_regclass('public.{table}') IS NOT NULL" for table in OPTIONAL)
    send(connection, f"SELECT 'PERO_RELATIONS=' || jsonb_build_object({selection})::text;")
    optional = tagged(connection, 'PERO_RELATIONS')
    return archive_tables((*PRIMARY, *(table for table in OPTIONAL if optional[table])))


def digest_stream(source, destination=None):
    digest, size = hashlib.sha256(), 0
    for chunk in iter(lambda: source.read(BLOCK), b''):
        if destination is not None:
            destination.write(chunk)
        digest.update(chunk)
        size += len(chunk)
    return {'sha256': digest.hexdigest(), 'bytes': size}


def safe_texture(name, data):
    if not name or name.startswith('.') or any(c in name for c in '\\/:\x00\r\n') or not 0 < len(data) <= MAX_TEXTURE:
        return False
    ext = Path(name).suffix.lower()
    if ext == '.png':
        return data.startswith(b'\x89PNG\r\n\x1a\n')
    return ext in ('.jpg', '.jpeg') and data.startswith(b'\xff\xd8\xff')


def texture_files(directory):
    if not directory.exists():
        return {}
    if directory.is_symlink() or not directory.is_dir():
        raise RuntimeError('Texture catalogue path is unsafe')
    files = {}
    for path in sorted(directory.iterdir()):
        if path.suffix.lower() not in ('.jpg', '.jpeg', '.png') or path.is_symlink():
            continue
        info = path.lstat()
        if stat.S_ISREG(info.st_mode) and 0 < info.st_size <= MAX_TEXTURE:
            data = path.read_bytes()
            if safe_texture(path.name, data):
                files[path.name] = data
    return files


def texture_archive(files):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w') as tar:
        for name, data in files.items():
            entry = tarfile.TarInfo(name)
            entry.size, entry.mode = len(data), 0o600
            tar.addfile(entry, io.BytesIO(data))
    buffer.seek(0)
    return buffer


def texture_manifest(files):
    return {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}


def capture(container, database, catalog, sink, artifact=None):
    control = artifact_check(*artifact) if artifact is not None else None
    created = utcstamp()
    with session(container, database) as source:
        send(source, """BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT 'PERO_SNAPSHOT=' || to_jsonb(pg_export_snapshot())::text;
""")
        snapshot = tagged(source, 'PERO_SNAPSHOT')
        tables = present_tables(source)
        projection = receipt_projection(source) if RECEIPTS in tables else None
        send(source, manifest_query(tables, control[0] if control else None))
        state = tagged(source, 'PERO_MANIFEST')
        if state['unfinished']:
            raise RuntimeError('A turn is running or queued. Retry the snapshot after the turn completes.')
        if control and (state['artifact'] or {}).get('sha256') != control[1]:
            raise RuntimeError('The control artifact does not match the snapshot')
        flags = [f'--table=public.{table}' for table in tables]
        process = subprocess.Popen(pg(container, database, 'pg_dump', '-Fc', '--data-only', '--no-owner',
                                      '--no-privileges', f'--snapshot={snapshot}', *flags), stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL)
        try:
            dump = sink('data.dump', process.stdout)
        finally:
            process.stdout.close()
            if process.wait() != 0:
                raise RuntimeError('PostgreSQL dump failed')
        send(source, 'COMMIT;')
    files = texture_files(catalog)
    images = sink('textures.tar', texture_archive(files))
    manifest = {'format': 1, 'capturedUtc': created, 'snapshot': state, 'textures': texture_manifest(files),
                'files': {'data.dump': dump, 'textures.tar': images}}
    if projection is not None:
        manifest['receiptProjection'] = projection
    sink('manifest.json', io.BytesIO(json.dumps(manifest, indent=2, ensure_ascii=False).encode('utf-8')))
    return manifest


def secure_root():
    BACKUP_ROOT.mkdir(mode=0o700, exist_ok=True)
    require_private(BACKUP_ROOT, directory=True)


def export_remote(source_catalog, artifact=None):
    archive = PurePosixPath(BACKUP_ROOT_NAME) / ('migration-' + utcstamp() + '-' + uuid.uuid4().hex[:8])
    run = subprocess.run(on_target('sh', '-c', 'umask 077; ' +
                          'test ! -L /var/backups/pero-cad && mkdir -p /var/backups/pero-cad && ' +
                          'test "$(stat -c %u:%a /var/backups/pero-cad)" = 0:700 && mkdir -m 700 ' + shlex.quote(str(archive))),
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if run.returncode:
        raise RuntimeError('Could not create a private archive directory on CT115')

    def send_file(name, source):
        path = archive / name
        proc = subprocess.Popen(on_target('sh', '-c', 'umask 077; set -C; cat > ' + shlex.quote(str(path))),
                                stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            return digest_stream(source, proc.stdin)
        finally:
            proc.stdin.close()
            if proc.wait() != 0:
                raise RuntimeError('The private archive upload failed')

    result = capture('pero-cad-web-postgres-1', 'pero_web_local', source_catalog, send_file, artifact=artifact)
    return {'archive': str(archive), **result}


def load_archive(archive):
    require_private(archive, directory=True)
    manifest_path = archive / 'manifest.json'
    require_private(manifest_path)
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    if manifest.get('format') != 1 or set(manifest['files']) != {'data.dump', 'textures.tar'}:
        raise RuntimeError('The archive format is invalid')
    tables = archive_tables(manifest['snapshot']['tables'])
    projection = manifest.get('receiptProjection')
    if 'receiptProjection' in manifest and (RECEIPTS not in tables or not isinstance(projection, str) or projection not in RECEIPT_PROJECTIONS):
        raise RuntimeError('The archive has an unknown receipt projection')
    artifact = manifest['snapshot'].setdefault('artifact', None)
    if artifact is not None:
        if not isinstance(artifact, dict) or not artifact_check(artifact.get('id'), artifact.get('sha256')):
            raise RuntimeError('The archive control artifact is invalid')
    for name, expected in manifest['files'].items():
        path = archive / name
        require_private(path)
        with path.open('rb') as source:
            if digest_stream(source) != expected:
                raise RuntimeError('An archive checksum does not match')
    files = {}
    with tarfile.open(archive / 'textures.tar', mode='r:') as tar:
        for entry in tar:
            if not entry.isfile() or entry.name in files or not 0 < entry.size <= MAX_TEXTURE:
                raise RuntimeError('The texture archive has an unsafe member')
            data = tar.extractfile(entry).read()
            if not safe_texture(entry.name, data):
                raise RuntimeError('The texture archive has an invalid image')
            files[entry.name] = data
    if texture_manifest(files) != manifest['textures']:
        raise RuntimeError('The texture catalogue checksums do not match')
    return manifest, tables, files


def restore(archive, database):
    database = target_database(database)
    manifest, tables, textures = load_archive(archive)
    expected = manifest['snapshot']
    projection = manifest.get('receiptProjection')
    if expected['unfinished']:
        raise RuntimeError('Unfinished turns are outside the archive scope')
    artifact_id = expected['artifact']['id'] if expected['artifact'] is not None else None
    with session(TARGET_CONTAINER, database) as destination:
        send(destination, 'BEGIN;')
        target_tables = present_tables(destination)
        if not set(tables).issubset(target_tables):
            raise RuntimeError('The target is missing a migration required by the archive')
        send(destination, 'LOCK TABLE ' + ','.join('public.' + t for t in target_tables) + ' IN EXCLUSIVE MODE;')
        target_projection = receipt_projection(destination) if RECEIPTS in tables else None
        if projection and not set(RECEIPT_PROJECTIONS[projection]).issubset(RECEIPT_PROJECTIONS[target_projection]):
            raise RuntimeError('The target is missing a receipt migration required by the archive')
        send(destination, manifest_query(target_tables, artifact_id))
        before = tagged(destination, 'PERO_MANIFEST')
        for table in set(target_tables) - set(tables):
            if before['tables'].pop(table)['count']:
                raise RuntimeError('The target contains data outside the archive scope')
        equivalent = matching_snapshot(destination, before, expected, projection, target_projection)
        if equivalent is not None:
            send(destination, 'COMMIT;')
            return {'database': database, 'result': 'already-equivalent', 'snapshot': equivalent}
        if any(item['count'] for item in before['tables'].values()):
            raise RuntimeError('The target contains different data')
        with (archive / 'data.dump').open('rb') as data:
            flags = ['--table=' + table for table in tables]
            proc = subprocess.Popen(('docker', 'exec', '-i', TARGET_CONTAINER, 'pg_restore', '--data-only',
                                     '--no-owner', '--no-privileges', '--schema=public', *flags, '-f', '-'), stdin=data,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            try:
                for line in proc.stdout:
                    # Sequence changes happen only after all content checks pass.
                    if not line.startswith(b'SELECT pg_catalog.setval('):
                        destination.stdin.write(line)
            finally:
                proc.stdout.close()
                if proc.wait() != 0:
                    raise RuntimeError('The archive decoder failed')
        send(destination, manifest_query(tables, artifact_id))
        restored = matching_snapshot(destination, tagged(destination, 'PERO_MANIFEST'), expected, projection, target_projection)
        if restored is None:
            raise RuntimeError('Restored content differs from the archive')
        send(destination, """DO $sequence$ BEGIN
  EXECUTE format('ALTER SEQUENCE %s RESTART WITH %s',
  pg_get_serial_sequence('public.web_turns','position')::regclass,
  (SELECT coalesce(max(position),0)+1 FROM public.web_turns));
END $sequence$;
COMMIT;
""")
    return {'database': database, 'result': 'restored', 'snapshot': restored, 'textures': len(textures)}


def restore_textures(archive, directory):
    _, _, files = load_archive(archive)
    existing = texture_files(directory)
    if existing == files:
        return len(files)
    if existing:
        raise RuntimeError('The target texture catalogue contains different images')
    directory.mkdir(mode=0o755, exist_ok=True)
    for name, data in files.items():
        with (directory / name).open('xb') as destination:
            destination.write(data)
        # CT115 serves the catalogue through the read-only web mount.
        (directory / name).chmod(0o644)
    return len(texture_files(directory))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    export = commands.add_parser('export')
    export.add_argument('--catalog', type=Path, default=Path('runtime/textures'))
    export.add_argument('--artifact-revision-id', default=os.environ.get('PERO_MIGRATION_ARTIFACT_REVISION_ID'))
    export.add_argument('--artifact-sha256', default=os.environ.get('PERO_MIGRATION_ARTIFACT_SHA256'))
    apply = commands.add_parser('restore')
    apply.add_argument('archive', type=Path)
    apply.add_argument('--database', default=TARGET_DATABASE)
    images = commands.add_parser('textures')
    images.add_argument('archive', type=Path)
    args = parser.parse_args()
    if args.command == 'export':
        try:
            artifact = artifact_check(args.artifact_revision_id, args.artifact_sha256)
        except ValueError as error:
            parser.error(str(error))
        result = export_remote(args.catalog, artifact)
    else:
        archive = args.archive.resolve(strict=True)
        if archive.parent != BACKUP_ROOT.resolve():
            raise RuntimeError('Archive directory is outside the private backup root')
        result = restore(archive, args.database) if args.command == 'restore' else {'textures': restore_textures(archive, TARGET_CATALOG)}
    print(json.dumps(result, ensure_ascii=True))


if __name__ == '__main__':
    main()
