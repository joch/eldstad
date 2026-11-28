create table federation_relationships (
    id uuid primary key,
    workspace_id uuid not null references workspaces (id) on delete cascade,
    side text not null check (side in ('host', 'partner')),
    channel_id uuid references channels (id) on delete set null,
    peer_installation_id uuid not null,
    peer_origin text not null,
    peer_name text not null,
    channel_name text not null,
    channel_description text not null,
    state text not null check (state in ('pending', 'approving', 'active', 'declining', 'declined', 'disconnecting', 'disconnected', 'expired')),
    expires_at timestamptz not null,
    created_by text references "user" (id),
    decided_by text references "user" (id),
    closed_by text references "user" (id),
    created_at timestamptz not null default clock_timestamp(),
    decided_at timestamptz,
    closed_at timestamptz,
    check (side = 'host' or channel_id is null)
);
create unique index federation_one_live_relationship on federation_relationships (channel_id)
    where side = 'host' and state in ('pending', 'active');

create table federation_participants (
    id uuid primary key,
    relationship_id uuid not null references federation_relationships (id) on delete cascade,
    user_id text references "user" (id),
    subject_id text not null,
    name text not null,
    side text not null check (side in ('host', 'partner')),
    state text not null check (state in ('invited', 'joining', 'active', 'removing', 'removed', 'declined', 'expired')),
    expires_at timestamptz not null,
    invited_by text references "user" (id),
    removed_by text references "user" (id),
    accepted_at timestamptz,
    removed_at timestamptz
);
create unique index federation_one_live_participant on federation_participants (relationship_id, subject_id)
    where state in ('invited', 'joining', 'active', 'removing');
create unique index federation_one_live_local_participant on federation_participants (relationship_id, user_id)
    where user_id is not null and state in ('invited', 'joining', 'active', 'removing');
create index federation_participants_by_user on federation_participants (user_id, relationship_id);

create table federation_relationship_tombstones (
    id uuid not null,
    peer_installation_id uuid not null,
    primary key (id, peer_installation_id)
);

create table federation_control_outbox (
    id bigint generated always as identity primary key,
    relationship_id uuid not null references federation_relationships (id) on delete cascade,
    kind text not null check (kind in ('propose', 'approve', 'decline', 'disconnect', 'admit', 'remove', 'receipt')),
    grant_id uuid references federation_participants (id) on delete cascade,
    send_id uuid,
    next_attempt_at timestamptz not null default clock_timestamp(),
    check ((kind in ('admit', 'remove', 'receipt')) = (grant_id is not null)),
    check ((kind = 'receipt') = (send_id is not null))
);
create index federation_control_outbox_ready on federation_control_outbox (next_attempt_at, id);
create unique index federation_receipt_request on federation_control_outbox (grant_id, send_id) where kind = 'receipt';

alter table channel_shares add column managed boolean not null default false;
alter table joined_channels add column relationship_id uuid unique
    references federation_relationships (id) on delete cascade;

alter table messages add column federation_grant_id uuid references federation_participants (id),
    add check (federation_grant_id is null or channel_share_id is not null);
drop index shared_message_idempotency;
create unique index shared_message_idempotency on messages (channel_share_id, federated_author_id, idempotency_key)
    where channel_share_id is not null and federation_grant_id is null;
create unique index managed_message_idempotency on messages (federation_grant_id, idempotency_key)
    where federation_grant_id is not null;

alter table shared_channel_outbox
    drop constraint shared_channel_outbox_joined_channel_id_author_id_idempoten_key,
    add column grant_id uuid references federation_participants (id),
    add column dispatched_at timestamptz;
create unique index legacy_outbox_idempotency on shared_channel_outbox (joined_channel_id, author_id, idempotency_key)
    where grant_id is null;
create unique index managed_outbox_idempotency on shared_channel_outbox (grant_id, idempotency_key)
    where grant_id is not null;
