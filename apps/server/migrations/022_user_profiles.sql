alter table workspaces
    add column profile_version bigint not null default 0 check (profile_version >= 0);

create table user_avatars (
    user_id text primary key references "user" (id) on delete cascade,
    id uuid not null unique,
    content_type text not null check (content_type in ('image/png', 'image/jpeg', 'image/webp')),
    bytes bytea not null check (octet_length(bytes) between 1 and 262144)
);
