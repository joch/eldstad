create table workspace_moderation_reports (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null references workspaces (id) on delete cascade,
    reporter_id text not null,
    reporter_name text not null,
    target_user_id text not null check (target_user_id <> reporter_id),
    target_user_name text not null,
    -- Evidence and audit entries survive account, message, and channel removal.
    message_channel_id uuid,
    message_id uuid,
    message_body text,
    message_created_at timestamptz,
    message_has_attachments boolean,
    profile_title text,
    profile_team text,
    profile_about text,
    reason text not null check (length(reason) between 1 and 1000),
    created_at timestamptz not null default clock_timestamp(),
    resolved_at timestamptz,
    resolution_action text check (resolution_action in ('dismiss', 'resolve', 'hide_message', 'revoke_member', 'hide_message_and_revoke_member')),
    resolution_reason text check (length(resolution_reason) between 1 and 1000),
    resolved_by text check (resolved_by <> target_user_id),
    resolved_by_name text,
    check (
        (message_id is not null and message_channel_id is not null and message_body is not null
            and message_created_at is not null and message_has_attachments is not null
            and profile_title is null and profile_team is null and profile_about is null)
        or
        (message_id is null and message_channel_id is null and message_body is null
            and message_created_at is null and message_has_attachments is null
            and profile_title is not null and profile_team is not null and profile_about is not null)
    ),
    check (
        (resolved_at is null and resolution_action is null and resolution_reason is null
            and resolved_by is null and resolved_by_name is null)
        or
        (resolved_at is not null and resolution_action is not null and resolution_reason is not null
            and resolved_by is not null and resolved_by_name is not null)
    ),
    check (resolution_action not in ('hide_message', 'hide_message_and_revoke_member') or message_id is not null)
);

create unique index moderation_one_open_message_report_per_member
    on workspace_moderation_reports (workspace_id, reporter_id, message_id) where message_id is not null and resolved_at is null;
create unique index moderation_one_open_profile_report_per_member
    on workspace_moderation_reports (workspace_id, reporter_id, target_user_id) where message_id is null and resolved_at is null;
create index moderation_recent_reports_by_member
    on workspace_moderation_reports (workspace_id, reporter_id, created_at);
create index moderation_queue
    on workspace_moderation_reports (workspace_id, (resolved_at is null), created_at desc, id desc);
