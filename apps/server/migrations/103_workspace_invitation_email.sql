alter table workspace_invites add column smtp_attempted_at timestamptz;

create index workspace_invites_smtp_attempts on workspace_invites (workspace_id, smtp_attempted_at)
  where smtp_attempted_at is not null;
