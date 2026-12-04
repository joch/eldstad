create table workspace_push_relays (
    instance_id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null unique references workspaces (id) on delete cascade,
    workspace_origin text not null,
    relay_origin text not null,
    credential text not null,
    state text not null default 'pending' check (state in ('pending', 'connected', 'disconnecting')),
    retry_at timestamptz not null default clock_timestamp()
);

alter table native_push_subscriptions
    alter column token drop not null,
    add column relay_instance_id uuid references workspace_push_relays (instance_id) on delete cascade,
    add column relay_registration_id uuid unique,
    add column relay_workspace_id uuid,
    add check (
        (token is not null and relay_instance_id is null and relay_registration_id is null and relay_workspace_id is null)
        or (token is null and relay_instance_id is not null and relay_registration_id is not null and relay_workspace_id is not null)
    );

create table workspace_push_relay_pairings (
    installation_id uuid primary key,
    ticket_digest bytea not null unique check (octet_length(ticket_digest) = 32),
    instance_id uuid not null references workspace_push_relays (instance_id) on delete cascade,
    user_id text not null references "user" (id) on delete cascade,
    session_id text not null references "session" (id) on delete cascade,
    registration_id uuid,
    workspace_slot uuid,
    activated_at timestamptz,
    expires_at timestamptz not null,
    check ((registration_id is null) = (workspace_slot is null))
);

create table workspace_push_relay_destinations (
    reference uuid primary key,
    user_id text not null references "user" (id) on delete cascade,
    channel_id uuid not null,
    message_id uuid not null,
    expires_at timestamptz not null default (clock_timestamp() + interval '7 days'),
    foreign key (channel_id, message_id) references messages (channel_id, id) on delete cascade
);

create index workspace_push_relay_destinations_expires on workspace_push_relay_destinations (expires_at);

create table workspace_push_relay_revocations (
    registration_id uuid primary key,
    instance_id uuid not null references workspace_push_relays (instance_id) on delete cascade,
    retry_at timestamptz not null default clock_timestamp(),
    expires_at timestamptz not null default (clock_timestamp() + interval '30 days')
);

create index workspace_push_relay_revocations_due on workspace_push_relay_revocations (retry_at);

create function enqueue_workspace_push_relay_revocation() returns trigger language plpgsql as $$
begin
    if old.relay_registration_id is not null then
        if tg_op = 'DELETE' or old.relay_registration_id is distinct from new.relay_registration_id then
            insert into workspace_push_relay_revocations (registration_id, instance_id)
            select old.relay_registration_id, instance_id from workspace_push_relays where instance_id = old.relay_instance_id
            on conflict (registration_id) do nothing;
        end if;
    end if;
    return null;
end;
$$;

create trigger native_push_relay_revocation
    after delete or update of relay_registration_id on native_push_subscriptions
    for each row execute function enqueue_workspace_push_relay_revocation();

create function enqueue_abandoned_push_relay_pairing() returns trigger language plpgsql as $$
begin
    if old.registration_id is not null and old.activated_at is null then
        if tg_op = 'DELETE' or old.registration_id is distinct from new.registration_id then
            insert into workspace_push_relay_revocations (registration_id, instance_id)
            select old.registration_id, instance_id from workspace_push_relays where instance_id = old.instance_id
            on conflict (registration_id) do nothing;
        end if;
    end if;
    return null;
end;
$$;

create trigger workspace_push_relay_abandoned_pairing
    after delete or update of registration_id on workspace_push_relay_pairings
    for each row execute function enqueue_abandoned_push_relay_pairing();
