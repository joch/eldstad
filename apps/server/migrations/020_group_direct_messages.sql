create function canonical_direct_group_ids(ids text[]) returns text[]
language sql immutable strict parallel safe as $$
    select coalesce(array_agg(distinct member_id collate "C" order by member_id collate "C"), '{}'::text[])
    from unnest(ids) as member_id where member_id is not null;
$$;

alter table channels
    add column direct_group_ids text[],
    add constraint direct_group_private_members check (
        direct_group_ids is null or (
            visibility = 'private' and direct_user_low is null and direct_user_high is null
            and cardinality(direct_group_ids) between 3 and 8
            and direct_group_ids = canonical_direct_group_ids(direct_group_ids)
        )
    );

create unique index direct_messages_one_per_group on channels (workspace_id, direct_group_ids)
    where direct_group_ids is not null;

-- Keep the participant set and member roles constrained when an older app is running.
create function require_group_direct_message_participant() returns trigger language plpgsql as $$
begin
    if exists (
        select 1 from channels where id = new.channel_id and direct_group_ids is not null
        and (new.role <> 'member' or not (new.user_id = any(direct_group_ids)))
    ) then
        raise check_violation using message = 'Group direct message membership is fixed.';
    end if;
    return new;
end;
$$;

create trigger require_group_direct_message_participant
    before insert or update of channel_id, user_id, role on channel_members
    for each row execute function require_group_direct_message_participant();

create or replace function reject_direct_message_agent_grant() returns trigger language plpgsql as $$
begin
    if exists (select 1 from channels where id = new.channel_id
        and (direct_user_low is not null or direct_group_ids is not null)) then
        raise check_violation using message = 'Agents cannot access direct messages.';
    end if;
    return new;
end;
$$;
