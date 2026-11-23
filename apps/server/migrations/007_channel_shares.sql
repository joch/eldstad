create table channel_shares (
    id uuid primary key default gen_random_uuid(),
    channel_id uuid not null references channels (id) on delete cascade,
    invite_digest text unique check (invite_digest ~ '^[a-f0-9]{64}$'),
    access_digest text check (access_digest ~ '^[a-f0-9]{64}$'),
    expires_at timestamptz not null default (clock_timestamp() + interval '48 hours'),
    peer_id uuid,
    peer_name text check (length(peer_name) between 1 and 80),
    start_sequence bigint check (start_sequence >= 0),
    revoked_at timestamptz,
    unique (channel_id, id),
    check ((peer_id is null) = (peer_name is null) and (peer_id is null) = (start_sequence is null)),
    check ((access_digest is not null) = (peer_id is not null and revoked_at is null)),
    check ((invite_digest is not null) = (revoked_at is null))
);
create unique index active_channel_share on channel_shares (channel_id) where revoked_at is null;

alter table messages
    drop constraint messages_check,
    add column channel_share_id uuid,
    add column federated_author_id text check (length(federated_author_id) between 1 and 128),
    add column federated_author_name text check (length(federated_author_name) between 1 and 80),
    add foreign key (channel_id, channel_share_id) references channel_shares (channel_id, id),
    add constraint messages_one_author_check check (num_nonnulls(author_id, webhook_id, agent_id, channel_share_id) = 1),
    add check ((channel_share_id is null) = (federated_author_id is null)),
    add check ((channel_share_id is null) = (federated_author_name is null));
create unique index shared_message_idempotency on messages (channel_share_id, federated_author_id, idempotency_key)
    where channel_share_id is not null;

alter table channel_events
    drop constraint channel_events_kind_check,
    add check (kind in ('message.created', 'read.updated', 'handoff.updated', 'share.updated'));
