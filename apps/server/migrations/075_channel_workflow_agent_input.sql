alter table built_in_agent_runs
    add column workflow_input jsonb,
    add constraint built_in_agent_runs_workflow_root check (
        workflow_input is null or (trigger_message_id = thread_id and jsonb_typeof(workflow_input) = 'object')
    );
