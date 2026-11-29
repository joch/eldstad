create index messages_moderation_review_posts on messages (author_id, created_at desc, id desc)
    where author_id is not null and deleted_at is null and agent_id is null and channel_share_id is null;
