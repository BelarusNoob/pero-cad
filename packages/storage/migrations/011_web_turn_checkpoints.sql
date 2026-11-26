CREATE TABLE web_turn_checkpoints (
  id uuid PRIMARY KEY REFERENCES web_turns(id) ON DELETE CASCADE,
  steps jsonb NOT NULL CHECK (jsonb_typeof(steps) = 'object')
);
