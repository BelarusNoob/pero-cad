-- Один владелец на изделие. NULL сохраняет старую историю с неизвестным автором
-- под управлением администратора, даже если позже ей пользовались другие люди.
CREATE TABLE studio_items (
    workspace_id text NOT NULL CHECK (char_length(workspace_id) BETWEEN 1 AND 255),
    item_id text NOT NULL CHECK (char_length(item_id) BETWEEN 1 AND 255),
    owner_id text CHECK (char_length(owner_id) BETWEEN 1 AND 255),
    PRIMARY KEY (workspace_id, item_id)
);
CREATE INDEX studio_items_by_owner ON studio_items (workspace_id, owner_id);

CREATE TABLE studio_item_grants (
    workspace_id text NOT NULL,
    item_id text NOT NULL,
    user_id text NOT NULL CHECK (char_length(user_id) BETWEEN 1 AND 255),
    role text NOT NULL CHECK (role IN ('viewer', 'editor')),
    PRIMARY KEY (workspace_id, item_id, user_id),
    FOREIGN KEY (workspace_id, item_id) REFERENCES studio_items ON DELETE CASCADE
);
CREATE INDEX studio_item_grants_by_user ON studio_item_grants (workspace_id, user_id);

CREATE FUNCTION studio_input_author(message jsonb) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE WHEN jsonb_typeof(message->'userId') = 'string'
               AND char_length(message->>'userId') BETWEEN 1 AND 255
               AND message->>'userId' ~ '[^[:space:]]'
               AND message->>'userId' !~ '[[:cntrl:]]'
              THEN message->>'userId' END
$$;

-- Учитываем записи из локального режима и ранее запущенного работника.
-- Уточнение или повтор не может заменить уже назначенного владельца.
CREATE FUNCTION studio_register_item() RETURNS trigger LANGUAGE plpgsql
SET search_path FROM CURRENT AS $$
BEGIN
  INSERT INTO studio_items (workspace_id, item_id, owner_id)
  VALUES (NEW.workspace_id, NEW.item_id, studio_input_author(NEW.event))
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TRIGGER studio_register_first_input
AFTER INSERT ON studio_session_events
FOR EACH ROW WHEN (NEW.event->>'kind' = 'input')
EXECUTE FUNCTION studio_register_item();

-- Сначала выбираем первое сообщение, только потом проверяем его автора.
INSERT INTO studio_items (workspace_id, item_id, owner_id)
SELECT DISTINCT ON (workspace_id, item_id)
       workspace_id, item_id, studio_input_author(event)
FROM studio_session_events
WHERE event->>'kind' = 'input'
ORDER BY workspace_id, item_id, seq;
