alter table channels
    add column posting_policy text not null default 'everyone'
        check (posting_policy in ('everyone', 'moderators'));
