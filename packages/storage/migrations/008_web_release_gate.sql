CREATE TABLE web_release_gate (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  paused boolean NOT NULL DEFAULT false
);

INSERT INTO web_release_gate (singleton) VALUES (true);
