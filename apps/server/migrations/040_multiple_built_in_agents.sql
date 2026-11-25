alter table built_in_agent_settings
    drop constraint built_in_agent_settings_pkey,
    drop constraint built_in_agent_settings_agent_id_key,
    add primary key (agent_id);

create index built_in_agent_settings_workspace on built_in_agent_settings (workspace_id);

create table built_in_agent_connectors (
    agent_id uuid not null references built_in_agent_settings (agent_id) on delete cascade,
    url text not null,
    position integer not null check (position >= 0),
    tools text[] not null,
    token text,
    primary key (agent_id, url),
    unique (agent_id, position)
);

insert into built_in_agent_connectors (agent_id, url, position, tools, token)
select agent_id, connector_url, 0, connector_tools, connector_token
from built_in_agent_settings
where connector_url is not null;

alter table built_in_agent_settings
    drop column connector_url,
    drop column connector_tools,
    drop column connector_token;

create table built_in_agent_avatars (
    agent_id uuid primary key references agents (id) on delete cascade,
    id uuid unique not null,
    content_type text not null,
    bytes bytea not null
);
