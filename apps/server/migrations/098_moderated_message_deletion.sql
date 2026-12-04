alter table messages
    drop constraint messages_check1,
    drop constraint messages_check5,
    drop constraint messages_deleted_content_check,
    add constraint messages_webhook_content_check
        check ((slack_content is not null) = (webhook_id is not null and deleted_at is null)),
    add constraint messages_body_check
        check (length(body) <= 8000 and (length(body) > 0 or author_id is not null or deleted_at is not null)),
    add constraint messages_deleted_content_check check (
        deleted_at is null or (
            not is_handoff and body = '' and slack_content is null
            and edited_at is null and edit_version = 0
            and original_body_digest is null and original_reference_digest is null
        )
    );
