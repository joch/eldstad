alter table channel_webhooks
    alter column secret_digest drop not null,
    add column deleted_at timestamptz,
    add check ((deleted_at is null) = (secret_digest is not null));
