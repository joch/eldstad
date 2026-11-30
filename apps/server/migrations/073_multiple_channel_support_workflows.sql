alter table channel_support_workflows
    add column id uuid not null default gen_random_uuid(),
    add column position integer generated always as identity,
    drop constraint channel_support_workflows_pkey,
    add primary key (id);

create index channel_support_workflows_channel_order_idx on channel_support_workflows(channel_id, position);

-- Case metadata records its original workflow even if that workflow is later removed.
alter table channel_support_cases
    add column workflow_id uuid,
    add column workflow_label text;

update channel_support_cases as support_case
set workflow_id = workflow.id, workflow_label = workflow.label
from channel_support_workflows as workflow
where workflow.channel_id = support_case.channel_id;
