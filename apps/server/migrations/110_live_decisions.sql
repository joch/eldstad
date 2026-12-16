-- Retain child request reservations on moderated messages too.
alter table messages add column live_request_id uuid;
create unique index webhook_live_request on messages (webhook_id, live_request_id)
    where live_request_id is not null;
