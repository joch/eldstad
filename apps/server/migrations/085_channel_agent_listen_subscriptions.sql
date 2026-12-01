alter table built_in_agent_settings
    add column listen_subscriptions jsonb not null default '{}'
        check (jsonb_typeof(listen_subscriptions) = 'object');

update built_in_agent_settings as settings
set instructions = case when settings.member_join_instructions is not null
        then settings.instructions || E'\n\nMember joins:\n' || settings.member_join_instructions
        else settings.instructions end,
    listen_subscriptions = coalesce((
        select jsonb_object_agg(grant_row.channel_id::text, to_jsonb(array_remove(array[
            case when grant_row.channel_id = any(settings.listen_channel_ids) then 'channel_message' end,
            case when grant_row.channel_id = any(settings.listen_channel_ids) then 'thread_reply' end,
            case when settings.member_join_instructions is not null then 'member_join' end
        ], null)))
        from agent_channel_grants as grant_row
        where grant_row.agent_id = settings.agent_id and grant_row.revoked_at is null
          and (grant_row.channel_id = any(settings.listen_channel_ids) or settings.member_join_instructions is not null)
    ), '{}'::jsonb)
where cardinality(settings.listen_channel_ids) > 0 or settings.member_join_instructions is not null;

alter table built_in_agent_settings
    drop column listen_channel_ids,
    drop column member_join_instructions;
