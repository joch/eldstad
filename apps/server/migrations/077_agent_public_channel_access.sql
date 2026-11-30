alter table agents
    add column public_channel_workspace_id uuid references workspaces (id) on delete set null,
    add check (not built_in or public_channel_workspace_id is null);

create trigger agent_public_channel_access_wake after update of public_channel_workspace_id on agents
    for each row when (old.public_channel_workspace_id is distinct from new.public_channel_workspace_id)
    execute function notify_agent_access_change();

create function notify_agent_channel_visibility_change() returns trigger language plpgsql as $$
begin
    perform pg_notify('eldstad_channel_wake', jsonb_build_object('channelId', new.id, 'access', true)::text);
    return null;
end;
$$;

create trigger agent_channel_visibility_wake after update of visibility, archived_at on channels
    for each row when (old.visibility is distinct from new.visibility or old.archived_at is distinct from new.archived_at)
    execute function notify_agent_channel_visibility_change();
