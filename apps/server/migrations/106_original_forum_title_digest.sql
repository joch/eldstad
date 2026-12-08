alter table messages add column original_forum_title_digest text;
alter table messages add constraint original_forum_title_requires_title
    check (original_forum_title_digest is null or forum_title is not null);
