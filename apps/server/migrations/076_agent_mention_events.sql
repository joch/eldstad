alter table agents add column mention_sequence bigint not null default 0;

create table agent_mention_events (
    id uuid not null unique default gen_random_uuid(),
    agent_id uuid not null references agents (id) on delete cascade,
    sequence bigint not null check (sequence > 0),
    channel_id uuid not null,
    message_id uuid not null,
    channel_sequence bigint not null check (channel_sequence > 0),
    created_at timestamptz not null default clock_timestamp(),
    primary key (agent_id, sequence),
    unique (agent_id, message_id),
    foreign key (channel_id, message_id) references messages (channel_id, id) on delete cascade
);

create index agent_mention_events_message on agent_mention_events (channel_id, message_id);

create function notify_agent_mention_event() returns trigger language plpgsql as $$
begin
    perform pg_notify('eldstad_channel_wake', jsonb_build_object('channelId', new.channel_id, 'agentId', new.agent_id)::text);
    return null;
end;
$$;

create trigger agent_mention_event_wake after insert on agent_mention_events
    for each row execute function notify_agent_mention_event();

create function notify_agent_access_change() returns trigger language plpgsql as $$
begin
    perform pg_notify('eldstad_channel_wake', jsonb_build_object('agentId', new.id, 'access', true)::text);
    return null;
end;
$$;

create trigger agent_access_wake after update of secret_digest, revoked_at on agents
    for each row when (old.secret_digest is distinct from new.secret_digest or old.revoked_at is distinct from new.revoked_at)
    execute function notify_agent_access_change();

create function notify_agent_grant_change() returns trigger language plpgsql as $$
declare
    grant_row agent_channel_grants%rowtype;
begin
    if tg_op = 'DELETE' then
        grant_row := old;
    else
        grant_row := new;
    end if;
    perform pg_notify('eldstad_channel_wake', jsonb_build_object('channelId', grant_row.channel_id, 'agentId', grant_row.agent_id, 'access', true)::text);
    return null;
end;
$$;

create trigger agent_grant_insert_delete_wake after insert or delete on agent_channel_grants
    for each row execute function notify_agent_grant_change();

create trigger agent_grant_update_wake after update of revoked_at on agent_channel_grants
    for each row when (old.revoked_at is distinct from new.revoked_at) execute function notify_agent_grant_change();
