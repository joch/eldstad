alter table workspace_members add column followed_thread_push boolean not null default false;

alter table mention_push_jobs add column followed_thread_eligible boolean not null default false;
