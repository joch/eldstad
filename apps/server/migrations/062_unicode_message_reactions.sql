alter table message_reactions
    drop constraint message_reactions_emoji_check,
    add constraint message_reactions_emoji_check check (char_length(emoji) between 1 and 32);
