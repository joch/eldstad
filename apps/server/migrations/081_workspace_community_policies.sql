alter table workspaces
    add column community_rules_text text check (char_length(community_rules_text) between 1 and 12000),
    add column community_privacy_text text check (char_length(community_privacy_text) between 1 and 12000),
    add constraint workspaces_community_rules_source_check check (community_rules_text is null or community_rules_url is null),
    add constraint workspaces_community_privacy_source_check check (community_privacy_text is null or community_privacy_url is null);
