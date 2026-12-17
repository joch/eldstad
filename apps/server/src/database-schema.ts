import type {
  AgentApprovalDraftEdits, AgentOAuthScope, AgentScope, AiProviderKind, BuiltInAgentListenEvent,
  BuiltInAgentProviderInput, BuiltInAgentRun, ChannelCreationPolicy, ChannelKind, ChannelPushMode, DefaultChannelMode,
  ChannelAgentScheduleInput, ChannelAgentWorkflowInput, ChannelPostingPolicy, ChannelSupportCase, ChannelSupportCaseImpact, ChannelSupportWorkflowInput, ChannelVisibility,
  ComposerDraftContent, MessageReactionEmoji, ModerationResolutionAction, ScheduledChannelAgentPageReadReason, ScheduledChannelAgentRun, ScheduledChannelAgentRunEvent,
  ScheduledChannelAgentRunErrorCode, SlackMessageContent, WorkspaceMember, WorkspaceSignupMode,
} from "@eldstad/protocol";
import type { ColumnType, Generated, Kysely } from "kysely";
import type { DecisionRecord } from "./decisions.js";
import type { ApprovalRecord } from "./mcp-agent-approval-store.js";
import type { SignInMethod } from "./sign-in-methods.js";

type Sequence = ColumnType<string, string | number | bigint, string | number | bigint>;
export type PasswordResetSource = "operator" | "email";

type ModerationReportRow = {
  id: Generated<string>;
  workspace_id: string;
  reporter_id: string;
  reporter_name: string;
  target_user_id: string;
  target_user_name: string;
  message_channel_id: string | null;
  message_id: string | null;
  message_body: string | null;
  message_created_at: Date | null;
  message_has_attachments: boolean | null;
  profile_title: string | null;
  profile_team: string | null;
  profile_about: string | null;
  reason: string;
  created_at: Generated<Date>;
  resolved_at: Generated<Date | null>;
  resolution_action: Generated<ModerationResolutionAction | null>;
  resolution_reason: Generated<string | null>;
  resolved_by: Generated<string | null>;
  resolved_by_name: Generated<string | null>;
};

type MessageRow = {
  id: Generated<string>;
  channel_id: string;
  author_id: string | null;
  agent_id: string | null;
  system_kind: Generated<"workspace_join" | null>;
  workspace_join_user_id: Generated<string | null>;
  is_handoff: Generated<boolean>;
  is_guest: Generated<boolean>;
  body: string;
  forum_title: Generated<string | null>;
  original_forum_title_digest: Generated<string | null>;
  forum_closed: Generated<boolean>;
  original_forum_tag_ids: Generated<string[]>;
  created_at: Generated<Date>;
  edited_at: Generated<Date | null>;
  deleted_at: Generated<Date | null>;
  pinned_at: Generated<Date | null>;
  edit_version: Generated<number>;
  link_preview_removed: Generated<boolean>;
  original_body_digest: Generated<string | null>;
  original_reference_digest: Generated<string | null>;
  sequence: Sequence;
  thread_id: string | null;
  idempotency_key: string;
  webhook_id: string | null;
  slack_content: SlackMessageContent | null;
  decision: Generated<DecisionRecord | null>;
  live_request_id: Generated<string | null>;
  decision_request_id: Generated<string | null>;
  webhook_delivery_key: string | null;
  channel_share_id: string | null;
  federation_grant_id: Generated<string | null>;
  federated_author_id: string | null;
  federated_author_name: string | null;
};

export type AttachmentRow = {
  channel_id: string;
  id: string;
  object_key: Generated<string>;
  uploader_id: string;
  file_name: string;
  size: number;
  content_type: string;
  digest: string;
  uploaded_at: Date | null;
  expires_at: Generated<Date | null>;
  cleanup_after: Generated<Date | null>;
  message_id: string | null;
  position: number | null;
};

export type MessageReferenceRow = {
  channel_id: string;
  message_id: string;
  start_offset: number;
  end_offset: number;
  user_id: string | null;
  target_channel_id: string | null;
  role_id: string | null;
  role_recipient_ids: string[] | null;
  agent_id: string | null;
};

export type BuiltInAgentRecord = {
  workspace_id: string; channel_id: string; agent_id: string; revision: string; enabled: boolean; instructions: string;
  provider_kind: BuiltInAgentProviderInput["kind"]; provider_model: string;
  web: boolean; listen_subscriptions: Record<string, BuiltInAgentListenEvent[]>;
  max_run_turns: number | null; run_timeout_seconds: number | null;
};
export type BuiltInAgentConnectorRecord = {
  agent_id: string; url: string; position: number; tools: string[]; token: string | null;
  oauth_state: string | null; oauth_needs_reconnect: boolean;
};
export type ChannelAgentScheduleRecord = {
  agent_id: string; channel_id: string; configured_by: string;
  recurrence: ChannelAgentScheduleInput["recurrence"]; local_time: string; time_zone: string; weekday: number | null;
  prompt: string | null; paused: boolean; next_run_at: Date | null; occurrence_id: string;
  claim_id: string | null; claim_until: Date | null;
  last_run_at: Date | null; last_error: string | null; last_succeeded_for: Date | null;
  config_revision: Generated<string>;
};
export type ChannelAgentScheduleRunRecord = {
  id: string; agent_id: string; channel_id: string; scheduled_for: Date; started_at: Generated<Date>; lease_until: Date | null;
  finished_at: Generated<Date | null>; status: Generated<ScheduledChannelAgentRun["status"]>;
  provider: AiProviderKind; model: string; turns: Generated<number>; max_turns: number; timeout_ms: number;
  event_count: Generated<number>; error_code: Generated<ScheduledChannelAgentRunErrorCode | null>;
  error_message: Generated<string | null>; message_id: Generated<string | null>;
  trigger: Generated<ScheduledChannelAgentRun["trigger"]>; requester_id: Generated<string | null>;
  agent_revision: Generated<string | null>; schedule_revision: Generated<string | null>; anchor_at: Generated<Date | null>;
  preview_body: Generated<string | null>; published_at: Generated<Date | null>;
};
type ChannelAgentScheduleRunEventRecord = {
  run_id: string; id: number; at: Generated<Date>; type: ScheduledChannelAgentRunEvent["type"];
  turn: number | null; tool: string | null; duration_ms: number | null; outcome: NonNullable<ScheduledChannelAgentRunEvent["outcome"]> | null;
  page_url: string | null; page_reason: ScheduledChannelAgentPageReadReason | null;
};
export type BuiltInAgentOAuthFlow = {
  id: string; state_digest: string; user_id: string; channel_id: string; agent_id: string | null; url: string;
  status: "pending" | "exchanging" | "connected" | "failed"; secret: string | null; expires_at: Date;
};

export type ChannelWorkflowAgentInput = {
  workflowId: string;
  label: string;
  prompt: string;
  fields: { id: string; label: string; value: string | number | boolean }[];
};

export type ChannelAgentListenTrigger =
  | { type: "channel_message" | "thread_reply" | "member_join" }
  | { type: "message_edit"; editVersion: number }
  | { type: "reaction"; emoji: string; added: boolean };

export type BuiltInAgentRunRecord = {
  id: string; agent_id: string; channel_id: string; thread_id: string; trigger_message_id: string; requester_id: string;
  revision: string; status: BuiltInAgentRun["status"]; error: string | null; reply_message_id: string | null;
  created_at: Date;
  claim_id: string | null; claim_until: Date | null; claim_started_at: Date | null; retryable: boolean; steering_version: number;
  workflow_input: ChannelWorkflowAgentInput | null;
  listen_event: ChannelAgentListenTrigger | null;
  listen_event_sequence: string | null;
};

export type CompanyOidcRecord = {
  workspace_id: string; id: string; revision: string; name: string; issuer: string; client_id: string; client_secret: string;
  tested_by: string | null; required: boolean; emergency_owner_id: string | null;
};

export interface Tables {
  installation: { id: Generated<string> };
  user: { id: string; name: string; email: string; emailVerified: Generated<boolean>; twoFactorEnabled: Generated<boolean>; updatedAt: Generated<Date> };
  user_avatars: { user_id: string; id: string; content_type: string; bytes: Buffer };
  account: { id: string; userId: string; accountId: string; providerId: string; password: string | null; updatedAt: Generated<Date> };
  session: { id: string; userId: string; token: string; userAgent: string | null; createdAt: Date; expiresAt: Date; oidcProviderId: Generated<string | null> };
  passkey: { id: string; userId: string; credentialID: string };
  verification: { id: string; identifier: string; value: string; expiresAt: Date; passwordProof: Generated<string | null> };
  workspace_company_oidc: CompanyOidcRecord;
  channel_guest_invites: {
    id: Generated<string>; channel_id: string; email: string; secret_digest: string | null; created_by: string;
    expires_at: Generated<Date>; verification_digest: Generated<string | null>; verification_issued_at: Generated<Date | null>;
    verification_expires_at: Generated<Date | null>; accepted_by: Generated<string | null>; revoked_at: Generated<Date | null>;
  };
  guest_channel_access: { user_id: string; channel_id: string; joined_at: Generated<Date>; joined_sequence: Sequence;
    read_through: Sequence; revoked_at: Generated<Date | null> };
  password_resets: { user_id: string; source: PasswordResetSource; secret_digest: string; issued_at: Date; expires_at: Date };
  workspaces: {
    id: Generated<string>;
    installation_id: string;
    slug: string;
    name: string;
    demo: Generated<boolean>;
    default_channel_id: string | null;
    join_announcement_channel_id: Generated<string | null>;
    channel_creation_policy: Generated<ChannelCreationPolicy>;
    community_mode: Generated<boolean>;
    community_channel_agents_enabled: Generated<boolean>;
    community_rules_url: Generated<string | null>;
    community_privacy_url: Generated<string | null>;
    community_abuse_contact_url: Generated<string | null>;
    community_rules_text: Generated<string | null>;
    community_privacy_text: Generated<string | null>;
    signup_mode: Generated<WorkspaceSignupMode>;
    signup_domains: Generated<string[]>;
    sign_in_methods: Generated<SignInMethod[]>;
    personal_agent_provider_kind: Generated<AiProviderKind | null>;
    personal_agent_model: Generated<string | null>;
    profile_version: Generated<string>;
  };
  workspace_logos: { workspace_id: string; id: string; content_type: string; bytes: Buffer };
  workspace_moderation_reports: ModerationReportRow;
  workspace_emojis: {
    id: string; workspace_id: string; name: string; content_type: string; bytes: Buffer; retired_at: Date | null;
  };
  workspace_members: {
    workspace_id: string;
    user_id: string;
    role: WorkspaceMember["role"];
    joined_at: Generated<Date>;
    revoked_at: Date | null;
    default_channel_push: DefaultChannelMode | null;
    followed_thread_push: Generated<boolean>;
    moderation_report_push: Generated<boolean>;
    profile_title: Generated<string>;
    profile_team: Generated<string>;
    profile_email: Generated<string>;
    profile_phone: Generated<string>;
    profile_about: Generated<string>;
  };
  workspace_custom_roles: {
    id: Generated<string>;
    workspace_id: string;
    name: string;
    handle: string;
    retired_at: Generated<Date | null>;
  };
  workspace_custom_role_members: { workspace_id: string; role_id: string; user_id: string };
  workspace_invites: {
    id: Generated<string>;
    workspace_id: string;
    email: string;
    secret_digest: string | null;
    created_by: string;
    created_at: Generated<Date>;
    expires_at: Generated<Date>;
    accepted_at: Date | null;
    accepted_by: string | null;
    cancelled_at: Date | null;
    smtp_attempted_at: Generated<Date | null>;
  };
  workspace_invite_links: {
    id: Generated<string>;
    workspace_id: string;
    secret_digest: string | null;
    created_by: string;
    created_at: Generated<Date>;
    expires_at: Date;
    max_joins: number;
    join_count: Generated<number>;
    revoked_at: Date | null;
  };
  workspace_signup_verifications: {
    workspace_id: string;
    email: string;
    invite_link_id: string | null;
    secret_digest: string | null;
    issued_at: Date;
    expires_at: Date;
  };
  channel_groups: { id: Generated<string>; workspace_id: string; creator_id: string; name: string; sidebar_position: number };
  federation_relationships: {
    id: string; workspace_id: string; side: "host" | "partner"; channel_id: string | null; peer_installation_id: string;
    peer_origin: string; peer_name: string; expires_at: Date;
    state: "pending" | "approving" | "active" | "declining" | "declined" | "disconnecting" | "disconnected" | "expired";
  };
  federation_participants: {
    id: string; relationship_id: string; side: "host" | "partner"; subject_id: string; name: string;
    state: "invited" | "joining" | "active" | "removing" | "removed" | "declined" | "expired";
  };
  joined_channel_access: { joined_channel_id: string; workspace_id: string; user_id: string; grant_id: string | null;
    subject_id: string | null; peer_installation_id: string | null };
  joined_channels: { id: string; workspace_id: string; owner_id: string; revoked_at: Date | null; group_id: string | null; relationship_id: string | null };
  channels: {
    group_id: Generated<string | null>;
    id: Generated<string>;
    workspace_id: string;
    name: string;
    description: Generated<string>;
    visibility: Generated<ChannelVisibility>;
    kind: Generated<ChannelKind>;
    posting_policy: Generated<ChannelPostingPolicy>;
    event_sequence: Generated<string>;
    archived_at: Generated<Date | null>;
    direct_user_low: Generated<string | null>;
    direct_user_high: Generated<string | null>;
    direct_group_ids: Generated<string[] | null>;
  };
  channel_members: {
    channel_id: string; user_id: string; role: Generated<"owner" | "member">;
    dm_closed_through: Generated<string | null>; push_mode: Generated<ChannelPushMode>;
  };
  channel_shares: {
    managed: Generated<boolean>;
    id: Generated<string>;
    channel_id: string;
    invite_digest: string | null;
    access_digest: string | null;
    expires_at: Generated<Date>;
    peer_id: string | null;
    peer_name: string | null;
    start_sequence: Sequence | null;
    revoked_at: Date | null;
  };
  channel_webhooks: {
    id: Generated<string>;
    channel_id: string;
    name: string;
    secret_digest: string | null;
    created_at: Generated<Date>;
    rotated_at: Date | null;
    deleted_at: Date | null;
  };
  channel_support_workflows: {
    id: Generated<string>;
    channel_id: string;
    position: Generated<number>;
    agent_id: string;
    label: string;
    placement: ChannelSupportWorkflowInput["placement"];
    audience: ChannelSupportWorkflowInput["audience"];
    ask_impact: boolean;
    enabled: boolean;
  };
  channel_support_cases: {
    channel_id: string;
    thread_id: string;
    workflow_id: string | null;
    workflow_label: string | null;
    number: Generated<number>;
    requester_id: string;
    assignee_id: string | null;
    idempotency_key: string;
    subject: string;
    description: string;
    impact: ChannelSupportCaseImpact | null;
    status: ChannelSupportCase["status"];
    created_at: Generated<Date>;
  };
  channel_agent_workflows: {
    id: Generated<string>;
    channel_id: string;
    agent_id: string;
    position: Generated<number>;
    label: string;
    placement: ChannelAgentWorkflowInput["placement"];
    audience: ChannelAgentWorkflowInput["audience"];
    enabled: boolean;
    prompt: string;
    fields: ColumnType<ChannelAgentWorkflowInput["fields"], string, string>;
  };
  channel_agent_workflow_starts: {
    channel_id: string;
    workflow_id: string;
    requester_id: string;
    idempotency_key: string;
    values_digest: string;
    run_id: string;
  };
  agents: {
    id: Generated<string>;
    owner_id: string;
    name: string;
    secret_digest: string | null;
    scopes: Generated<AgentScope[]>;
    created_at: Generated<Date>;
    revoked_at: Date | null;
    built_in: Generated<boolean>;
    mention_sequence: Generated<string>;
    public_channel_workspace_id: Generated<string | null>;
  };
  agent_channel_grants: { channel_id: string; agent_id: string; revoked_at: Generated<Date | null> };
  agent_oauth_grants: {
    id: Generated<string>; agent_id: string; client_id: string; client_name: string; scopes: AgentOAuthScope[];
    created_at: Generated<Date>; revoked_at: Generated<Date | null>;
  };
  agent_mention_events: {
    id: Generated<string>; agent_id: string; sequence: string; channel_id: string; message_id: string;
    channel_sequence: string; created_at: Generated<Date>;
  };
  built_in_agent_settings: BuiltInAgentRecord;
  built_in_agent_connectors: BuiltInAgentConnectorRecord;
  built_in_agent_oauth_flows: Omit<BuiltInAgentOAuthFlow, "id"> & { id: Generated<string> };
  built_in_agent_avatars: { agent_id: string; id: string; content_type: string; bytes: Buffer };
  channel_agent_schedules: ChannelAgentScheduleRecord;
  channel_agent_schedule_runs: ChannelAgentScheduleRunRecord;
  channel_agent_schedule_run_events: ChannelAgentScheduleRunEventRecord;
  built_in_agent_runs: Omit<BuiltInAgentRunRecord,
    "id" | "status" | "created_at" | "claim_started_at" | "retryable" | "steering_version" | "workflow_input" | "listen_event" | "listen_event_sequence"> & {
    id: Generated<string>; status: Generated<BuiltInAgentRun["status"]>; created_at: Generated<Date>; retryable: Generated<boolean>;
    claim_started_at: Generated<Date | null>;
    steering_version: Generated<number>; workflow_input: Generated<ChannelWorkflowAgentInput | null>;
    listen_event: Generated<ChannelAgentListenTrigger | null>; listen_event_sequence: Generated<string | null>;
  };
  built_in_agent_steering: { channel_id: string; message_id: string; run_id: string };
  agent_tool_approvals: Omit<ApprovalRecord, "id" | "decision" | "expires_at" | "draft_edits"> & {
    id: Generated<string>; ordinal: Generated<string>; decision: Generated<ApprovalRecord["decision"]>;
    draft_edits: Generated<AgentApprovalDraftEdits | null>;
    expires_at: Generated<Date>; built_in_run_id: string | null; personal_run_id: string | null;
  };
  agent_handoffs: {
    id: Generated<string>;
    channel_id: string;
    message_id: string;
    thread_id: string;
    source_agent_id: string;
    recipient_id: string;
    summary: string;
    request: string;
    refs: string[];
    idempotency_key: string;
    picked_up_agent_id: string | null;
    picked_up_at: Date | null;
    reply_message_id: string | null;
    activity_read: Generated<boolean>;
  };
  messages: MessageRow;
  forum_tags: { channel_id: string; id: Generated<string>; name: string };
  message_forum_tags: { channel_id: string; message_id: string; tag_id: string };
  message_attachments: AttachmentRow;
  attachment_removals: { object_key: string; cleanup_after: Generated<Date> };
  message_references: MessageReferenceRow;
  message_mention_recipients: {
    channel_id: string;
    message_id: string;
    user_id: string;
    first_mentioned_at: Generated<Date | null>;
    active: Generated<boolean>;
    unread_edit: Generated<boolean>;
    activity_read: Generated<boolean>;
    push_queued: Generated<boolean>;
    native_push_queued: Generated<boolean>;
  };
  push_subscriptions: {
    id: Generated<string>;
    binding_id: Generated<string>;
    user_id: string;
    endpoint: string;
    p256dh: string;
    auth: string;
  };
  native_push_subscriptions: {
    id: Generated<string>;
    binding_id: Generated<string>;
    user_id: string;
    session_id: string;
    installation_id: string;
    token: string | null;
    preview_key: Generated<Buffer | null>;
    relay_instance_id: Generated<string | null>;
    relay_registration_id: Generated<string | null>;
    relay_workspace_id: Generated<string | null>;
  };
  workspace_push_relays: {
    instance_id: Generated<string>;
    workspace_id: string;
    workspace_origin: string;
    relay_origin: string;
    credential: string;
    state: Generated<"pending" | "connected" | "disconnecting">;
    retry_at: Generated<Date>;
  };
  workspace_push_relay_pairings: {
    installation_id: string;
    ticket_digest: Buffer;
    instance_id: string;
    user_id: string;
    session_id: string;
    registration_id: Generated<string | null>;
    workspace_slot: Generated<string | null>;
    activated_at: Generated<Date | null>;
    expires_at: Date;
  };
  workspace_push_relay_destinations: {
    reference: string;
    user_id: string;
    channel_id: string;
    message_id: string;
    expires_at: Generated<Date>;
  };
  workspace_push_relay_revocations: {
    registration_id: string;
    instance_id: string;
    retry_at: Generated<Date>;
    expires_at: Generated<Date>;
  };
  mention_push_jobs: {
    id: Generated<string>;
    subscription_id: Generated<string | null>;
    native_subscription_id: Generated<string | null>;
    binding_id: string;
    channel_id: string | null;
    message_id: string | null;
    report_id: string | null;
    followed_thread_eligible: Generated<boolean>;
    channel_message_eligible: Generated<boolean>;
    run_after: Generated<Date>;
    expires_at: Generated<Date>;
    attempts: Generated<number>;
  };
  message_reactions: {
    channel_id: string; message_id: string; user_id: string | null; agent_id: Generated<string | null>;
    emoji: MessageReactionEmoji; custom_emoji_id: string | null;
  };
  saved_messages: { user_id: string; channel_id: string; message_id: string; saved_at: Generated<Date> };
  composer_drafts: {
    user_id: string;
    scope: string;
    local_channel_id: string | null;
    shared_channel_id: string | null;
    thread_id: string | null;
    revision: number;
    content: ComposerDraftContent | null;
    updated_at: Generated<Date>;
  };
  read_positions: { channel_id: string; user_id: string; topic_id: string; through_sequence: Sequence };
  thread_follows: { channel_id: string; user_id: string; thread_id: string; following: boolean };
  channel_events: {
    id: Generated<string>;
    channel_id: string;
    sequence: Sequence;
    kind: "message.created" | "message.updated" | "read.updated" | "handoff.updated" | "share.updated" | "follow.updated" | "reaction.updated" | "channel.updated";
    subject_id: string;
    viewer_id: string | null;
    created_at: Generated<Date>;
  };
}

export type Database = Kysely<Tables>;
