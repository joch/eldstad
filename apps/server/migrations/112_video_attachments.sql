alter table message_attachments
    drop constraint message_attachments_content_type_check,
    add constraint message_attachments_content_type_check check (content_type in (
        'application/octet-stream', 'application/pdf', 'image/gif', 'image/jpeg', 'image/png', 'image/webp',
        'video/mp4', 'video/quicktime', 'video/webm'
    ));
