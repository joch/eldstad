create table workspace_emojis (
    id uuid primary key,
    workspace_id uuid not null references workspaces (id) on delete cascade,
    name text not null check (name ~ '^[a-z0-9][a-z0-9_-]{1,31}$'),
    content_type text not null check (content_type in ('image/png', 'image/jpeg', 'image/webp')),
    bytes bytea not null check (octet_length(bytes) between 1 and 262144),
    retired_at timestamptz
);

create unique index workspace_emojis_active_name_idx on workspace_emojis (workspace_id, name) where retired_at is null;

alter table message_reactions
    add column custom_emoji_id uuid references workspace_emojis (id),
    drop constraint message_reactions_emoji_check,
    add constraint message_reactions_emoji_check check (
        (custom_emoji_id is null and char_length(emoji) between 1 and 32)
        or (custom_emoji_id is not null and emoji = 'custom:' || custom_emoji_id::text)
    );
