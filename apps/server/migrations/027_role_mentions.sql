alter table message_references
    drop constraint message_references_check1,
    add column role_id uuid references workspace_custom_roles (id),
    add column role_recipient_ids text[],
    add constraint message_references_one_target check (num_nonnulls(user_id, target_channel_id, role_id) = 1),
    add constraint message_references_role_audience check ((role_id is null) = (role_recipient_ids is null));

create table message_mention_recipients (
    channel_id uuid not null,
    message_id uuid not null,
    user_id text not null references "user" (id) on delete cascade,
    first_mentioned_at timestamptz,
    active boolean not null default false,
    unread_edit boolean not null default false,
    push_queued boolean not null default false,
    primary key (channel_id, message_id, user_id),
    foreign key (channel_id, message_id) references messages (channel_id, id) on delete cascade,
    check (not active or first_mentioned_at is not null),
    check (not unread_edit or active)
);

create index message_mention_recipients_inbox on message_mention_recipients (user_id, first_mentioned_at desc)
    where active;

insert into message_mention_recipients (channel_id, message_id, user_id, first_mentioned_at, active)
select distinct reference.channel_id, reference.message_id, reference.user_id, message.created_at, true
from message_references as reference
join messages as message on (message.channel_id, message.id) = (reference.channel_id, reference.message_id)
where reference.user_id is not null and reference.user_id is distinct from message.author_id;

insert into message_mention_recipients (channel_id, message_id, user_id, push_queued)
select distinct job.channel_id, job.message_id, subscription.user_id, true
from mention_push_jobs as job
join push_subscriptions as subscription on (subscription.id, subscription.binding_id) = (job.subscription_id, job.binding_id)
on conflict (channel_id, message_id, user_id) do update set push_queued = true;
