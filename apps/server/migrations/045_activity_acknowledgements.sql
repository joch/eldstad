alter table message_mention_recipients add column activity_read boolean not null default false;
alter table agent_handoffs add column activity_read boolean not null default false;
