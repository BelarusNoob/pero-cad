CREATE TABLE web_organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE web_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES web_organizations(id),
  email text NOT NULL UNIQUE CHECK (char_length(email) BETWEEN 3 AND 254 AND email = lower(email)),
  password_hash text NOT NULL,
  role text NOT NULL DEFAULT 'master' CHECK (role = 'master'),
  email_confirmed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX web_accounts_by_organization ON web_accounts (organization_id);

CREATE TABLE web_account_registrations (
  email text PRIMARY KEY CHECK (char_length(email) BETWEEN 3 AND 254 AND email = lower(email)),
  organization_name text NOT NULL CHECK (char_length(organization_name) BETWEEN 1 AND 120),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  requested_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE INDEX web_account_registrations_expiry ON web_account_registrations (expires_at);

ALTER TABLE web_sessions
  ADD COLUMN account_id uuid REFERENCES web_accounts(id) ON DELETE CASCADE,
  ADD CONSTRAINT web_session_single_identity CHECK (account_id IS NULL OR invite_hash IS NULL);

CREATE INDEX web_sessions_by_account ON web_sessions (account_id) WHERE account_id IS NOT NULL;
