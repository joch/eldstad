-- All partner-side surfaces use the same active workspace membership and grant.
create view joined_channel_access as
select j.id as joined_channel_id, j.workspace_id, m.user_id,
       null::uuid as grant_id, null::text as subject_id, null::uuid as peer_installation_id
from joined_channels j
join workspace_members m on m.workspace_id = j.workspace_id and m.user_id = j.owner_id
where j.revoked_at is null and j.relationship_id is null and m.revoked_at is null and m.role = 'owner'
union all
select j.id, j.workspace_id, p.user_id, p.id, p.subject_id, r.peer_installation_id
from joined_channels j
join federation_relationships r on r.id = j.relationship_id and r.workspace_id = j.workspace_id
join federation_participants p on p.relationship_id = r.id and p.side = 'partner' and p.state = 'active'
join workspace_members m on m.workspace_id = r.workspace_id and m.user_id = p.user_id
where j.revoked_at is null and r.side = 'partner' and r.state = 'active' and m.revoked_at is null;
