alter table built_in_agent_settings
    add column listen_channel_ids uuid[] not null default '{}',
    add column member_join_instructions text check (char_length(member_join_instructions) between 1 and 4000);
