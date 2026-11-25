alter table "user" add column "twoFactorEnabled" boolean not null default false;
alter table verification add column "passwordProof" text check ("passwordProof" ~ '^[a-f0-9]{64}$');

create table "twoFactor" (
    id text primary key,
    "userId" text not null unique references "user" (id) on delete cascade,
    secret text not null,
    "backupCodes" text not null,
    verified boolean not null default true,
    "failedVerificationCount" integer not null default 0 check ("failedVerificationCount" >= 0),
    "lockedUntil" timestamptz
);
