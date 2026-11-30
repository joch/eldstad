alter table built_in_agent_settings
    add column listen_channel_ids uuid[] not null default '{}',
    add column react_to_member_joins boolean not null default false;
