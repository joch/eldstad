-- Send routing hints after commit. Only the app projects these into browser events.
create function notify_workspace_live() returns trigger language plpgsql as $$
declare
    row_data jsonb := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
begin
    perform pg_notify('eldstad_workspace_wake', jsonb_strip_nulls(jsonb_build_object(
        'kind', tg_argv[0], 'memberId', row_data -> tg_argv[1],
        'channelId', row_data -> tg_argv[2], 'workspaceId', row_data -> tg_argv[3],
        'excludedMemberId', row_data -> tg_argv[4]))::text);
    return null;
end;
$$;

create trigger workspace_live_member_change after insert or delete or update of role on channel_members
    for each row execute function notify_workspace_live('directory', 'user_id', '', '');
create trigger workspace_live_dm_sidebar after update of dm_closed_through on channel_members
    for each row when (old.dm_closed_through is distinct from new.dm_closed_through)
    execute function notify_workspace_live('direct', 'user_id', 'channel_id', '');
create trigger workspace_live_workspace_member after insert or delete or update of role, revoked_at on workspace_members
    for each row execute function notify_workspace_live('directory', 'user_id', '', '');

create function notify_workspace_access_revoked() returns trigger language plpgsql as $$
begin
    perform pg_notify('eldstad_channel_wake', jsonb_build_object('memberId', old.user_id, 'access', true)::text);
    return null;
end;
$$;

create trigger workspace_live_access_removed after delete on workspace_members
    for each row execute function notify_workspace_access_revoked();
create trigger workspace_live_access_revoked after update of revoked_at on workspace_members
    for each row when (old.revoked_at is null and new.revoked_at is not null)
    execute function notify_workspace_access_revoked();
create trigger workspace_live_channel after update of name, description, visibility, archived_at, group_id on channels
    for each row execute function notify_workspace_live('directory', '', 'id', '');
create trigger workspace_live_settings after update of name, default_channel_id, profile_version, channel_creation_policy, community_mode on workspaces
    for each row execute function notify_workspace_live('directory', '', '', 'id');
create trigger workspace_live_logo after insert or delete or update on workspace_logos
    for each row execute function notify_workspace_live('directory', '', '', 'workspace_id');
create trigger workspace_live_group after insert or delete or update on channel_groups
    for each row execute function notify_workspace_live('directory', '', '', 'workspace_id');
create trigger workspace_live_joined_channel after insert or delete or update of group_id, revoked_at on joined_channels
    for each row execute function notify_workspace_live('directory', '', '', 'workspace_id');
create trigger workspace_live_joined_access after insert or delete or update of state on federation_participants
    for each row execute function notify_workspace_live('directory', 'user_id', '', '');

create trigger workspace_live_mention after insert or delete or update of active, unread_edit, activity_read on message_mention_recipients
    for each row execute function notify_workspace_live('activity', 'user_id', '', '');
create trigger workspace_live_handoff after insert or delete or update of activity_read, picked_up_agent_id, reply_message_id on agent_handoffs
    for each row execute function notify_workspace_live('activity', 'recipient_id', '', '');
create trigger workspace_live_follow after insert or delete or update of following on thread_follows
    for each row execute function notify_workspace_live('activity', 'user_id', '', '');
create trigger workspace_live_task after update of status, task_activity_read_at on personal_agent_runs
    for each row when (new.task_notify and new.status = 'succeeded')
    execute function notify_workspace_live('activity', 'user_id', '', '');
create trigger workspace_live_report after insert or delete or update of resolved_at on workspace_moderation_reports
    for each row execute function notify_workspace_live('moderation', '', '', 'workspace_id', 'target_user_id');

create function notify_workspace_message() returns trigger language plpgsql as $$
begin
    perform pg_notify('eldstad_workspace_wake', jsonb_build_object('channelId', new.channel_id,
        'kind', case when new.thread_id is not null then 'direct' when tg_op = 'INSERT' then 'room'
            when new.deleted_at is distinct from old.deleted_at then 'room' else 'direct' end)::text);
    if new.thread_id is not null or tg_op = 'UPDATE' then
        perform pg_notify('eldstad_workspace_wake', jsonb_build_object('kind', 'activity', 'channelId', new.channel_id,
            'threadId', coalesce(new.thread_id, new.id), 'messageId', new.id)::text);
    end if;
    return null;
end;
$$;

create trigger workspace_live_new_message after insert on messages
    for each row execute function notify_workspace_message();
create trigger workspace_live_message_update after update of body, deleted_at on messages
    for each row when (old.body is distinct from new.body or old.deleted_at is distinct from new.deleted_at)
    execute function notify_workspace_message();

create function notify_workspace_receipt() returns trigger language plpgsql as $$
begin
    perform pg_notify('eldstad_workspace_wake', jsonb_build_object('channelId', new.channel_id, 'memberId', new.viewer_id,
        'kind', case when new.subject_id = new.channel_id then 'room' else 'direct' end)::text);
    return null;
end;
$$;

create trigger workspace_live_receipt after insert on channel_events
    for each row when (new.kind = 'read.updated') execute function notify_workspace_receipt();

create function notify_workspace_read_activity() returns trigger language plpgsql as $$
declare
    first_sequence bigint := coalesce(old.through_sequence, 0);
    last_sequence bigint := coalesce(new.through_sequence, 0);
begin
    if first_sequence <> last_sequence then
        perform pg_notify('eldstad_workspace_wake', jsonb_build_object('kind', 'activity',
            'memberId', coalesce(new.user_id, old.user_id), 'channelId', coalesce(new.channel_id, old.channel_id),
            'threadId', coalesce(new.topic_id, old.topic_id), 'afterSequence', least(first_sequence, last_sequence)::text,
            'throughSequence', greatest(first_sequence, last_sequence)::text)::text);
    end if;
    return null;
end;
$$;

create trigger workspace_live_read_activity after insert or delete or update of through_sequence on read_positions
    for each row execute function notify_workspace_read_activity();

create trigger workspace_live_share after insert on channel_events
    for each row when (new.kind = 'share.updated') execute function notify_workspace_live('directory', '', 'channel_id', '');
