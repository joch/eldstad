alter table built_in_agent_runs
    add column ambient boolean not null default false,
    add column member_join boolean not null default false,
    drop constraint built_in_agent_runs_status_check,
    drop constraint built_in_agent_runs_check2,
    add constraint built_in_agent_runs_status_check
        check (status in ('queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'skipped')),
    add constraint built_in_agent_runs_reply_check
        check ((reply_message_id is null or status = 'succeeded')
            and (status <> 'succeeded' or member_join or reply_message_id is not null)),
    add constraint built_in_agent_runs_automatic_check
        check ((not (ambient or member_join) or (workflow_input is null and status <> 'waiting_approval'))
            and (ambient or member_join or status <> 'skipped')
            and (not member_join or (not ambient and thread_id = trigger_message_id)));

create index built_in_agent_listening_thread on built_in_agent_runs (channel_id, thread_id)
    where ambient and status in ('queued', 'running');

drop index built_in_agent_queue;
create index built_in_agent_queue on built_in_agent_runs ((ambient or member_join), created_at, id)
    where status in ('queued', 'running');
