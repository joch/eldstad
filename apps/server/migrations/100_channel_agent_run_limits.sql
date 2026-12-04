alter table built_in_agent_settings
    add column max_run_turns integer check (max_run_turns between 1 and 100),
    add column run_timeout_seconds integer check (run_timeout_seconds between 5 and 600);

alter table built_in_agent_runs
    add column claim_started_at timestamptz;
