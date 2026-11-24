alter table channels add column archived_at timestamptz;

create table attachment_removals (
    object_key uuid primary key,
    cleanup_after timestamptz not null default clock_timestamp()
);
create index attachment_removals_due on attachment_removals (cleanup_after);
