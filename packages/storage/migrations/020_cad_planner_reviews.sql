ALTER TABLE cad_reviews
  DROP CONSTRAINT cad_reviews_project_kind_check,
  ADD CONSTRAINT cad_reviews_project_kind_check CHECK (project_kind IN ('import', 'planner'));

CREATE OR REPLACE FUNCTION preserve_planner_revision_blocks() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'planner' AND NOT (NEW.planner_snapshot ? 'blocks') AND EXISTS (
    SELECT 1
    FROM cad_revisions previous
    WHERE previous.project_id = NEW.project_id AND previous.number = NEW.number - 1
      AND previous.planner_snapshot @> '{"blocks":[]}'::jsonb
      AND previous.planner_snapshot->'blocks' <> '[]'::jsonb
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'Сохраните расстановку через актуальный редактор помещения.';
  END IF;
  IF NEW.kind = 'planner' AND NOT (NEW.planner_snapshot ? 'appearance') AND EXISTS (
    SELECT 1
    FROM cad_revisions previous
    WHERE previous.project_id = NEW.project_id AND previous.number = NEW.number - 1
      AND previous.planner_snapshot @> '{"appearance":[]}'::jsonb
      AND previous.planner_snapshot->'appearance' <> '[]'::jsonb
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'Сохраните отделку через актуальный редактор помещения.';
  END IF;
  RETURN NEW;
END;
$$;
