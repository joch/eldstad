-- Keep existing grants reply-only. New clients can request combined posting and replying.
alter table agent_oauth_grants
    drop constraint agent_oauth_grants_scopes_check,
    add constraint agent_oauth_grants_scopes_check check (
        cardinality(scopes) > 0 and array_position(scopes, null) is null
        and scopes <@ array['mentions:read', 'channels:read', 'threads:reply', 'channels:write', 'handoffs:send', 'handoffs:pick_up']
    );
