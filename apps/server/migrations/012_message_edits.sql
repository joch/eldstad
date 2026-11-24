alter table messages
    add column edited_at timestamptz,
    add column edit_version integer not null default 0 check (edit_version >= 0),
    add column original_body_digest text check (original_body_digest ~ '^[0-9a-f]{64}$'),
    add constraint messages_edit_state_check check (
        (edit_version = 0 and edited_at is null and original_body_digest is null)
        or (edit_version > 0 and edited_at is not null and original_body_digest is not null and author_id is not null)
    );

alter table channel_events
    drop constraint channel_events_kind_check,
    add check (kind in ('message.created', 'message.updated', 'read.updated', 'handoff.updated',
        'share.updated', 'follow.updated', 'reaction.updated'));
