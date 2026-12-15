-- Keep request IDs reserved even after moderation removes the visible message.
alter table messages
    add column decision_request_id uuid,
    add column decision jsonb,
    add constraint message_decision_sender check (
        (decision_request_id is null and decision is null) or
        (decision_request_id is not null and webhook_id is not null and
            (decision is not null) = (deleted_at is null))
    );
create unique index webhook_decision_request on messages (webhook_id, decision_request_id)
    where decision_request_id is not null;
