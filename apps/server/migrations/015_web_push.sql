create table push_subscriptions (
    id uuid primary key default gen_random_uuid(),
    binding_id uuid not null default gen_random_uuid(),
    user_id text not null references "user" (id) on delete cascade,
    endpoint text not null unique check (length(endpoint) between 1 and 2048),
    p256dh text not null check (length(p256dh) = 87),
    auth text not null check (length(auth) = 22)
);

create index push_subscriptions_user on push_subscriptions (user_id);

create table mention_push_jobs (
    id uuid primary key default gen_random_uuid(),
    subscription_id uuid not null references push_subscriptions (id) on delete cascade,
    binding_id uuid not null,
    channel_id uuid not null,
    message_id uuid not null,
    run_after timestamptz not null default clock_timestamp(),
    expires_at timestamptz not null default (clock_timestamp() + interval '15 minutes'),
    attempts int not null default 0 check (attempts between 0 and 5),
    unique (subscription_id, message_id),
    foreign key (channel_id, message_id) references messages (channel_id, id) on delete cascade
);

create index mention_push_jobs_due on mention_push_jobs (run_after, id);
create index mention_push_jobs_expiration on mention_push_jobs (expires_at);
