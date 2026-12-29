-- Порядок сообщений и повторная доставка проверяются отдельно для каждого изделия.
CREATE TABLE studio_session_events (
    workspace_id text NOT NULL CHECK (char_length(workspace_id) BETWEEN 1 AND 255),
    item_id text NOT NULL CHECK (char_length(item_id) BETWEEN 1 AND 255),
    seq bigint NOT NULL CHECK (seq BETWEEN 1 AND 9007199254740991),
    event_key text NOT NULL CHECK (char_length(event_key) BETWEEN 1 AND 255),
    event jsonb NOT NULL CHECK (jsonb_typeof(event) = 'object'),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (workspace_id, item_id, seq),
    UNIQUE (workspace_id, item_id, event_key)
);
