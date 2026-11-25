-- Preserve the creation permissions of existing installations.
alter table workspaces add column channel_creation_policy text not null default 'owners'
    check (channel_creation_policy in ('everyone', 'admins', 'owners'));
alter table workspaces alter column channel_creation_policy set default 'everyone';
