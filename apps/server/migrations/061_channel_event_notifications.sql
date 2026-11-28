-- Wake-ups carry routing IDs only and are delivered after the transaction commits.
create function notify_channel_event() returns trigger language plpgsql as $$
begin
    perform pg_notify('eldstad_channel_wake', jsonb_build_object('channelId', new.channel_id, 'memberId', new.viewer_id)::text);
    return null;
end;
$$;

create trigger channel_event_wake after insert on channel_events
    for each row execute function notify_channel_event();

-- Access changes can commit without writing a channel event.
create function notify_channel_member_removed() returns trigger language plpgsql as $$
begin
    perform pg_notify('eldstad_channel_wake', jsonb_build_object('channelId', old.channel_id, 'memberId', old.user_id)::text);
    return null;
end;
$$;

create trigger channel_member_removed_wake after delete on channel_members
    for each row execute function notify_channel_member_removed();

create function notify_session_revoked() returns trigger language plpgsql as $$
begin
    perform pg_notify('eldstad_channel_wake', jsonb_build_object('memberId', old."userId")::text);
    return null;
end;
$$;

create trigger session_revoked_wake after delete on "session"
    for each row execute function notify_session_revoked();
