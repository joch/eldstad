alter table channels
    add column direct_user_low text,
    add column direct_user_high text,
    add constraint direct_messages_private_pair check (
        (direct_user_low is null and direct_user_high is null)
        or (visibility = 'private' and direct_user_low is not null and direct_user_high is not null
            and direct_user_low collate "C" < direct_user_high collate "C")
    ),
    add constraint direct_messages_low_member foreign key (workspace_id, direct_user_low)
        references workspace_members (workspace_id, user_id),
    add constraint direct_messages_high_member foreign key (workspace_id, direct_user_high)
        references workspace_members (workspace_id, user_id);

create unique index direct_messages_one_per_pair on channels (workspace_id, direct_user_low, direct_user_high)
    where direct_user_low is not null;

-- Older application versions still treat these rows as private channels on rollback.
create function reject_direct_message_agent_grant() returns trigger language plpgsql as $$
begin
    if exists (select 1 from channels where id = new.channel_id and direct_user_low is not null) then
        raise check_violation using message = 'Agents cannot access direct messages.';
    end if;
    return new;
end;
$$;

create trigger reject_direct_message_agent_grant
    before insert or update of channel_id on agent_channel_grants
    for each row execute function reject_direct_message_agent_grant();
