alter table agent_tool_approvals
    add column draft_edits jsonb,
    add constraint agent_tool_approvals_draft_edits_check
        check (draft_edits is null or (decision = 'approved' and action ? 'draft' and jsonb_typeof(draft_edits) = 'object'));
