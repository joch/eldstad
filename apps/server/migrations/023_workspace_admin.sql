alter table workspace_members
    drop constraint workspace_members_role_check,
    add constraint workspace_members_role_check check (role in ('owner', 'admin', 'member'));
