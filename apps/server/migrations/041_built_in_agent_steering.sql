alter table built_in_agent_runs
    add column steering_version integer not null default 0;

create index built_in_agent_active_conversation on built_in_agent_runs (channel_id, thread_id, requester_id, agent_id)
    where status in ('queued', 'running');

create table built_in_agent_steering (
    channel_id uuid not null,
    message_id uuid not null,
    run_id uuid not null references built_in_agent_runs (id) on delete cascade,
    primary key (channel_id, message_id, run_id),
    foreign key (channel_id, message_id) references messages (channel_id, id) on delete cascade
);

create index built_in_agent_steering_run on built_in_agent_steering (run_id);
