alter table built_in_agent_runs
    add column ambient boolean not null default false,
    drop constraint built_in_agent_runs_status_check,
    add constraint built_in_agent_runs_status_check
        check (status in ('queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'skipped')),
    add constraint built_in_agent_runs_ambient_check
        check ((not ambient or (workflow_input is null and status <> 'waiting_approval')) and (ambient or status <> 'skipped'));

create index built_in_agent_listening_thread on built_in_agent_runs (channel_id, thread_id)
    where ambient and status in ('queued', 'running');

drop index built_in_agent_queue;
create index built_in_agent_queue on built_in_agent_runs (ambient, created_at, id) where status in ('queued', 'running');
