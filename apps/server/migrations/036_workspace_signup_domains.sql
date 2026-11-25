alter table workspaces
    drop constraint workspaces_signup_mode_check,
    add column signup_domains text[] not null default '{}',
    add check (signup_mode in ('invite', 'open', 'domains')),
    add check (cardinality(signup_domains) <= 50 and (signup_mode <> 'domains' or cardinality(signup_domains) > 0));
