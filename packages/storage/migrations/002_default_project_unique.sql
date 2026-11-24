-- Миграция 002: один проект-по-умолчанию на workspace (стабильная ревизия
-- spec между ходами v5-агента, который не указывает projectId).

ALTER TABLE projects
  ADD CONSTRAINT projects_workspace_name UNIQUE (workspace_id, name);
