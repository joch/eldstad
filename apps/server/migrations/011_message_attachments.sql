alter table messages
    drop constraint messages_body_check,
    add check (length(body) <= 8000 and (length(body) > 0 or author_id is not null));

create table message_attachments (
    channel_id uuid not null references channels (id),
    id uuid not null,
    object_key uuid not null unique default gen_random_uuid(),
    uploader_id text not null references "user" (id),
    file_name text not null check (length(file_name) between 1 and 255),
    size integer not null check (size between 1 and 20971520),
    content_type text not null check (content_type in (
        'application/octet-stream', 'application/pdf', 'image/gif', 'image/jpeg', 'image/png', 'image/webp'
    )),
    digest text not null check (digest ~ '^[0-9a-f]{64}$'),
    uploaded_at timestamptz,
    expires_at timestamptz default (transaction_timestamp() + interval '24 hours'),
    cleanup_after timestamptz default (transaction_timestamp() + interval '24 hours'),
    message_id uuid,
    position smallint check (position between 0 and 4),
    primary key (channel_id, id),
    foreign key (channel_id, message_id) references messages (channel_id, id),
    unique (channel_id, message_id, position),
    check ((message_id is null) = (position is null)),
    check ((message_id is null) = (expires_at is not null)),
    check ((message_id is null) = (cleanup_after is not null)),
    check (message_id is null or uploaded_at is not null)
);

create index message_attachment_cleanup on message_attachments (cleanup_after) where message_id is null;
create index message_attachment_pending_uploader on message_attachments (uploader_id) where message_id is null;
