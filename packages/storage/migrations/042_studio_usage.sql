-- Счётчики остаются доступны даже при неудаче до создания первой редакции.
-- Связь с изделием фиксируется до запроса. Имя пользователя и текст задания не нужны.
CREATE TABLE studio_usage_jobs (
    workspace_id text NOT NULL,
    job_id text NOT NULL,
    user_id text NOT NULL,
    item_id text,
    revision_id text,
    PRIMARY KEY (workspace_id, job_id),
    CHECK (revision_id IS NULL OR item_id IS NOT NULL)
);

CREATE TABLE studio_usage_attempts (
    workspace_id text NOT NULL,
    id text NOT NULL,
    job_id text NOT NULL,
    operation text NOT NULL CHECK (operation IN ('create','edit','review','repair','index','probe')),
    actor_role text NOT NULL CHECK (actor_role IN ('designer','reviewer','library','system')),
    provider text NOT NULL,
    profile_version text NOT NULL,
    model text NOT NULL,
    tariff jsonb,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    ended_at timestamptz,
    status text NOT NULL DEFAULT 'started' CHECK (status IN
        ('started','answered','invalid','failed','cancelled','unknown')),
    actual_model text,
    token_usage jsonb,
    amount numeric,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, job_id) REFERENCES studio_usage_jobs (workspace_id, job_id),
    CHECK ((status = 'started') = (ended_at IS NULL)),
    CHECK (status <> 'started' OR (actual_model IS NULL AND token_usage IS NULL)),
    CHECK (amount IS NULL OR (amount >= 0 AND tariff IS NOT NULL AND token_usage IS NOT NULL))
);
CREATE INDEX studio_usage_by_job ON studio_usage_attempts (workspace_id, job_id);
CREATE INDEX studio_usage_by_date ON studio_usage_attempts (workspace_id, started_at);
CREATE INDEX studio_usage_by_item ON studio_usage_jobs (workspace_id, item_id);
CREATE INDEX studio_usage_by_user ON studio_usage_jobs (workspace_id, user_id);
