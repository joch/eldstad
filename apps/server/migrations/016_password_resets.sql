create table password_resets (
    user_id text references "user" (id) on delete cascade,
    source text check (source in ('operator', 'email')),
    secret_digest text not null unique check (secret_digest ~ '^[a-f0-9]{64}$'),
    issued_at timestamptz not null,
    expires_at timestamptz not null,
    primary key (user_id, source)
);
