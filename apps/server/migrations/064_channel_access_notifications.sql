create or replace function notify_channel_member_removed() returns trigger language plpgsql as $$
begin
    perform pg_notify('eldstad_channel_wake',
        jsonb_build_object('channelId', old.channel_id, 'memberId', old.user_id, 'access', true)::text);
    return null;
end;
$$;

create or replace function notify_session_revoked() returns trigger language plpgsql as $$
begin
    perform pg_notify('eldstad_channel_wake', jsonb_build_object('memberId', old."userId", 'access', true)::text);
    return null;
end;
$$;
