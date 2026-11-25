alter table workspaces
    add column sign_in_methods text[] not null default array['password', 'passkey', 'google', 'companySso'],
    add check (cardinality(sign_in_methods) > 0 and sign_in_methods <@ array['password', 'passkey', 'google', 'companySso']);
