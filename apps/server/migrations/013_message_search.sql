create index message_body_search on messages
    using gin (to_tsvector('simple', body));

create index published_attachment_name_search on message_attachments
    using gin (to_tsvector('simple', regexp_replace(file_name, '[^[:alnum:]]+', ' ', 'g')))
    where message_id is not null;
