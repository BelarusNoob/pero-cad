ALTER TABLE web_accounts
  DROP CONSTRAINT web_accounts_role_check,
  ALTER COLUMN email_confirmed_at DROP DEFAULT,
  ALTER COLUMN email_confirmed_at DROP NOT NULL,
  ADD COLUMN must_change_password boolean NOT NULL DEFAULT false,
  ADD COLUMN password_version integer NOT NULL DEFAULT 1 CHECK (password_version > 0),
  ADD CONSTRAINT web_accounts_role_check CHECK (role IN ('master', 'assembler')),
  ADD CONSTRAINT web_accounts_master_confirmed CHECK (
    role <> 'master' OR (email_confirmed_at IS NOT NULL AND NOT must_change_password)
  );
