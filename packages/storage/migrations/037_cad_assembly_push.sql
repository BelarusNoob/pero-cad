CREATE TABLE cad_assembly_push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_hash text NOT NULL UNIQUE REFERENCES web_sessions(token_hash) ON DELETE CASCADE,
  endpoint text NOT NULL UNIQUE CHECK (char_length(endpoint) BETWEEN 1 AND 2048),
  p256dh text NOT NULL CHECK (p256dh ~ '^[A-Za-z0-9_-]{87}$'),
  auth_key text NOT NULL CHECK (auth_key ~ '^[A-Za-z0-9_-]{22}$'),
  application_server_key text NOT NULL CHECK (application_server_key ~ '^[A-Za-z0-9_-]{87}$'),
  expires_at timestamptz
);

CREATE TABLE cad_assembly_push_deliveries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  subscription_id uuid NOT NULL REFERENCES cad_assembly_push_subscriptions(id) ON DELETE CASCADE,
  assignment_id uuid NOT NULL REFERENCES cad_assembly_assignments(id) ON DELETE CASCADE,
  revision_id uuid NOT NULL REFERENCES cad_revisions(id) ON DELETE CASCADE,
  assigned_at timestamptz NOT NULL,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 8),
  UNIQUE (subscription_id, assignment_id, assigned_at)
);

CREATE INDEX cad_assembly_push_deliveries_due ON cad_assembly_push_deliveries (available_at, id);
CREATE INDEX cad_assembly_push_deliveries_assignment ON cad_assembly_push_deliveries (assignment_id);

CREATE FUNCTION cad_enqueue_assembly_push() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.revision_id=OLD.revision_id AND NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at THEN
    RETURN NEW;
  END IF;

  DELETE FROM cad_assembly_push_deliveries WHERE assignment_id=NEW.id;
  IF NEW.revoked_at IS NULL THEN
    INSERT INTO cad_assembly_push_deliveries (subscription_id, assignment_id, revision_id, assigned_at)
    SELECT subscription.id, NEW.id, NEW.revision_id, NEW.assigned_at
    FROM cad_assembly_push_subscriptions subscription
    JOIN web_sessions session ON session.token_hash=subscription.session_hash AND session.expires_at>clock_timestamp()
    JOIN web_accounts assembler ON assembler.id=session.account_id AND assembler.id=NEW.assembler_id
      AND assembler.organization_id=NEW.organization_id AND assembler.role='assembler' AND NOT assembler.must_change_password
    WHERE subscription.expires_at IS NULL OR subscription.expires_at>clock_timestamp()
    ON CONFLICT (subscription_id, assignment_id, assigned_at) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER cad_assembly_assignment_push
AFTER INSERT OR UPDATE OF revision_id, revoked_at ON cad_assembly_assignments
FOR EACH ROW EXECUTE FUNCTION cad_enqueue_assembly_push();
