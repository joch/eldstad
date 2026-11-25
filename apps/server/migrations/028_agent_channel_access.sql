alter table agent_channel_grants
    drop constraint agent_channel_grants_agent_id_key,
    add column revoked_at timestamptz;

-- Retain historical grants referenced by messages and handoffs without restoring lost membership.
update agent_channel_grants as g set revoked_at = coalesce(a.revoked_at, now())
from agents as a
where a.id = g.agent_id and not exists (
    select 1 from channel_members as m
    join channels as c on c.id = m.channel_id
    join workspace_members as w on w.workspace_id = c.workspace_id and w.user_id = m.user_id
    where m.channel_id = g.channel_id and m.user_id = a.owner_id and w.revoked_at is null
);

create index agent_channel_grants_active on agent_channel_grants (agent_id, channel_id) where revoked_at is null;
