alter table channel_agent_schedule_run_events
    add column page_url text check (
        length(page_url) between 1 and 2000 and page_url ~ '^https://[^/@?#[:space:]]+(/[^?#[:space:]]*)?$'
    ),
    add column page_reason text check (page_reason in ('invalid_url', 'link_not_allowed', 'fetch_failed')),
    add constraint channel_agent_run_events_page_details_check check (
        (page_url is null and page_reason is null)
        or (type = 'tool_finished' and tool is not distinct from 'read_public_page')
    );
