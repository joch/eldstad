create table workspace_company_oidc (
    workspace_id uuid primary key references workspaces (id) on delete cascade,
    id text not null unique,
    revision uuid not null,
    name text not null,
    issuer text not null,
    client_id text not null,
    client_secret text not null,
    tested_by text references "user" (id) on delete restrict,
    required boolean not null default false,
    emergency_owner_id text references "user" (id) on delete restrict,
    check (not required or (tested_by is not null and emergency_owner_id is not null and tested_by <> emergency_owner_id))
);

alter table "session" add column "oidcProviderId" text;
