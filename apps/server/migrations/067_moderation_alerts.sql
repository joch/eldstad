alter table workspace_members
    add column moderation_report_push boolean not null default false;

alter table mention_push_jobs
    alter column channel_id drop not null,
    alter column message_id drop not null,
    add column report_id uuid references workspace_moderation_reports (id) on delete cascade,
    add unique (subscription_id, report_id),
    add check (
        (channel_id is not null and message_id is not null and report_id is null)
        or (channel_id is null and message_id is null and report_id is not null)
    );

create index mention_push_jobs_report on mention_push_jobs (report_id) where report_id is not null;
