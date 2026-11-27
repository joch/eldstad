create table workspace_logos (
    workspace_id uuid primary key references workspaces (id) on delete cascade,
    id uuid not null unique,
    content_type text not null check (content_type in ('image/png', 'image/jpeg', 'image/webp')),
    bytes bytea not null check (octet_length(bytes) between 1 and 262144)
);
