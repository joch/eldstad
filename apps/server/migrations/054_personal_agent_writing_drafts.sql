alter table personal_agent_runs
  add column writing_draft jsonb check (writing_draft is null or (status = 'succeeded' and jsonb_typeof(writing_draft) = 'object')),
  add column writing_draft_input jsonb check (jsonb_typeof(writing_draft_input) = 'object');
