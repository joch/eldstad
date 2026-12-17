alter table channel_groups add column sidebar_position integer;

-- Preserve the existing alphabetical order for every workspace on upgrade.
with ordered as (
    select id, row_number() over (partition by workspace_id order by lower(name), id)::integer as position
    from channel_groups
)
update channel_groups as g set sidebar_position = ordered.position
from ordered where g.id = ordered.id;

alter table channel_groups alter column sidebar_position set not null;
