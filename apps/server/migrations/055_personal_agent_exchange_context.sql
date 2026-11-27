alter table personal_agent_runs
    add column exchange_context jsonb check (jsonb_typeof(exchange_context) = 'object');
