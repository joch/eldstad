alter table native_push_subscriptions
    add column preview_key bytea check (octet_length(preview_key) = 32);
