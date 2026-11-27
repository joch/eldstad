alter table workspaces
    add column personal_agent_provider_kind text,
    add column personal_agent_model text,
    add constraint workspace_personal_agent_model check (
        (personal_agent_provider_kind is null and personal_agent_model is null)
        or (
            personal_agent_provider_kind is not null
            and personal_agent_provider_kind in ('openai', 'opper')
            and personal_agent_model is not null
            and char_length(personal_agent_model) between 1 and 200
        )
    );
