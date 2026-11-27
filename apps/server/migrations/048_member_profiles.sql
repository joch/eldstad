alter table workspace_members
    add column profile_title text not null default '' check (char_length(profile_title) <= 80),
    add column profile_team text not null default '' check (char_length(profile_team) <= 80),
    add column profile_email text not null default '' check (char_length(profile_email) <= 120),
    add column profile_phone text not null default '' check (char_length(profile_phone) <= 40),
    add column profile_about text not null default '' check (char_length(profile_about) <= 500);
