alter table messages
    add column deleted_at timestamptz,
    add constraint messages_deleted_content_check check (
        deleted_at is null or (
            author_id is not null and body = '' and slack_content is null
            and edited_at is null and edit_version = 0
            and original_body_digest is null and original_reference_digest is null
        )
    );
