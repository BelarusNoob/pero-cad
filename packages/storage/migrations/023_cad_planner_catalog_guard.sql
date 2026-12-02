CREATE FUNCTION preserve_planner_catalog_items() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'planner'
    AND NOT COALESCE(jsonb_typeof(NEW.planner_snapshot->'catalogItems') = 'array', false)
    AND EXISTS (
      SELECT 1 FROM cad_revisions previous
      WHERE previous.project_id = NEW.project_id AND previous.number = NEW.number - 1
        AND jsonb_typeof(previous.planner_snapshot->'catalogItems') = 'array'
        AND previous.planner_snapshot->'catalogItems' <> '[]'::jsonb
    )
  THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'Сохраните интерьерные модели через актуальный конструктор.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER cad_planner_catalog_guard
  BEFORE INSERT ON cad_revisions
  FOR EACH ROW EXECUTE FUNCTION preserve_planner_catalog_items();
