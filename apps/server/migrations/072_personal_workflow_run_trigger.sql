alter table personal_agent_runs
    add column manually_triggered boolean not null default false,
    add check (not manually_triggered or task_id is not null);

alter table personal_agent_tasks
    add check (settings->>'recurrence' is distinct from 'manual' or next_run_at is null);

drop index personal_agent_task_occurrence;
create unique index personal_agent_task_occurrence on personal_agent_runs (workspace_id, user_id, task_id, scheduled_for)
    where task_id is not null and not manually_triggered;
