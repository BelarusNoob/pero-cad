CREATE INDEX web_legacy_demo_sessions
  ON web_sessions (owner_key, expires_at) WHERE invite_hash IS NULL;
