create table passkey (
    id text primary key,
    name text,
    "publicKey" text not null,
    "userId" text not null references "user" (id) on delete cascade,
    "credentialID" text not null unique,
    -- WebAuthn uses an unsigned 32-bit counter, which the adapter reads as a JavaScript number.
    counter double precision not null check (counter between 0 and 4294967295 and counter = trunc(counter)),
    "deviceType" text not null,
    "backedUp" boolean not null,
    transports text,
    "createdAt" timestamptz,
    aaguid text
);

create index passkey_by_user_id on passkey ("userId");
