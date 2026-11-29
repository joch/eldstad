alter table workspaces
    add column community_rules_url text check (char_length(community_rules_url) between 1 and 2048),
    add column community_privacy_url text check (char_length(community_privacy_url) between 1 and 2048),
    add column community_abuse_contact_url text check (char_length(community_abuse_contact_url) between 1 and 2048);
