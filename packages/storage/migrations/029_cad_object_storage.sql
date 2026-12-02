ALTER TABLE cad_import_jobs
  DROP CONSTRAINT cad_import_jobs_check4,
  ADD COLUMN source_object_sha256 text CHECK (source_object_sha256 ~ '^[0-9a-f]{64}$'),
  ADD COLUMN storage_retry_at timestamptz CHECK (storage_retry_at IS NULL OR status = 'queued'),
  ADD CONSTRAINT cad_import_jobs_source_storage_check CHECK (
    (status = 'failed' AND source IS NULL AND source_object_sha256 IS NULL)
    OR (status <> 'failed' AND (source IS NULL) <> (source_object_sha256 IS NULL))
  );

ALTER TABLE cad_revisions
  ALTER COLUMN scene DROP NOT NULL,
  ALTER COLUMN glb DROP NOT NULL,
  ADD COLUMN scene_object_sha256 text CHECK (scene_object_sha256 ~ '^[0-9a-f]{64}$'),
  ADD COLUMN glb_object_sha256 text CHECK (glb_object_sha256 ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT cad_revisions_scene_storage_check CHECK (
    (scene IS NOT NULL AND scene_object_sha256 IS NULL)
    OR (kind = 'import' AND scene IS NULL AND scene_object_sha256 IS NOT NULL)
  ),
  ADD CONSTRAINT cad_revisions_glb_storage_check CHECK (
    (glb IS NOT NULL AND glb_object_sha256 IS NULL)
    OR (kind = 'import' AND glb IS NULL AND glb_object_sha256 IS NOT NULL)
  );
