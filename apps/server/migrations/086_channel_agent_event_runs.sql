alter table built_in_agent_runs
    add column listen_event jsonb,
    add column listen_event_sequence bigint;

update built_in_agent_runs as run
set listen_event_sequence = message.sequence,
    listen_event = jsonb_build_object('type', case
        when run.member_join then 'member_join'
        when message.thread_id is null then 'channel_message'
        else 'thread_reply'
    end)
from messages as message
where (run.ambient or run.member_join)
    and message.channel_id = run.channel_id and message.id = run.trigger_message_id;

drop index built_in_agent_queue;
drop index built_in_agent_listening_thread;

alter table built_in_agent_runs
    drop constraint built_in_agent_runs_reply_check,
    drop constraint built_in_agent_runs_automatic_check,
    drop constraint built_in_agent_runs_trigger_message_id_agent_id_key,
    drop column ambient,
    drop column member_join,
    add constraint built_in_agent_runs_reply_check
        check ((reply_message_id is null or status = 'succeeded')
            and (status <> 'succeeded' or listen_event is not null or reply_message_id is not null)),
    add constraint built_in_agent_runs_event_check
        check ((listen_event is null) = (listen_event_sequence is null)
            and (listen_event is not null or status <> 'skipped')
            and (listen_event is null or (workflow_input is null and status <> 'waiting_approval'
                and listen_event_sequence > 0 and jsonb_typeof(listen_event) = 'object'
                and coalesce(listen_event ->> 'type' in ('channel_message', 'thread_reply', 'member_join', 'reaction', 'message_edit'), false))));

create unique index built_in_agent_invocation on built_in_agent_runs (trigger_message_id, agent_id)
    where listen_event is null;
create unique index built_in_agent_event_identity on built_in_agent_runs (channel_id, listen_event_sequence, agent_id)
    where listen_event_sequence is not null;
create index built_in_agent_queue on built_in_agent_runs ((listen_event is not null), created_at, id)
    where status in ('queued', 'running');
create index built_in_agent_listening_thread on built_in_agent_runs (channel_id, thread_id)
    where listen_event is not null and status in ('queued', 'running');
