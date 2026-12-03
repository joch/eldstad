create table native_push_subscriptions (
    id uuid primary key default gen_random_uuid(),
    binding_id uuid not null default gen_random_uuid(),
    user_id text not null references "user" (id) on delete cascade,
    session_id text not null references "session" (id) on delete cascade,
    installation_id uuid not null unique,
    token text not null unique check (token ~ '^([0-9a-f]{2}){16,128}$')
);

create index native_push_subscriptions_user on native_push_subscriptions (user_id);
create index native_push_subscriptions_session on native_push_subscriptions (session_id);

alter table mention_push_jobs
    alter column subscription_id drop not null,
    add column native_subscription_id uuid references native_push_subscriptions (id) on delete cascade,
    add unique (native_subscription_id, message_id),
    add check (
        (subscription_id is not null and native_subscription_id is null)
        or (subscription_id is null and native_subscription_id is not null and message_id is not null)
    );

alter table message_mention_recipients add column native_push_queued boolean not null default false;
