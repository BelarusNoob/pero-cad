-- Событие и пробуждение фиксируются в одной транзакции. Все команды изделия
-- лежат в журнале, в очереди достаточно номера последней самостоятельной.
CREATE TABLE studio_dispatch (
    workspace_id text NOT NULL,
    item_id text NOT NULL,
    wakeup_seq bigint NOT NULL,
    ticket bigint GENERATED ALWAYS AS IDENTITY,
    PRIMARY KEY (workspace_id, item_id),
    FOREIGN KEY (workspace_id, item_id, wakeup_seq)
        REFERENCES studio_session_events (workspace_id, item_id, seq) ON DELETE CASCADE
);
CREATE INDEX studio_dispatch_order ON studio_dispatch (workspace_id, ticket);

CREATE FUNCTION studio_signal_dispatch() RETURNS trigger LANGUAGE plpgsql
SET search_path FROM CURRENT AS $$
BEGIN
  INSERT INTO studio_dispatch (workspace_id, item_id, wakeup_seq)
  VALUES (NEW.workspace_id, NEW.item_id, NEW.seq)
  ON CONFLICT (workspace_id, item_id) DO UPDATE
    SET wakeup_seq=GREATEST(studio_dispatch.wakeup_seq, EXCLUDED.wakeup_seq);
  RETURN NEW;
END;
$$;

CREATE TRIGGER studio_wakeup
AFTER INSERT ON studio_session_events
FOR EACH ROW WHEN (NEW.event->>'kind' = 'input' AND NEW.event->>'join' IS NULL)
EXECUTE FUNCTION studio_signal_dispatch();

-- Существующие изделия также требуют разовой сверки расходов. Завершённые
-- ходы повторно не запускаются, это определяет журнал под блокировкой.
INSERT INTO studio_dispatch (workspace_id, item_id, wakeup_seq)
SELECT workspace_id, item_id, max(seq)
FROM studio_session_events
WHERE event->>'kind' = 'input' AND event->>'join' IS NULL
GROUP BY workspace_id, item_id;
