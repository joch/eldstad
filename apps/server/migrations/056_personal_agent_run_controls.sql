alter table personal_agent_runs
    drop constraint personal_agent_runs_status_check,
    add constraint personal_agent_runs_status_check
        check (status in ('queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled')),
    add column retryable boolean not null default false check (not retryable or (status = 'failed' and task_id is null));
