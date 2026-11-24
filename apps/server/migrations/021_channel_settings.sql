alter table channel_events
    drop constraint channel_events_kind_check,
    add check (kind in ('message.created', 'message.updated', 'read.updated', 'handoff.updated',
        'share.updated', 'follow.updated', 'reaction.updated', 'channel.updated'));
