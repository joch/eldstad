-- NULL preserves mentions plus optional followed-thread Web Push.
alter table workspace_members add column default_channel_push text
    check (default_channel_push in ('all', 'mentions', 'muted'));
