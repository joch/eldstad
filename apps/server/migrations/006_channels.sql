alter table channels add column visibility text not null default 'workspace'
    check (visibility in ('workspace', 'private'));

-- Preserve existing membership boundaries for channels outside the default conversation.
update channels as channel
set visibility = 'private'
from workspaces as workspace
where channel.workspace_id = workspace.id and channel.id is distinct from workspace.default_channel_id;
