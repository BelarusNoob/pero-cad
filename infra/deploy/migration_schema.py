"""Bootstrap the tracked migrations in an empty database on CT115."""

import argparse
import json
import re
import shlex
import subprocess
from pathlib import Path

SSH = ("ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "pve-nb")
TARGET_CONTAINER = "pero-cad-postgres-1"
TARGET_DATABASE = "pero_cad"
MIGRATIONS = (
    "001_init.sql",
    "002_default_project_unique.sql",
    "003_jobs_expected_result.sql",
    "004_web_projects.sql",
    "005_shared_web_demo.sql",
    "006_web_viewer_cache.sql",
    "007_web_model_receipts.sql",
    "008_web_release_gate.sql",
    "009_web_receipt_telemetry.sql",
    "010_web_dimension_reviews.sql",
    "011_web_turn_checkpoints.sql",
    "012_web_receipt_diagnostics.sql",
)


def on_target(*args):
    return (*SSH, "pct exec 115 -- " + shlex.join(args))


def target_database(database):
    if database != TARGET_DATABASE and not re.fullmatch(r"pero_cad_verify_[0-9a-f]{12}", database):
        raise ValueError("Database is outside the migration scope")
    return database


def sql_literal(value):
    return "'" + value.replace("'", "''") + "'"


def psql(database, sql):
    proc = subprocess.run(
        on_target("docker", "exec", "-i", TARGET_CONTAINER, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1",
                  "-U", "pero", "-d", target_database(database)),
        input=sql.encode("utf-8"), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    if proc.returncode:
        raise RuntimeError(f"CT115 schema operation failed (exit {proc.returncode})")
    return proc.stdout.decode("utf-8").strip()


def bootstrap(database, migrations):
    present, registry = json.loads(psql(database, """
SELECT jsonb_build_array(
  EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f','S')),
  to_regclass('public.schema_migrations') IS NOT NULL
);
"""))
    if registry:
        applied = json.loads(psql(database, "SELECT jsonb_agg(name ORDER BY name) FROM public.schema_migrations;"))
        applied = tuple(applied or ())
        if applied == MIGRATIONS:
            return "already-ready"
        if not applied or applied != MIGRATIONS[:len(applied)]:
            raise RuntimeError("CT115 already has a different migration history")
        expected = ','.join(sql_literal(item) for item in applied)
        pending = '\n'.join((migrations / name).read_text(encoding='utf-8') +
                            f"\nINSERT INTO public.schema_migrations(name) VALUES ({sql_literal(name)});"
                            for name in MIGRATIONS[len(applied):])
        psql(database, f"""BEGIN;
SELECT pg_advisory_xact_lock(115207001);
DO $guard$ BEGIN
  IF (SELECT array_agg(name ORDER BY name) FROM public.schema_migrations)
     IS DISTINCT FROM ARRAY[{expected}]::text[]
  THEN RAISE EXCEPTION 'Migration registry changed'; END IF;
END $guard$;
{pending}
COMMIT;
""")
        return "upgraded"
    if present:
        raise RuntimeError("CT115 database has relations without the expected migration history")
    sql = ["""BEGIN;
SELECT pg_advisory_xact_lock(115207001);
DO $guard$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f','S'))
    THEN RAISE EXCEPTION 'Database has relations'; END IF;
END $guard$;
CREATE TABLE public.schema_migrations (
  name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
"""]
    for name in MIGRATIONS:
        sql.extend(((migrations / name).read_text(encoding="utf-8"),
                    f"INSERT INTO public.schema_migrations(name) VALUES ({sql_literal(name)});"))
    sql.append("COMMIT;")
    psql(database, "\n".join(sql))
    return "applied"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", default=TARGET_DATABASE)
    parser.add_argument("--migrations", type=Path,
                        default=Path(__file__).resolve().parents[2] / "packages" / "storage" / "migrations")
    args = parser.parse_args()
    print(json.dumps({"database": args.database, "schema": bootstrap(args.database, args.migrations), "versions": len(MIGRATIONS)}))
