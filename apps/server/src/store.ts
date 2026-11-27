import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { carryMessageReferences, maxDirectMessageRecipients, maxWorkspaceInviteDays, maxWorkspaceInviteJoins } from "@eldstad/protocol";
import type {
  AgentApprovalDraftEdits, AgentConnection, AgentToolApproval, ManagedAgentConnection, ManagedAgentCredentials, AgentScope, ChannelCreationPolicy, ChannelMemberChoice, ChannelPeople, ChannelPushMode, ChannelVisibility, ChannelWebhook, ChatAttachment, ChatAuthor, ChatChannel, ChatChannelDirectory, ChatPushPreferences, ChatPushSubscription,
  BuiltInAgentConfig, BuiltInAgentConfigInput, BuiltInAgentProviderInput, BuiltInAgentRun, BuiltInAgentSettings,
  ChatHandoff, ChatMessage, ChatPerson, ChatSearchMatch, ChatSearchResponse, ChatSnapshot, ChatUser, ComposerDraftContent, FederationShare, MarkReadInput, MessageReaction, MessageReactionEmoji,
  MessageReactionPeople,
  EditMessageInput, HandoffActivityEntry, MentionActivityEntry, MessageReference, MessageReferenceChoices, SavedMessage, SendMessageInput, SetReactionInput, SlackMessageContent, SyncedComposerDraft,
  CustomWorkspaceRole, MemberProfile, ProfileDetails, ThreadActivityEntry, WorkspaceChannelGroup, WorkspaceInvite, WorkspaceInviteLink, WorkspaceMember, WorkspaceRole,
  WorkspaceSettings, WorkspaceSignupMode, WorkspaceSummary,
} from "@eldstad/protocol";
import { hashPassword } from "better-auth/crypto";
import { type ColumnType, type Expression, type ExpressionBuilder, type Generated, Kysely, PostgresDialect, sql } from "kysely";
import { DatabaseError, Pool } from "pg";
import { channelAgentHistoryLimit, includeSelectedAgentMessage, recentAgentMessages } from "./agent-conversation.js";
import type { BuiltInAgentMessage } from "./built-in-agent-runtime.js";
import type { McpApprovalAction } from "./mcp-agent-approval.js";
import { approvalDraftEditsAreValid, approvalSummary, changedApproval, decidedCheckpoint, expiredApproval, invalidApprovalDraft, missingApprovalDraft, uncertainAction,
  type ApprovalCheckpoint, type ApprovalDecision, type ApprovalRecord } from "./mcp-agent-approval-store.js";
import { signInMethodFlags, signInMethods, type SignInCapabilities, type SignInMethod, type SignInMethods } from "./sign-in-methods.js";
import { admitsSignupEmail } from "./signup-domains.js";

type Sequence = ColumnType<string, string | number | bigint, string | number | bigint>;
type PasswordResetSource = "operator" | "email";
type ComposerDraftScope = { kind: "local" | "shared"; channelId: string; threadId: string | null };
type MessageRow = {
  id: Generated<string>;
  channel_id: string;
  author_id: string | null;
  agent_id: string | null;
  is_handoff: Generated<boolean>;
  is_guest: Generated<boolean>;
  body: string;
  created_at: Generated<Date>;
  edited_at: Generated<Date | null>;
  deleted_at: Generated<Date | null>;
  pinned_at: Generated<Date | null>;
  edit_version: Generated<number>;
  original_body_digest: Generated<string | null>;
  original_reference_digest: Generated<string | null>;
  sequence: Sequence;
  thread_id: string | null;
  idempotency_key: string;
  webhook_id: string | null;
  slack_content: SlackMessageContent | null;
  webhook_delivery_key: string | null;
  channel_share_id: string | null;
  federated_author_id: string | null;
  federated_author_name: string | null;
};

type AttachmentRow = {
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

type MessageReferenceRow = {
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

type ResolvedReference = MessageReference & { roleRecipients?: string[] };
type RoleAudience = { id: string; name: string; handle: string; recipients: string[] };
type StoredBuiltInAgentSettings = Omit<BuiltInAgentSettings, "providers">;
type BuiltInAgentRecord = {
  workspace_id: string; channel_id: string; agent_id: string; revision: string; enabled: boolean; instructions: string;
  provider_kind: BuiltInAgentProviderInput["kind"]; provider_model: string;
  web: boolean;
};
type BuiltInAgentConnectorRecord = {
  agent_id: string; url: string; position: number; tools: string[]; token: string | null;
  oauth_state: string | null; oauth_needs_reconnect: boolean;
};
type BuiltInAgentOAuthFlow = {
  id: string; state_digest: string; user_id: string; channel_id: string; agent_id: string | null; url: string;
  status: "pending" | "exchanging" | "connected" | "failed"; secret: string | null; expires_at: Date;
};
export type BuiltInAgentOAuthDraft = { flowId: string; userId: string; channelId: string; agentId?: string; url: string };
export type BuiltInAgentOAuthBinding = BuiltInAgentOAuthDraft | { agentId: string; url: string };
type OAuthChange<T> = { value: T; secret?: string; reconnect?: true };
type BuiltInAgentDetails = BuiltInAgentRecord & { name: string; avatar_id: string | null; channel_ids: string[] };

function builtInAgentConfig(settings: BuiltInAgentDetails, connectors: BuiltInAgentConnectorRecord[]): BuiltInAgentConfig {
  const { agent_id, name, channel_id, channel_ids, enabled, instructions, web, provider_kind, provider_model, avatar_id } = settings;
  return {
    id: agent_id, name, channelId: channel_id, channelIds: channel_ids, enabled, instructions, web,
    provider: { kind: provider_kind, model: provider_model },
    ...(avatar_id && { avatarId: avatar_id }),
    connectors: connectors.map(({ url, tools, token, oauth_state, oauth_needs_reconnect }) => ({
      url, tools, hasToken: Boolean(token),
      ...(oauth_state && { oauthStatus: oauth_needs_reconnect ? "reconnect" : "connected" }),
    })),
  };
}
type BuiltInAgentRunRecord = {
  id: string; agent_id: string; channel_id: string; thread_id: string; trigger_message_id: string; requester_id: string;
  revision: string; status: BuiltInAgentRun["status"]; error: string | null; reply_message_id: string | null;
  claim_id: string | null; claim_until: Date | null; retryable: boolean; steering_version: number;
};
export type BuiltInAgentJob = Pick<BuiltInAgentRunRecord, "id" | "channel_id" | "thread_id" | "requester_id"> & { claim_id: string };

interface Tables {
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
    channel_creation_policy: Generated<ChannelCreationPolicy>;
    signup_mode: Generated<WorkspaceSignupMode>;
    signup_domains: Generated<string[]>;
    sign_in_methods: Generated<SignInMethod[]>;
    profile_version: Generated<string>;
  };
  workspace_members: {
    workspace_id: string;
    user_id: string;
    role: WorkspaceMember["role"];
    joined_at: Generated<Date>;
    revoked_at: Date | null;
    followed_thread_push: Generated<boolean>;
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
  channel_groups: { id: Generated<string>; workspace_id: string; creator_id: string; name: string };
  joined_channels: { id: string; workspace_id: string; owner_id: string; revoked_at: Date | null; group_id: string | null };
  channels: {
    group_id: Generated<string | null>;
    id: Generated<string>;
    workspace_id: string;
    name: string;
    description: Generated<string>;
    visibility: Generated<ChannelVisibility>;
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
  agents: {
    id: Generated<string>;
    owner_id: string;
    name: string;
    secret_digest: string | null;
    scopes: Generated<AgentScope[]>;
    created_at: Generated<Date>;
    revoked_at: Date | null;
    built_in: Generated<boolean>;
  };
  agent_channel_grants: { channel_id: string; agent_id: string; revoked_at: Generated<Date | null> };
  built_in_agent_settings: BuiltInAgentRecord;
  built_in_agent_connectors: BuiltInAgentConnectorRecord;
  built_in_agent_oauth_flows: Omit<BuiltInAgentOAuthFlow, "id"> & { id: Generated<string> };
  built_in_agent_avatars: { agent_id: string; id: string; content_type: string; bytes: Buffer };
  built_in_agent_runs: Omit<BuiltInAgentRunRecord, "id" | "status" | "retryable" | "steering_version"> & {
    id: Generated<string>; status: Generated<BuiltInAgentRun["status"]>; created_at: Generated<Date>; retryable: Generated<boolean>;
    steering_version: Generated<number>;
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
  };
  push_subscriptions: {
    id: Generated<string>;
    binding_id: Generated<string>;
    user_id: string;
    endpoint: string;
    p256dh: string;
    auth: string;
  };
  mention_push_jobs: {
    id: Generated<string>;
    subscription_id: string;
    binding_id: string;
    channel_id: string;
    message_id: string;
    followed_thread_eligible: Generated<boolean>;
    channel_message_eligible: Generated<boolean>;
    run_after: Generated<Date>;
    expires_at: Generated<Date>;
    attempts: Generated<number>;
  };
  message_reactions: { channel_id: string; message_id: string; user_id: string; emoji: MessageReactionEmoji };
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
  };
}

type Database = Kysely<Tables>;
type CustomRoleInput = Pick<CustomWorkspaceRole, "name" | "handle">;
type MessageRecord = {
  id: string;
  body: string;
  created_at: Date;
  edited_at: Date | null;
  deleted_at: Date | null;
  edit_version: number;
  sequence: string;
  thread_id: string | null;
  slack_content: SlackMessageContent | null;
  is_guest: boolean;
  steered_agent?: boolean;
};

type StoredWebhook = { id: string; name: string; created_at: Date; rotated_at: Date | null };
type WebhookPost = { body: string; content: SlackMessageContent; deliveryKey: string | null };
type IssuedAgent = Omit<ManagedAgentCredentials, "mcpUrl">;
type HandoffInput = {
  threadId: string;
  recipientId: string;
  summary: string;
  request: string;
  references: string[];
  idempotencyKey: string;
};
type AgentReplyInput = { threadId: string; body: string; idempotencyKey: string; handoffId?: string };
type AgentThread = { root: ChatMessage; replies: ChatMessage[]; nextCursor: number | null };
type ThreadParticipants = { participants: { id: string; name: string }[]; nextCursor: string | null };
type WorkspaceAccount = { name: string; email: string; passwordHash: string };
type ExternalWorkspaceAccount = { name: string; email: string; providerId: string; subject: string; revision?: string };
type WorkspaceIdentity = WorkspaceAccount | ExternalWorkspaceAccount;
export type CompanyOidcRecord = {
  workspace_id: string; id: string; revision: string; name: string; issuer: string; client_id: string; client_secret: string;
  tested_by: string | null; required: boolean; emergency_owner_id: string | null;
};
type CompanyOidcInput = Pick<CompanyOidcRecord, "issuer" | "name" | "client_id"> & { client_secret?: string };
type CompanyOidcMember = { id: string; role: WorkspaceRole; linked: boolean; hasPassword: boolean; hasPasskey: boolean; hasGoogle: boolean };
type SignInState = { sign_in_methods: SignInMethod[]; providerId: string | null; name: string | null; tested: string | null; required: boolean | null };
type WorkspaceRecord = {
  id: string; name: string; demo: boolean; role: WorkspaceRole; default_channel_id: string | null;
  channel_creation_policy: ChannelCreationPolicy; signup_mode: WorkspaceSignupMode; signup_domains: string[];
};
type WorkspaceMemberRecord = Pick<WorkspaceMember, "id" | "name" | "email" | "role"> & {
  joined_at: Date; revoked_at: Date | null;
};
type AvatarImage = { contentType: string; bytes: Buffer };
type ProfileChange = { name: string } | { avatar: AvatarImage | null };
type InviteRecord = { id: string; email: string; created_at: Date; expires_at: Date };
type InviteLinkRecord = { id: string; created_at: Date; expires_at: Date; max_joins: number; join_count: number; revoked_at: Date | null };
type ChannelRecord = {
  id: string; name: string; description: string; visibility: ChannelVisibility; role: "owner" | "member";
  workspace_role: WorkspaceRole; archived_at?: Date | null;
  shared_with?: string | null; is_direct?: boolean; direct_peer_id?: string | null; direct_peer_avatar_id?: string | null; direct_unread?: boolean;
  room_unread?: boolean; direct_sidebar_closed?: boolean;
  direct_group_participants?: ChatPerson[] | null;
};
type ChannelLinkKind = "threads" | "messages" | "handoffs";
type ChannelShareRecord = { id: string; expires_at: Date; peer_name: string | null };
type ShareClaim = { token: string; peerId: string; peerName: string; accessToken: string };
type FederatedPost = SendMessageInput & { author: { id: string; name: string } };
type AttachmentInput = Pick<AttachmentRow, "id" | "file_name" | "size" | "content_type" | "digest">;

export interface AgentPrincipal {
  id: string;
  ownerId: string;
  scopes: readonly AgentScope[];
  credentialDigest: string;
}

export class RequestError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

export interface PushJob {
  id: string;
  subscription_id: string;
  binding_id: string;
  message_id: string;
  attempts: number;
}

export type PushOutcome = "done" | "gone" | "retry";
type PushKind = "direct" | "mention" | "thread" | "channel";
type TargetedPush = { recipients?: string[]; threadRecipients?: string[] };

const REPLAY_LIMIT = 256;
const PUSH_RETRY_SECONDS = [5, 30, 120, 300];
const PUSH_SUBSCRIPTION_LIMIT = 16;
const DEFAULT_ATTACHMENT_QUOTA_BYTES = 1024 ** 3;
const PENDING_ATTACHMENTS_PER_USER = 25;
const AGENT_PAGE_SIZE = 50;
const SEARCH_RESULT_LIMIT = 30;
const agentTokenPattern = /^eld_agent_[A-Za-z0-9_-]{43}$/;
const workspaceInvitePattern = /^eld_inv_[A-Za-z0-9_-]{43}$/;
const workspaceInviteLinkPattern = /^eld_link_[A-Za-z0-9_-]{43}$/;
const workspaceSignupVerificationPattern = /^eld_verify_[A-Za-z0-9_-]{43}$/;
export const guestInvitePattern = /^eld_guest_[A-Za-z0-9_-]{43}$/;
export const guestVerificationPattern = /^eld_guest_verify_[A-Za-z0-9_-]{43}$/;
const WORKSPACE_SIGNUP_ISSUANCE_LIMIT = 100;
const isDirectChannel = sql<boolean>`(channel.direct_user_low is not null or channel.direct_group_ids is not null)`;
const isRoomChannel = sql<boolean>`not ${isDirectChannel}`;
const conversationName = sql<string>`coalesce(direct_peer.name, direct_group.name, channel.name)`;

function unreadConversation(userId: string) {
  return sql<boolean>`exists (
    select 1 from messages as unread
    left join read_positions as position on position.channel_id = unread.channel_id
      and position.user_id = ${userId}
      and position.topic_id = coalesce(unread.thread_id, unread.channel_id)
    where unread.channel_id = channel.id and unread.author_id is distinct from ${userId}
      and unread.deleted_at is null
      and unread.sequence > coalesce(position.through_sequence, 0)
  )`;
}

function unreadRoom(userId: string) {
  return sql<boolean>`channel.archived_at is null and exists (
    select 1 from messages as unread
    where unread.channel_id = channel.id and unread.thread_id is null
      and unread.sequence > coalesce((
        select position.through_sequence from read_positions as position
        where position.channel_id = channel.id and position.user_id = ${userId} and position.topic_id = channel.id
      ), 0)
      and unread.author_id is distinct from ${userId} and unread.deleted_at is null
  )`;
}

function visibleMessage(alias: "messages" | "root", share?: { id: string; start_sequence: string }) {
  const message = sql.table(alias);
  const sharedReplies = share
    ? sql`and reply.sequence > ${share.start_sequence} and (reply.author_id is not null or reply.channel_share_id = ${share.id})`
    : sql``;
  return sql<boolean>`(
    ${message}.deleted_at is null or (
      ${message}.thread_id is null and exists (
        select 1 from messages as reply
        where reply.channel_id = ${message}.channel_id and reply.thread_id = ${message}.id
          and reply.deleted_at is null ${sharedReplies}
      )
    )
  )`;
}

function cursorOf(sequence: string): number {
  const cursor = Number(sequence);
  if (!Number.isSafeInteger(cursor)) throw new Error("Chat sequence is outside the supported range.");
  return cursor;
}

function messageOf(row: MessageRecord, author: ChatAuthor, handoff?: ChatHandoff): ChatMessage {
  return {
    id: row.id,
    author: row.is_guest ? { ...author, guest: true } : author,
    body: row.body,
    createdAt: row.created_at.toISOString(),
    ...(row.edited_at && { editedAt: row.edited_at.toISOString(), editVersion: row.edit_version }),
    ...(row.deleted_at && { deleted: true as const }),
    sequence: cursorOf(row.sequence),
    threadId: row.thread_id,
    ...(row.steered_agent && !row.deleted_at && { steeredAgent: true as const }),
    ...(row.slack_content && { slack: row.slack_content }),
    ...(handoff && { handoff }),
  };
}

function attachmentOf(row: Pick<AttachmentRow, "id" | "file_name" | "size" | "content_type">): ChatAttachment {
  return {
    id: row.id, name: row.file_name, size: row.size, contentType: row.content_type,
    preview: row.content_type.startsWith("image/"),
  };
}

function withMessageDetails(message: ChatMessage, attachments: ChatAttachment[], references: MessageReference[]): ChatMessage {
  return {
    ...message,
    ...(attachments.length > 0 && { attachments }),
    ...(references.length > 0 && { references }),
  };
}

function referenceOf(row: MessageReferenceRow): MessageReference {
  const span = { start: row.start_offset, end: row.end_offset };
  if (row.user_id !== null) return { kind: "user", id: row.user_id, ...span };
  if (row.target_channel_id !== null) return { kind: "channel", id: row.target_channel_id, ...span };
  if (row.role_id !== null) return { kind: "role", id: row.role_id, ...span };
  if (row.agent_id !== null) return { kind: "agent", id: row.agent_id, ...span };
  throw new Error("A message reference is missing its target.");
}

function builtInAgentRunOf(row: BuiltInAgentRunRecord & { name: string }, userId: string, approval?: AgentToolApproval): BuiltInAgentRun {
  return { id: row.id, triggerMessageId: row.trigger_message_id, name: row.name, status: row.status,
    error: row.error, replyMessageId: row.reply_message_id, canManage: row.requester_id === userId,
    ...(row.retryable && row.requester_id === userId && { canRetry: true }),
    ...(row.status === "waiting_approval" && row.requester_id === userId && approval && { approval }) };
}

function checkedReferenceRanges(body: string, input: readonly MessageReference[]): MessageReference[] {
  let lastEnd = 0;
  return input.map(({ kind, id, start, end }) => {
    if (start < lastEnd || end <= start || end > body.length) {
      throw new RequestError(400, "Enter valid message reference ranges.");
    }
    lastEnd = end;
    return { kind, id: kind === "user" ? id : id.toLowerCase(), start, end };
  });
}

function webhookOf(row: StoredWebhook): ChannelWebhook {
  return { id: row.id, name: row.name, createdAt: row.created_at.toISOString(), rotatedAt: row.rotated_at?.toISOString() ?? null };
}

function ownsRoom({ role, is_direct }: Pick<ChannelRecord, "role" | "is_direct">): boolean {
  return role === "owner" && !is_direct;
}

function requireWritableChannel({ archived_at }: { archived_at: Date | null }): void {
  if (archived_at) throw new RequestError(409, "This channel is archived and read-only.");
}

function channelOf({ id, name, description, visibility, role, workspace_role, archived_at, shared_with, is_direct, direct_peer_id, direct_peer_avatar_id,
  direct_group_participants, direct_unread, room_unread, direct_sidebar_closed }: ChannelRecord): ChatChannel {
  const isOwner = ownsRoom({ role, is_direct });
  const sidebar = { unread: direct_unread ?? false, ...(direct_sidebar_closed && { sidebarClosed: true }) };
  const direct = direct_peer_id ? { peerId: direct_peer_id, ...sidebar, ...(direct_peer_avatar_id && { avatarId: direct_peer_avatar_id }) }
    : direct_group_participants ? { participants: direct_group_participants, ...sidebar } : undefined;
  return {
    id, name, description, visibility,
    canManageSettings: isOwner,
    canManageWebhooks: isOwner && !archived_at,
    canManageMembers: isOwner && !archived_at && visibility === "private",
    canShare: workspace_role === "owner" && !is_direct && !archived_at,
    ...(archived_at && { archivedAt: archived_at.toISOString() }),
    ...(shared_with && { sharedWith: shared_with }),
    ...(room_unread !== undefined && !archived_at && { unread: room_unread }),
    ...(direct && { direct }),
  };
}

function workspaceSummary({ id, name, demo, role }: Pick<WorkspaceRecord, "id" | "name" | "demo" | "role">): WorkspaceSummary {
  return { id, name, role, canManageMembers: !demo && (role === "owner" || role === "admin"), canManageSettings: !demo && role === "owner" };
}

function handleGroupNameConflict(error: unknown): never {
  if (error instanceof DatabaseError && error.code === "23505" && error.constraint === "channel_group_name") {
    throw new RequestError(409, "That group name is already in use.");
  }
  throw error;
}

function canCreateChannel(role: WorkspaceRole, policy: ChannelCreationPolicy): boolean {
  return role === "owner" || policy === "everyone" || (role === "admin" && policy === "admins");
}

function workspaceOfChannel(channel: { workspace_id: string; workspace_name: string; demo: boolean; workspace_role: WorkspaceRole }): WorkspaceSummary {
  return workspaceSummary({ id: channel.workspace_id, name: channel.workspace_name, demo: channel.demo, role: channel.workspace_role });
}

function workspaceMemberOf({ id, name, email, role, joined_at, revoked_at }: WorkspaceMemberRecord): WorkspaceMember {
  return { id, name, email, role, joinedAt: joined_at.toISOString(), revokedAt: revoked_at?.toISOString() ?? null };
}

function shareOf({ id, expires_at, peer_name }: ChannelShareRecord): FederationShare {
  return {
    id, state: peer_name === null ? "pending" : "active", expiresAt: expires_at.toISOString(),
    ...(peer_name !== null && { peerName: peer_name }),
  };
}

function digestSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

async function lockPasswordResetAccount(database: Database, field: "person.id" | "person.email", value: string) {
  const credentials = database.selectFrom("user as person")
    .innerJoin("account as credential", (join) => join.onRef("credential.userId", "=", "person.id")
      .onRef("credential.accountId", "=", "person.id").on("credential.providerId", "=", "credential"))
    .select(["person.id as user_id", "credential.id as account_id"])
    .where("credential.password", "is not", null).where(field, "=", value);
  const member = await credentials.innerJoin("workspace_members as membership", "membership.user_id", "person.id")
    .innerJoin("workspaces as workspace", "workspace.id", "membership.workspace_id")
    .where("workspace.demo", "=", false).where("membership.revoked_at", "is", null)
    .forUpdate(["membership", "credential"]).executeTakeFirst();
  return member ?? await credentials.innerJoin("guest_channel_access as guest", "guest.user_id", "person.id")
    .innerJoin("channels as channel", "channel.id", "guest.channel_id")
    .innerJoin("workspaces as workspace", "workspace.id", "channel.workspace_id")
    .where("workspace.demo", "=", false).where("guest.revoked_at", "is", null).where("channel.visibility", "=", "private")
    .forUpdate(["guest", "credential"]).executeTakeFirst();
}

function digestMessageBody(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

function workspaceInviteOf(row: InviteRecord): WorkspaceInvite {
  return { id: row.id, email: row.email, createdAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString() };
}

function invitationUnavailable(): RequestError {
  return new RequestError(404, "This invitation is unavailable or has expired.");
}

function canRequireCompanyOidc(member: CompanyOidcMember, members: CompanyOidcMember[], testedBy: string | null, passkeys: boolean): boolean {
  return member.role === "owner" && member.id !== testedBy && (member.hasPassword || (passkeys && member.hasPasskey))
    && members.some((person) => person.id === testedBy && person.role === "owner" && person.linked)
    && members.every((person) => person.id === member.id || person.linked);
}

function signInPolicy(state: SignInState | undefined, capabilities: SignInCapabilities) {
  return { allowed: signInMethodFlags(state?.sign_in_methods ?? signInMethods),
    available: { password: true, ...capabilities, companySso: Boolean(state?.tested) }, required: Boolean(state?.required) };
}

function memberCanSignIn(member: CompanyOidcMember, methods: SignInMethods): boolean {
  return (methods.password && member.hasPassword) || (methods.passkey && member.hasPasskey)
    || (methods.google && member.hasGoogle) || (methods.companySso && member.linked);
}

async function activeWorkspaceInvite(database: Database, token: string, email?: string) {
  if (!workspaceInvitePattern.test(token)) return undefined;
  const query = database.selectFrom("workspace_invites as invite")
    .innerJoin("workspaces as workspace", "workspace.id", "invite.workspace_id")
    .select(["invite.id", "invite.workspace_id"])
    .where("workspace.demo", "=", false)
    .where("invite.secret_digest", "=", digestSecret(token))
    .where("invite.expires_at", ">", sql<Date>`clock_timestamp()`);
  return (email === undefined ? query : query.where("invite.email", "=", email)).executeTakeFirst();
}

function activeGuestInvites(database: Database) {
  return database.selectFrom("channel_guest_invites as invite")
    .where("invite.secret_digest", "is not", null).where("invite.revoked_at", "is", null)
    .where("invite.expires_at", ">", sql<Date>`clock_timestamp()`);
}

function activeGuestInvitation(database: Database, token: string, verified = false) {
  let query = activeGuestInvites(database)
    .innerJoin("channels as channel", "channel.id", "invite.channel_id")
    .select(["invite.id", "invite.email", "channel.id as channelId", "channel.name", "channel.workspace_id", "channel.event_sequence"])
    .where("channel.visibility", "=", "private").where("channel.archived_at", "is", null);
  if (verified) query = query.where("invite.verification_expires_at", ">", sql<Date>`clock_timestamp()`);
  return query.where(verified ? "invite.verification_digest" : "invite.secret_digest", "=", digestSecret(token)).executeTakeFirst();
}

function workspaceInviteLinkOf(row: InviteLinkRecord): WorkspaceInviteLink {
  return { id: row.id, createdAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString(),
    maxJoins: row.max_joins, joinCount: row.join_count, revokedAt: row.revoked_at?.toISOString() ?? null };
}

async function activeWorkspaceInviteLink(database: Database, token: string) {
  if (!workspaceInviteLinkPattern.test(token)) return undefined;
  return database.selectFrom("workspace_invite_links as link")
    .innerJoin("workspaces as workspace", "workspace.id", "link.workspace_id")
    .select(["link.id", "link.workspace_id"]).where("workspace.demo", "=", false)
    .where("workspace.default_channel_id", "is not", null).where("link.secret_digest", "=", digestSecret(token))
    .where("link.revoked_at", "is", null).where("link.expires_at", ">", sql<Date>`clock_timestamp()`)
    .whereRef("link.join_count", "<", "link.max_joins").executeTakeFirst();
}

async function redeemWorkspaceInviteLink(database: Database, workspaceId: string, linkId: string) {
  return database.updateTable("workspace_invite_links").set({ join_count: sql<number>`join_count + 1` })
    .where("workspace_id", "=", workspaceId).where("id", "=", linkId)
    .where("revoked_at", "is", null).where("expires_at", ">", sql<Date>`clock_timestamp()`)
    .whereRef("join_count", "<", "max_joins").returning("id").executeTakeFirst();
}

function signupUnavailable(): RequestError {
  return new RequestError(404, "This verification link is unavailable or has expired.");
}

export class SignupDomainError extends RequestError {
  constructor() {
    super(403, "Use an email address from an approved domain, or ask for an email invitation.");
  }
}

async function selfSignupWorkspace(database: Database, token?: string, lock = false) {
  const link = token === undefined ? undefined : await activeWorkspaceInviteLink(database, token);
  if (token !== undefined && !link) return undefined;
  const eligible = database.selectFrom("workspaces").select(["id", "signup_mode", "signup_domains"])
    .where("demo", "=", false).where("default_channel_id", "is not", null);
  const query = link ? eligible.where("id", "=", link.workspace_id) : eligible.where("signup_mode", "!=", "invite");
  const workspace = await (lock ? query.forUpdate() : query).executeTakeFirst();
  // Invite links can expire or be exhausted while waiting on the workspace lock.
  if (!workspace || (lock && token !== undefined && !await activeWorkspaceInviteLink(database, token))) return undefined;
  return { workspace, link };
}

async function activeWorkspaceSignupVerification(database: Database, token: string) {
  if (!workspaceSignupVerificationPattern.test(token)) return undefined;
  const verification = await database.selectFrom("workspace_signup_verifications as verification")
    .innerJoin("workspaces as workspace", "workspace.id", "verification.workspace_id")
    .leftJoin("workspace_invite_links as link", (join) => join
      .onRef("link.workspace_id", "=", "verification.workspace_id").onRef("link.id", "=", "verification.invite_link_id"))
    .select(["verification.workspace_id", "verification.email", "verification.invite_link_id", "workspace.signup_mode", "workspace.signup_domains"])
    .where("verification.secret_digest", "=", digestSecret(token)).where("verification.expires_at", ">", sql<Date>`clock_timestamp()`)
    .where("workspace.demo", "=", false).where("workspace.default_channel_id", "is not", null)
    .where((eb) => eb.or([
      eb.and([eb("verification.invite_link_id", "is", null), eb("workspace.signup_mode", "!=", "invite")]),
      eb.and([eb("link.revoked_at", "is", null), eb("link.expires_at", ">", sql<Date>`clock_timestamp()`),
        eb("link.join_count", "<", eb.ref("link.max_joins"))]),
    ])).executeTakeFirst();
  return verification && admitsSignupEmail(verification.signup_mode, verification.signup_domains, verification.email) ? verification : undefined;
}

function newAgentToken(): string {
  return `eld_agent_${randomBytes(32).toString("base64url")}`;
}

function unavailable(): RequestError {
  return new RequestError(404, "Resource unavailable.");
}

function requireAgentScope(agent: { scopes: readonly AgentScope[] }, scope: AgentScope): void {
  if (!agent.scopes.includes(scope)) throw new RequestError(403, "This agent credential does not allow that operation.");
}

type AgentRecord = { id: string; name: string; created_at: Date; revoked_at: Date | null };
function agentDetails(row: AgentRecord) {
  return { id: row.id, name: row.name, createdAt: row.created_at.toISOString(), revokedAt: row.revoked_at?.toISOString() ?? null };
}

function managedAgentOf(row: AgentRecord & { channel_ids: string[] }): ManagedAgentConnection {
  return { ...agentDetails(row), channelIds: row.channel_ids };
}

function agentAuthor(id: string, name: string, ownerId: string, ownerName: string): ChatAuthor {
  return { id, name, kind: "agent", owner: { id: ownerId, name: ownerName } };
}

const steeredAgent = sql<boolean>`exists (
  select 1 from built_in_agent_steering as steering
  where steering.channel_id = messages.channel_id and steering.message_id = messages.id
)`.as("steered_agent");

function selectMessages(database: Database, includeAvatars: boolean | "agents" = true) {
  return database.selectFrom("messages")
    .leftJoin("user", "user.id", "messages.author_id")
    .leftJoin("channel_webhooks", "channel_webhooks.id", "messages.webhook_id")
    .leftJoin("agents as agent", "agent.id", "messages.agent_id")
    .leftJoin("user as agent_owner", "agent_owner.id", "agent.owner_id")
    .leftJoin("channel_shares as share", "share.id", "messages.channel_share_id")
    .selectAll("messages").select(steeredAgent).select([
      "user.name as author_name", "channel_webhooks.name as webhook_name", "agent.name as agent_name",
      "agent.built_in as agent_built_in",
      "agent_owner.id as agent_owner_id", "agent_owner.name as agent_owner_name",
      "share.peer_id", "share.peer_name",
    ]).$if(includeAvatars === true, (query) => query
      .leftJoin("user_avatars as author_avatar", (join) => join.onRef("author_avatar.user_id", "=", "messages.author_id")
        .on((filter) => filter.exists(filter.selectFrom("channels as author_channel")
          .innerJoin("workspace_members as author_membership", "author_membership.workspace_id", "author_channel.workspace_id")
          .whereRef("author_channel.id", "=", "messages.channel_id")
          .whereRef("author_membership.user_id", "=", "author_avatar.user_id")
          .where("author_membership.revoked_at", "is", null).select("author_membership.user_id"))))
      .select("author_avatar.id as author_avatar_id"))
    .$if(includeAvatars !== false, (query) => query
      .leftJoin("built_in_agent_avatars as agent_avatar", "agent_avatar.agent_id", "messages.agent_id")
      .select("agent_avatar.id as agent_avatar_id"));
}

function selectReactions(database: Database, channelId: string, userId: string) {
  return database.selectFrom("message_reactions").where("channel_id", "=", channelId)
    .select(["message_id", "emoji", sql<number>`count(*)::int`.as("count"), sql<boolean>`bool_or(user_id = ${userId})`.as("reacted")])
    .groupBy(["message_id", "emoji"]).orderBy("emoji");
}

function selectHandoffs(database: Database) {
  return database.selectFrom("agent_handoffs as handoff")
    .innerJoin("user as recipient", "recipient.id", "handoff.recipient_id")
    .leftJoin("agents as claimant", "claimant.id", "handoff.picked_up_agent_id")
    .leftJoin("user as claimant_owner", "claimant_owner.id", "claimant.owner_id")
    .selectAll("handoff").select([
      "recipient.name as recipient_name", "claimant.name as claimant_name",
      "claimant_owner.id as claimant_owner_id", "claimant_owner.name as claimant_owner_name",
    ]);
}

type HandoffRecord = NonNullable<Awaited<ReturnType<ReturnType<typeof selectHandoffs>["executeTakeFirst"]>>>;
type AttributedMessage = NonNullable<Awaited<ReturnType<ReturnType<typeof selectMessages>["executeTakeFirst"]>>>;

function pendingHandoff(row: HandoffRecord): ChatHandoff {
  return {
    id: row.id, messageId: row.message_id, threadId: row.thread_id,
    recipient: { id: row.recipient_id, name: row.recipient_name },
    summary: row.summary, request: row.request, references: row.refs, state: "pending",
  };
}

function handoffState(row: Pick<HandoffRecord, "reply_message_id" | "picked_up_agent_id">): ChatHandoff["state"] {
  return row.reply_message_id ? "replied" : row.picked_up_agent_id ? "picked_up" : "pending";
}

function handoffOf(row: HandoffRecord): ChatHandoff {
  const pickedUpBy = row.picked_up_agent_id && row.claimant_name !== null && row.claimant_owner_id && row.claimant_owner_name !== null
    ? agentAuthor(row.picked_up_agent_id, row.claimant_name, row.claimant_owner_id, row.claimant_owner_name)
    : undefined;
  return {
    ...pendingHandoff(row),
    state: handoffState(row),
    ...(pickedUpBy && { pickedUpBy }),
    ...(row.picked_up_at && { pickedUpAt: row.picked_up_at.toISOString() }),
    ...(row.reply_message_id && { replyMessageId: row.reply_message_id }),
  };
}

function chatPerson(id: string, name: string, avatarId?: string | null): ChatPerson {
  return { id, name, ...(avatarId && { avatarId }) };
}

function savedAuthor(row: AttributedMessage): ChatAuthor {
  if (row.webhook_id && row.webhook_name) return { id: row.webhook_id, name: row.webhook_name, kind: "integration" };
  if (row.author_id && row.author_name !== null) return chatPerson(row.author_id, row.author_name, row.author_avatar_id);
  if (row.agent_id && row.agent_name !== null && row.agent_owner_id && row.agent_owner_name !== null) {
    if (row.agent_built_in) return { ...chatPerson(row.agent_id, row.agent_name, row.agent_avatar_id), kind: "agent" };
    return agentAuthor(row.agent_id, row.agent_name, row.agent_owner_id, row.agent_owner_name);
  }
  if (row.peer_id && row.peer_name !== null && row.federated_author_id && row.federated_author_name !== null) {
    return federatedAuthor(row.peer_id, row.peer_name, { id: row.federated_author_id, name: row.federated_author_name });
  }
  throw new Error("A message is missing its author.");
}

function builtInAgentMessageOf(row: AttributedMessage, limit?: number): BuiltInAgentMessage {
  const { name, kind } = savedAuthor(row);
  return {
    author: { name, kind: kind ?? "person", ...(row.is_guest && { guest: true as const }) },
    createdAt: row.created_at.toISOString(),
    ...(row.edited_at && { editedAt: row.edited_at.toISOString() }),
    body: row.body.slice(0, limit),
  };
}

export type PersonalAgentContextMessage = { id: string; author: string; body: string; createdAt: string; href: string };
export type PersonalAgentChannelContext = { label: string; messages: PersonalAgentContextMessage[] };
export const personalAgentContextLimit = 16;
export const personalAgentMessageLimit = 1_200;

function personalAgentMessageOf(row: AttributedMessage): PersonalAgentContextMessage {
  return {
    id: row.id,
    author: savedAuthor(row).name,
    body: row.body.slice(0, personalAgentMessageLimit),
    createdAt: row.created_at.toISOString(),
    href: `/messages/${row.id}`,
  };
}

export function activityPreview(body: string, limit: number): string {
  const characters = Array.from(body.replace(/\s+/gu, " ").trim());
  return characters.length > limit ? `${characters.slice(0, limit - 1).join("").trimEnd()}…` : characters.join("");
}

function savedMessageOf(row: AttributedMessage & { channel_name: string; is_direct: boolean; saved_at: Date }): SavedMessage {
  const author = savedAuthor(row);
  return {
    messageId: row.id, channelId: row.channel_id, channelName: row.channel_name, direct: row.is_direct, threadId: row.thread_id,
    author: row.is_guest ? { ...author, guest: true } : author,
    preview: activityPreview(row.body, 240), savedAt: row.saved_at.toISOString(),
  };
}

function searchPreview(headline: string, marker: string) {
  let text = "";
  const ranges: ChatSearchMatch[] = [];
  for (const [index, part] of headline.split(marker).entries()) {
    let fragment = part.replace(/\s+/gu, " ");
    if (!text || text.endsWith(" ")) fragment = fragment.trimStart();
    if (index % 2 === 1 && fragment.trim()) {
      ranges.push({ start: text.length + fragment.length - fragment.trimStart().length, end: text.length + fragment.trimEnd().length });
    }
    text += fragment;
  }
  const snippet = activityPreview(text, 240);
  const visibleLength = snippet === text.trimEnd() ? snippet.length : snippet.length - 1;
  const snippetMatches = ranges.filter(({ start }) => start < visibleLength)
    .map(({ start, end }) => ({ start, end: Math.min(end, visibleLength) }));
  return { snippet, ...(snippetMatches.length && { snippetMatches }) };
}

function federatedAuthor(peerId: string, peerName: string, author: { id: string; name: string }): ChatAuthor {
  return { id: `${peerId}:${author.id}`, name: author.name, kind: "person", workspaceName: peerName };
}

async function projectMessages(database: Database, channelId: string, rows: AttributedMessage[], includePins = false): Promise<ChatMessage[]> {
  const handoffMessages = rows.filter((row) => row.is_handoff).map((row) => row.id);
  const handoffs = handoffMessages.length === 0 ? [] : await selectHandoffs(database)
    .where("handoff.channel_id", "=", channelId).where("handoff.message_id", "in", handoffMessages).execute();
  const byMessage = new Map(handoffs.map((row) => [row.message_id, handoffOf(row)]));
  return rows.map((row) => ({
    ...messageOf(row, savedAuthor(row), byMessage.get(row.id)),
    ...(includePins && row.pinned_at && !row.deleted_at && { pinnedAt: row.pinned_at.toISOString() }),
  }));
}

export function connect(connectionString: string, attachmentQuota?: number, pushEnabled = false): { pool: Pool; store: ChatStore } {
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5_000, max: 12 });
  const database = new Kysely<Tables>({ dialect: new PostgresDialect({ pool }) });
  return { pool, store: new ChatStore(database, attachmentQuota, pushEnabled) };
}

export async function migrate(pool: Pool): Promise<void> {
  const client = await pool.connect();
  const directory = new URL("../migrations/", import.meta.url);
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(45081, 1)");
    await client.query("create table if not exists eldstad_migrations (name text primary key, applied_at timestamptz not null default now())");
    const applied = new Set((await client.query<{ name: string }>("select name from eldstad_migrations")).rows.map((row) => row.name));
    const files = (await readdir(directory)).filter((name) => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort();
    if (files.length === 0) throw new Error("Eldstad migrations are missing.");
    for (const file of files) {
      if (applied.has(file)) continue;
      await client.query(await readFile(new URL(file, directory), "utf8"));
      await client.query("insert into eldstad_migrations (name) values ($1)", [file]);
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

export class ChatStore {
  constructor(
    private readonly db: Database,
    private readonly attachmentQuota = DEFAULT_ATTACHMENT_QUOTA_BYTES,
    private readonly pushEnabled = false,
  ) {}

  async ready(): Promise<void> {
    await this.db.selectFrom("installation").select("id").executeTakeFirstOrThrow();
  }

  close(): Promise<void> {
    return this.db.destroy();
  }

  async prepareDemo(signUp: (email: string, name: string) => Promise<ChatUser>): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const installation = await transaction.selectFrom("installation").select("id").forUpdate().executeTakeFirstOrThrow();
      const realWorkspace = await transaction.selectFrom("workspaces").select("id").where("demo", "=", false).executeTakeFirst();
      if (realWorkspace) throw new Error("Use a separate PostgreSQL database when enabling the local demo.");
      const workspace = await transaction.insertInto("workspaces")
        .values({ installation_id: installation.id, slug: "eldstad-demo", name: "Eldstad", demo: true, channel_creation_policy: "owners" })
        .onConflict((conflict) => conflict.columns(["installation_id", "slug"]).doNothing())
        .returning("id").executeTakeFirst()
        ?? await transaction.selectFrom("workspaces").select("id")
          .where("installation_id", "=", installation.id).where("slug", "=", "eldstad-demo").executeTakeFirstOrThrow();
      const channel = await transaction.insertInto("channels")
        .values({ workspace_id: workspace.id, name: "releases", description: "Deploys, checks, and release decisions" })
        .onConflict((conflict) => conflict.columns(["workspace_id", "name"]).doNothing())
        .returning("id").executeTakeFirst()
        ?? await transaction.selectFrom("channels").select("id")
          .where("workspace_id", "=", workspace.id).where("name", "=", "releases").executeTakeFirstOrThrow();
      await transaction.updateTable("workspaces").set({ default_channel_id: channel.id }).where("id", "=", workspace.id)
        .where("default_channel_id", "is", null).executeTakeFirst();

      const people = [["johnny@example.test", "Johnny", "owner"], ["nora@example.test", "Nora", "member"]] as const;
      for (const [email, name, role] of people) {
        const user = await transaction.selectFrom("user").select("id").where("email", "=", email).executeTakeFirst()
          ?? await signUp(email, name);
        await transaction.insertInto("workspace_members").values({ workspace_id: workspace.id, user_id: user.id, role })
          .onConflict((conflict) => conflict.doNothing()).execute();
        await transaction.insertInto("channel_members").values({ channel_id: channel.id, user_id: user.id, role })
          .onConflict((conflict) => conflict.doNothing()).execute();
      }
    });
  }

  async checkNonDemo(): Promise<void> {
    const demo = await this.db.selectFrom("workspaces").select("id").where("demo", "=", true).executeTakeFirst();
    if (demo) throw new Error("Use a separate PostgreSQL database when disabling the local demo.");
  }

  async needsWorkspaceSetup(): Promise<boolean> {
    return !await this.db.selectFrom("workspaces").select("id").executeTakeFirst();
  }

  async hasActiveWorkspaceMembership(userId: string): Promise<boolean> {
    const membership = await this.db.selectFrom("workspace_members").select("user_id")
      .where("user_id", "=", userId).where("revoked_at", "is", null).executeTakeFirst();
    return Boolean(membership);
  }

  private signInState(database: Database, workspaceId?: string) {
    let query = database.selectFrom("workspaces as workspace")
      .leftJoin("workspace_company_oidc as oidc", "oidc.workspace_id", "workspace.id")
      .select(["workspace.sign_in_methods", "oidc.id as providerId", "oidc.name", "oidc.tested_by as tested", "oidc.required"])
      .where("workspace.demo", "=", false);
    if (workspaceId) query = query.where("workspace.id", "=", workspaceId);
    return query.executeTakeFirst();
  }

  async workspaceSignInPolicy(userId: string, capabilities: SignInCapabilities) {
    const workspace = await this.workspaceForRole(this.db, userId, "owner");
    return signInPolicy(await this.signInState(this.db, workspace.id), capabilities);
  }

  async updateWorkspaceSignInPolicy(userId: string, allowed: SignInMethods, capabilities: SignInCapabilities) {
    return this.db.transaction().execute(async (transaction) => {
      const workspace = await this.workspaceForRole(transaction, userId, "owner", { lock: true });
      const state = await this.signInState(transaction, workspace.id);
      const { available, required } = signInPolicy(state, capabilities);
      if (required) throw new RequestError(409, "Make company sign-in optional before changing allowed methods.");
      const effective = { password: allowed.password, passkey: allowed.passkey && available.passkey,
        google: allowed.google && available.google, companySso: allowed.companySso && available.companySso };
      if (!signInMethods.some((method) => effective[method])) throw new RequestError(409, "Keep at least one available sign-in method enabled.");
      const members = await this.companyOidcMembers(transaction, workspace.id, state?.providerId ?? "");
      const blocked = members.filter((member) => !memberCanSignIn(member, effective)).length;
      if (blocked) throw new RequestError(409, `${blocked} ${blocked === 1 ? "member needs" : "members need"} an enabled sign-in method before you can save.`);
      await transaction.updateTable("workspaces").set({ sign_in_methods: signInMethods.filter((method) => allowed[method]) })
        .where("id", "=", workspace.id).execute();
      return { allowed, available, required };
    });
  }

  async publicSignInMethods(capabilities: SignInCapabilities) {
    const state = await this.signInState(this.db);
    const { allowed, available, required } = signInPolicy(state, capabilities);
    return { passwordSignIn: required || allowed.password, passkeySignIn: available.passkey && (required || allowed.passkey),
      googleSignIn: available.google && allowed.google && !required, passwordSignup: allowed.password && !required,
      companySso: state?.name && available.companySso && allowed.companySso ? { name: state.name, required } : undefined };
  }

  async allowsSignInMethod(method: SignInMethod): Promise<boolean> {
    const state = await this.signInState(this.db);
    if (state?.required) return method !== "google";
    return (state?.sign_in_methods ?? signInMethods).includes(method);
  }

  async isBrowserSessionAllowed(userId: string, oidcId?: string | null, method?: SignInMethod): Promise<boolean> {
    const member = await this.db.selectFrom("workspace_members as member")
      .innerJoin("workspaces as workspace", "workspace.id", "member.workspace_id")
      .leftJoin("workspace_company_oidc as oidc", "oidc.workspace_id", "member.workspace_id")
      .select(["member.role", "workspace.sign_in_methods", "oidc.id", "oidc.required", "oidc.emergency_owner_id"])
      .where("member.user_id", "=", userId).where("member.revoked_at", "is", null).executeTakeFirst();
    if (!member) {
      const grant = await this.guestMembership(this.db, userId);
      if (!grant) return false;
      const state = await this.signInState(this.db, grant.workspace_id);
      if (!state || (oidcId && state.providerId !== oidcId) || (state.required && !oidcId)) return false;
      return !method || state.sign_in_methods.includes(method);
    }
    if (oidcId && member.id !== oidcId) return false;
    if (member.required && !oidcId) return method !== "google" && member.role === "owner" && member.emergency_owner_id === userId;
    return !method || member.sign_in_methods.includes(method);
  }

  private guestMembership(database: Database, userId: string) {
    return database.selectFrom("guest_channel_access as guest")
      .innerJoin("channels as channel", "channel.id", "guest.channel_id")
      .select(["channel.id", "channel.name", "channel.description", "channel.workspace_id", "channel.archived_at",
        "guest.joined_sequence", "guest.read_through"])
      .where("guest.user_id", "=", userId).where("guest.revoked_at", "is", null)
      .where("channel.visibility", "=", "private").executeTakeFirst();
  }

  private async guestGrant(database: Database, userId: string, lock = false) {
    const initial = await this.guestMembership(database, userId);
    if (!initial) throw unavailable();
    if (!lock) return initial;
    await this.lockChannel(database, initial.id);
    const grant = await this.guestMembership(database, userId);
    if (!grant || grant.id !== initial.id) throw unavailable();
    return grant;
  }

  async guestProfile(userId: string): Promise<ChatUser | null> {
    if (!await this.guestMembership(this.db, userId)) return null;
    const user = await this.db.selectFrom("user").select(["id", "email", "name"]).where("id", "=", userId).executeTakeFirst();
    return user ? { ...user, guest: true } : null;
  }

  companyOidc() {
    return this.db.selectFrom("workspace_company_oidc").selectAll().executeTakeFirst();
  }

  async ownerCompanyOidc(userId: string) {
    const workspace = await this.workspaceForRole(this.db, userId, "owner");
    return this.db.selectFrom("workspace_company_oidc").selectAll().where("workspace_id", "=", workspace.id).executeTakeFirst();
  }

  private companyOidcMembers(database: Database, workspaceId: string, providerId: string) {
    const principals = database.selectFrom("workspace_members").select(["user_id", "role"])
      .where("workspace_id", "=", workspaceId).where("revoked_at", "is", null)
      .unionAll(database.selectFrom("guest_channel_access as guest").innerJoin("channels as channel", "channel.id", "guest.channel_id")
        .select(["guest.user_id", sql<WorkspaceRole>`'member'`.as("role")])
        .where("channel.workspace_id", "=", workspaceId).where("guest.revoked_at", "is", null));
    return database.selectFrom(principals.as("member")).innerJoin("user as person", "person.id", "member.user_id")
      .select(["person.id", "person.email", "person.name", "member.role"])
      .select(({ exists, selectFrom }) => {
        const accounts = selectFrom("account").select("id").whereRef("userId", "=", "person.id");
        return [exists(accounts.where("providerId", "=", providerId)).$castTo<boolean>().as("linked"),
          exists(accounts.where("providerId", "=", "credential").whereRef("accountId", "=", "person.id")
            .where("password", "is not", null)).$castTo<boolean>().as("hasPassword"),
          exists(accounts.where("providerId", "=", "google")).$castTo<boolean>().as("hasGoogle"),
          exists(selectFrom("passkey").select("id").whereRef("userId", "=", "person.id")).$castTo<boolean>().as("hasPasskey")];
      }).orderBy("person.name").execute();
  }

  async companyOidcSettings(userId: string, passkeys: boolean) {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const workspace = await this.workspaceForRole(transaction, userId, "owner");
      const record = await transaction.selectFrom("workspace_company_oidc").selectAll()
        .where("workspace_id", "=", workspace.id).executeTakeFirst();
      const members = await this.companyOidcMembers(transaction, workspace.id, record?.id ?? "");
      const eligible = (member: CompanyOidcMember) => canRequireCompanyOidc(member, members, record?.tested_by ?? null, passkeys);
      return {
        ...(record && { provider: { name: record.name, issuer: record.issuer, clientId: record.client_id,
          hasClientSecret: Boolean(record.client_secret), tested: Boolean(record.tested_by), required: record.required,
          ...(record.emergency_owner_id && { emergencyOwnerId: record.emergency_owner_id }) } }),
        owners: members.filter(({ role }) => role === "owner")
          .map((member) => ({ id: member.id, email: member.email, name: member.name, eligibleForEmergency: eligible(member) })),
        unlinkedMembers: members.filter(({ linked }) => !linked).length,
        canRequire: members.some(eligible),
      };
    });
  }

  async saveCompanyOidc(userId: string, input: CompanyOidcInput, revision: string | undefined, capabilities: SignInCapabilities): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const workspace = await this.workspaceForRole(transaction, userId, "owner", { lock: true });
      const previous = await transaction.selectFrom("workspace_company_oidc").selectAll().where("workspace_id", "=", workspace.id).executeTakeFirst();
      if (previous?.revision !== revision) throw new RequestError(409, "Company sign-in settings changed. Reload and try again.");
      const sameIdentity = previous?.issuer === input.issuer && previous.client_id === input.client_id;
      const changed = !sameIdentity || input.client_secret !== undefined;
      if (previous?.required && changed) throw new RequestError(409, "Make company sign-in optional before changing the connection.");
      const secret = input.client_secret ?? previous?.client_secret;
      if (!secret || (!sameIdentity && input.client_secret === undefined)) throw new RequestError(400, "Enter the connection’s client secret.");
      if (previous && !sameIdentity) await this.ensureCompanyOidcFallbacks(transaction, previous, capabilities);
      if (sameIdentity && changed) {
        const allowed = signInMethodFlags((await this.signInState(transaction, workspace.id))?.sign_in_methods ?? signInMethods);
        const owner = (await this.companyOidcMembers(transaction, workspace.id, previous.id)).find(({ id }) => id === userId);
        if (!((allowed.password && owner?.hasPassword) || (allowed.passkey && capabilities.passkey && owner?.hasPasskey))) {
          throw new RequestError(409, "Keep an enabled password or passkey for your account before rotating the company sign-in secret.");
        }
      }
      const providerId = sameIdentity ? previous.id : `oidc-${randomUUID()}`;
      const next = { ...input, client_secret: secret, id: providerId, revision: changed ? randomUUID() : previous!.revision,
        tested_by: changed ? null : previous!.tested_by, required: previous?.required ?? false,
        emergency_owner_id: changed ? null : previous!.emergency_owner_id };
      await transaction.insertInto("workspace_company_oidc").values({ ...next, workspace_id: workspace.id })
        .onConflict((conflict) => conflict.column("workspace_id").doUpdateSet(next)).execute();
      if (previous && !sameIdentity) await transaction.deleteFrom("session").where("oidcProviderId", "=", previous.id).execute();
    });
  }

  private async ensureCompanyOidcFallbacks(database: Database, provider: CompanyOidcRecord, capabilities: SignInCapabilities) {
    const allowed = signInMethodFlags((await this.signInState(database, provider.workspace_id))?.sign_in_methods ?? signInMethods);
    const fallback = { password: allowed.password, passkey: allowed.passkey && capabilities.passkey,
      google: allowed.google && capabilities.google, companySso: false };
    const members = await this.companyOidcMembers(database, provider.workspace_id, provider.id);
    if (members.some((member) => !memberCanSignIn(member, fallback))) {
      throw new RequestError(409, "Members who rely on this connection need another way to sign in before you remove it.");
    }
  }

  async removeCompanyOidc(userId: string, capabilities: SignInCapabilities): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const workspace = await this.workspaceForRole(transaction, userId, "owner", { lock: true });
      const provider = await transaction.selectFrom("workspace_company_oidc").selectAll().where("workspace_id", "=", workspace.id).executeTakeFirst();
      if (!provider) return;
      if (provider.required) throw new RequestError(409, "Make company sign-in optional before removing the connection.");
      await this.ensureCompanyOidcFallbacks(transaction, provider, capabilities);
      await transaction.deleteFrom("session").where("oidcProviderId", "=", provider.id).execute();
      await transaction.deleteFrom("workspace_company_oidc").where("workspace_id", "=", workspace.id).execute();
    });
  }

  async setCompanyOidcRequired(userId: string, required: boolean, passkeys: boolean, emergencyId?: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const workspace = await this.workspaceForRole(transaction, userId, "owner", { lock: true });
      const provider = await transaction.selectFrom("workspace_company_oidc").selectAll().where("workspace_id", "=", workspace.id).executeTakeFirst();
      if (!provider) throw new RequestError(409, "Configure and test company sign-in first.");
      if (required) {
        if (!(await this.signInState(transaction, workspace.id))?.sign_in_methods.includes("companySso")) {
          throw new RequestError(409, "Allow company sign-in before making it required.");
        }
        const members = await this.companyOidcMembers(transaction, workspace.id, provider.id);
        const emergency = members.find(({ id }) => id === emergencyId);
        if (!emergency || !canRequireCompanyOidc(emergency, members, provider.tested_by, passkeys)) {
          throw new RequestError(409, "Test the connection, have members connect their accounts, and select a separate emergency owner with a password or passkey.");
        }
        await transaction.deleteFrom("session").where("userId", "in", members.map(({ id }) => id))
          .where("userId", "!=", emergency.id).where((eb) => eb.or([
            eb("oidcProviderId", "is", null), eb("oidcProviderId", "!=", provider.id),
          ])).execute();
      }
      await transaction.updateTable("workspace_company_oidc").set({ required, emergency_owner_id: required ? emergencyId! : null })
        .where("workspace_id", "=", workspace.id).execute();
    });
  }

  async hasCompanyOidcAccount(userId: string, providerId: string): Promise<boolean> {
    return Boolean(await this.db.selectFrom("account").select("id").where("userId", "=", userId)
      .where("providerId", "=", providerId).executeTakeFirst());
  }

  async findCompanyOidcUser(providerId: string, subject: string): Promise<string | undefined> {
    const account = await this.db.selectFrom("account").select("userId").where("providerId", "=", providerId)
      .where("accountId", "=", subject).executeTakeFirst();
    return account?.userId;
  }

  async linkCompanyOidc(userId: string, sessionId: string, provider: CompanyOidcRecord, identity: { email: string; subject: string }, test: boolean) {
    await this.db.transaction().execute(async (transaction) => {
      const workspace = await this.workspaceForRole(transaction, userId, test ? "owner" : "member", { lock: true });
      const latest = await transaction.selectFrom("workspace_company_oidc").selectAll().where("workspace_id", "=", workspace.id).executeTakeFirst();
      const allowed = (await this.signInState(transaction, workspace.id))?.sign_in_methods.includes("companySso");
      if (!latest || latest.revision !== provider.revision || (!test && (!latest.tested_by || !allowed))) throw unavailable();
      const session = await transaction.selectFrom("session").select("id").where("id", "=", sessionId).where("userId", "=", userId)
        .where("expiresAt", ">", sql<Date>`clock_timestamp()`).forShare().executeTakeFirst();
      if (!session) throw unavailable();
      const user = await transaction.selectFrom("user").select("email").where("id", "=", userId).executeTakeFirst();
      if (user?.email !== identity.email) throw new RequestError(403, "Choose the company account matching your Eldstad email.");
      const existing = await transaction.selectFrom("account").select(["userId", "accountId"]).where("providerId", "=", latest.id)
        .where((eb) => eb.or([eb("userId", "=", userId), eb("accountId", "=", identity.subject)])).execute();
      if (existing.some((account) => account.userId !== userId || account.accountId !== identity.subject)) {
        throw new RequestError(409, "This company identity is already connected to another account.");
      }
      if (!existing.length) await transaction.insertInto("account").values({ id: randomUUID(), providerId: latest.id,
        accountId: identity.subject, userId, password: null }).execute();
      if (test && !latest.required) await transaction.updateTable("workspace_company_oidc").set({ tested_by: userId })
        .where("workspace_id", "=", workspace.id).execute();
    });
  }

  async saveCompanyOidcState(state: string, value: string): Promise<void> {
    await this.db.deleteFrom("verification").where("identifier", "like", "company-oidc:%")
      .where("expiresAt", "<=", sql<Date>`clock_timestamp()`).execute();
    await this.db.insertInto("verification").values({ id: randomUUID(), identifier: `company-oidc:${digestSecret(state)}`,
      value, expiresAt: sql<Date>`clock_timestamp() + interval '10 minutes'` }).execute();
  }

  async takeCompanyOidcState(state: string): Promise<string | undefined> {
    const pending = await this.db.deleteFrom("verification").where("identifier", "=", `company-oidc:${digestSecret(state)}`)
      .where("expiresAt", ">", sql<Date>`clock_timestamp()`).returning("value").executeTakeFirst();
    return pending?.value;
  }

  private async activeProfile(database: Database, userId: string): Promise<ChatUser | null> {
    const person = await database.selectFrom("user as person")
      .leftJoin("user_avatars as avatar", "avatar.user_id", "person.id")
      .select(["person.id", "person.name", "person.email", "avatar.id as avatarId"])
      .where("person.id", "=", userId)
      .where((filter) => filter.exists(filter.selectFrom("workspace_members")
        .select("workspace_id").where("user_id", "=", userId).where("revoked_at", "is", null)))
      .executeTakeFirst();
    if (!person) return null;
    const { id, name, email, avatarId } = person;
    return { id, name, email, ...(avatarId && { avatarId }) };
  }

  profile(userId: string): Promise<ChatUser | null> {
    return this.activeProfile(this.db, userId);
  }

  private memberProfileQuery(database: Database, viewerId: string, memberId: string) {
    return database.selectFrom("workspace_members as member")
      .innerJoin("workspace_members as viewer", (join) => join.onRef("viewer.workspace_id", "=", "member.workspace_id")
        .on("viewer.user_id", "=", viewerId).on("viewer.revoked_at", "is", null))
      .innerJoin("user as person", "person.id", "member.user_id")
      .leftJoin("user_avatars as avatar", "avatar.user_id", "person.id")
      .where("member.user_id", "=", memberId).where("member.revoked_at", "is", null)
      .select(["member.workspace_id", "person.id", "person.name", "avatar.id as avatar_id", "member.profile_title as title",
        "member.profile_team as team", "member.profile_email as email", "member.profile_phone as phone", "member.profile_about as about"])
      .orderBy("member.workspace_id").limit(1);
  }

  async getMemberProfile(viewerId: string, memberId: string): Promise<MemberProfile> {
    const member = await this.memberProfileQuery(this.db, viewerId, memberId).executeTakeFirst();
    if (!member) throw unavailable();
    const { id, name, avatar_id, title, team, email, phone, about } = member;
    return { ...chatPerson(id, name, avatar_id), details: { title, team, email, phone, about } };
  }

  async setMemberProfileDetails(userId: string, details: ProfileDetails): Promise<MemberProfile> {
    return this.db.transaction().execute(async (transaction) => {
      const member = await this.memberProfileQuery(transaction, userId, userId).forUpdate("member").executeTakeFirst();
      if (!member) throw new RequestError(401, "Sign in to continue.");
      await transaction.updateTable("workspace_members").set({ profile_title: details.title, profile_team: details.team,
        profile_email: details.email, profile_phone: details.phone, profile_about: details.about })
        .where("workspace_id", "=", member.workspace_id).where("user_id", "=", userId).execute();
      return { ...chatPerson(member.id, member.name, member.avatar_id), details };
    });
  }

  async updateProfile(userId: string, change: ProfileChange): Promise<ChatUser> {
    return this.db.transaction().execute(async (transaction) => {
      // Follow membership writers' workspace-first order, then recheck membership after waiting.
      const workspaces = await transaction.selectFrom("workspaces as workspace")
        .innerJoin("workspace_members as membership", "membership.workspace_id", "workspace.id")
        .select("workspace.id").where("membership.user_id", "=", userId).where("membership.revoked_at", "is", null)
        .orderBy("workspace.id").forUpdate("workspace").execute();
      if (!workspaces.length) throw new RequestError(401, "Sign in to continue.");
      const activeWorkspaces = transaction.selectFrom("workspace_members").select("workspace_id")
        .where("user_id", "=", userId).where("revoked_at", "is", null)
        .where("workspace_id", "in", workspaces.map(({ id }) => id));
      if (!await activeWorkspaces.executeTakeFirst()) throw new RequestError(401, "Sign in to continue.");
      const current = await this.activeProfile(transaction, userId);
      if (!current) throw new RequestError(401, "Sign in to continue.");

      let updated: ChatUser;
      if ("name" in change) {
        if (current.name === change.name) return current;
        await transaction.updateTable("user").set({ name: change.name, updatedAt: sql<Date>`clock_timestamp()` })
          .where("id", "=", userId).execute();
        updated = { ...current, name: change.name };
      } else if (change.avatar) {
        const { contentType, bytes } = change.avatar;
        const previous = await transaction.selectFrom("user_avatars").select(["content_type", "bytes"])
          .where("user_id", "=", userId).executeTakeFirst();
        if (previous?.content_type === contentType && previous.bytes.equals(bytes)) return current;
        const avatarId = randomUUID();
        const image = { id: avatarId, content_type: contentType, bytes };
        await transaction.insertInto("user_avatars").values({ user_id: userId, ...image })
          .onConflict((conflict) => conflict.column("user_id").doUpdateSet(image)).execute();
        updated = { ...current, avatarId };
      } else {
        const { id, name, email, avatarId } = current;
        if (!avatarId) return current;
        await transaction.deleteFrom("user_avatars").where("user_id", "=", userId).execute();
        updated = { id, name, email };
      }

      await transaction.updateTable("workspaces").set({ profile_version: sql<string>`profile_version + 1` })
        .where("id", "in", activeWorkspaces).execute();
      return updated;
    });
  }

  async profileAvatar(viewerId: string, avatarId: string): Promise<AvatarImage> {
    const avatar = await this.db.selectFrom("user_avatars as avatar")
      .select(["avatar.content_type", "avatar.bytes"]).where("avatar.id", "=", avatarId)
      .where((filter) => filter.exists(filter.selectFrom("workspace_members as viewer")
        .innerJoin("workspace_members as author", "author.workspace_id", "viewer.workspace_id")
        .select("viewer.workspace_id").where("viewer.user_id", "=", viewerId).where("viewer.revoked_at", "is", null)
        .whereRef("author.user_id", "=", "avatar.user_id").where("author.revoked_at", "is", null)))
      .executeTakeFirst();
    if (!avatar) return this.builtInAgentAvatar(viewerId, avatarId, false);
    return { contentType: avatar.content_type, bytes: avatar.bytes };
  }

  async issuePasswordReset(email: string, source: PasswordResetSource): Promise<string | undefined> {
    const token = randomBytes(32).toString("base64url");
    return this.db.transaction().execute(async (transaction) => {
      const account = await lockPasswordResetAccount(transaction, "person.email", email);
      if (!account) return;

      const reset = {
        secret_digest: digestSecret(token),
        issued_at: sql<Date>`clock_timestamp()`,
        expires_at: sql<Date>`clock_timestamp() + interval '30 minutes'`,
      };
      const issued = await transaction.insertInto("password_resets").values({ user_id: account.user_id, source, ...reset })
        .onConflict((conflict) => {
          const replace = conflict.columns(["user_id", "source"]).doUpdateSet(reset);
          return source === "email" ? replace.where("password_resets.issued_at", "<=", sql<Date>`clock_timestamp() - interval '2 minutes'`) : replace;
        }).returning("user_id").executeTakeFirst();
      return issued ? token : undefined;
    });
  }

  async cancelPasswordResetEmail(token: string): Promise<void> {
    await this.db.deleteFrom("password_resets").where("source", "=", "email").where("secret_digest", "=", digestSecret(token)).execute();
  }

  async consumePasswordReset(token: string, password: string): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
    const digest = digestSecret(token);
    const reset = await this.db.selectFrom("password_resets").select("user_id").where("secret_digest", "=", digest)
      .where("expires_at", ">", sql<Date>`clock_timestamp()`).executeTakeFirst();
    if (!reset) return false;

    return this.db.transaction().execute(async (transaction) => {
      // Match the issuer's lock order and recheck after any wait for the lock before hashing.
      const account = await lockPasswordResetAccount(transaction, "person.id", reset.user_id);
      if (!account) return false;
      const consumed = await transaction.deleteFrom("password_resets").where("user_id", "=", reset.user_id)
        .where("secret_digest", "=", digest).where("expires_at", ">", sql<Date>`clock_timestamp()`)
        .returning("user_id").executeTakeFirst();
      if (!consumed) return false;

      const passwordHash = await hashPassword(password);
      await transaction.deleteFrom("password_resets").where("user_id", "=", reset.user_id).execute();
      await transaction.updateTable("account").set({ password: passwordHash, updatedAt: sql<Date>`clock_timestamp()` })
        .where("id", "=", account.account_id).execute();
      await transaction.deleteFrom("session").where("userId", "=", reset.user_id).execute();
      return true;
    });
  }

  async passwordTwoFactorStatus(userId: string): Promise<{ available: boolean; enabled: boolean }> {
    const user = await this.db.selectFrom("user as person").select("twoFactorEnabled")
      .where("person.id", "=", userId)
      .where(({ exists, selectFrom }) => exists(selectFrom("account").select("id").where("userId", "=", userId)
        .where("providerId", "=", "credential").where("accountId", "=", userId).where("password", "is not", null)))
      .executeTakeFirst();
    return { available: Boolean(user), enabled: user?.twoFactorEnabled ?? false };
  }

  async readPasswordChallenge(identifier: string): Promise<{ userId: string; passwordProof: string } | undefined> {
    const challenge = await this.db.selectFrom("verification as challenge")
      .innerJoin("user as person", "person.id", "challenge.value")
      .innerJoin("account as credential", "credential.userId", "person.id")
      .select(["person.id as userId", "challenge.passwordProof", "credential.password"])
      .where("challenge.identifier", "=", identifier).where("challenge.expiresAt", ">", sql<Date>`clock_timestamp()`)
      .where("person.twoFactorEnabled", "=", true).where("credential.providerId", "=", "credential")
      .whereRef("credential.accountId", "=", "person.id")
      .where(({ exists, selectFrom }) => exists(selectFrom("workspace_members").select("user_id")
        .whereRef("user_id", "=", "person.id").where("revoked_at", "is", null))).executeTakeFirst();
    if (challenge?.password && challenge.passwordProof === digestSecret(challenge.password)) {
      return { userId: challenge.userId, passwordProof: challenge.passwordProof };
    }
  }

  async confirmPasswordSession(userId: string, token: string, proof: string, secondFactor = false): Promise<boolean> {
    return this.db.transaction().execute(async (transaction) => {
      // Password resets or 2FA changes can commit while a sign-in is in flight.
      const account = await transaction.selectFrom("account as credential").innerJoin("user as person", "person.id", "credential.userId")
        .select(["credential.password", "person.twoFactorEnabled"]).where("person.id", "=", userId)
        .where("credential.accountId", "=", userId).where("credential.providerId", "=", "credential")
        .forShare(["credential", "person"]).executeTakeFirst();
      const currentProof = account?.password && (secondFactor ? digestSecret(account.password) : account.password);
      if (currentProof !== proof || account?.twoFactorEnabled !== secondFactor) {
        await transaction.deleteFrom("session").where("userId", "=", userId).where("token", "=", token).execute();
        return false;
      }
      const session = await transaction.selectFrom("session").select("token")
        .where("userId", "=", userId).where("token", "=", token).executeTakeFirst();
      return Boolean(session);
    });
  }

  async listBrowserSessions(userId: string, currentId: string) {
    const sessions = await this.db.selectFrom("session").select(["id", "userAgent", "createdAt", "expiresAt"])
      .where("userId", "=", userId).where("expiresAt", ">", sql<Date>`clock_timestamp()`)
      .orderBy(sql<boolean>`id = ${currentId}`, "desc").orderBy("createdAt", "desc").orderBy("id").execute();
    return sessions.map((session) => ({ ...session, current: session.id === currentId }));
  }

  async revokeBrowserSessions(userId: string, currentId: string, targetId?: string): Promise<void> {
    const deletion = this.db.deleteFrom("session").where("userId", "=", userId).where("id", "!=", currentId)
      .where(({ exists, selectFrom }) => exists(selectFrom("session as current").select("current.id")
        .where("current.id", "=", currentId).where("current.userId", "=", userId)
        .where("current.expiresAt", ">", sql<Date>`clock_timestamp()`)));
    await (targetId === undefined ? deletion : deletion.where("id", "=", targetId)).execute();
  }

  async confirmPasskeySession(userId: string, sessionId: string, credentialId: string): Promise<boolean> {
    return this.db.transaction().execute(async (transaction) => {
      const passkey = await transaction.selectFrom("passkey").select("id")
        .where("credentialID", "=", credentialId).where("userId", "=", userId).forShare().executeTakeFirst();
      if (!passkey) {
        await transaction.deleteFrom("session").where("id", "=", sessionId).where("userId", "=", userId).execute();
        return false;
      }
      return Boolean(await transaction.selectFrom("session").select("id").where("id", "=", sessionId)
        .where("userId", "=", userId).executeTakeFirst());
    });
  }

  async removeBrowserPasskey(userId: string, id: string, googleEnabled: boolean): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const workspace = await this.workspaceForRole(transaction, userId, "member", { lock: true });
      const oidc = await transaction.selectFrom("workspace_company_oidc").select(["id", "required", "emergency_owner_id", "tested_by"])
        .where("workspace_id", "=", workspace.id).executeTakeFirst();
      const emergency = oidc?.required && oidc.emergency_owner_id === userId;
      const allowed = signInMethodFlags((await this.signInState(transaction, workspace.id))?.sign_in_methods ?? signInMethods);
      // Serialize removals for this account so parallel requests cannot remove its last sign-in method.
      await transaction.selectFrom("user").select("id").where("id", "=", userId).forUpdate().executeTakeFirstOrThrow();
      const keys = transaction.selectFrom("passkey").select("id").where("userId", "=", userId);
      if (!await keys.where("id", "=", id).executeTakeFirst()) throw new RequestError(404, "Passkey unavailable.");
      const fallback = await transaction.selectFrom("account").select("id").where("userId", "=", userId)
        .where(({ eb, or, and }) => or([
          ...(emergency || (!oidc?.required && allowed.password)
            ? [and([eb("providerId", "=", "credential"), eb("accountId", "=", userId), eb("password", "is not", null)])] : []),
          ...(!oidc?.required && allowed.google && googleEnabled ? [eb("providerId", "=", "google")] : []),
          ...(!emergency && allowed.companySso && oidc?.tested_by ? [eb("providerId", "=", oidc.id)] : []),
        ])).executeTakeFirst();
      if (!fallback && !await keys.where("id", "!=", id).executeTakeFirst()) {
        throw new RequestError(409, "Keep at least one way to sign in.");
      }
      await transaction.deleteFrom("passkey").where("id", "=", id).where("userId", "=", userId).execute();
    });
  }

  async setupWorkspace(input: WorkspaceAccount & { workspaceName: string }): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const installation = await transaction.selectFrom("installation").select("id").forUpdate().executeTakeFirstOrThrow();
      if (await transaction.selectFrom("workspaces").select("id").executeTakeFirst()) {
        throw new RequestError(409, "This installation already has a workspace.");
      }
      const ownerId = await this.createWorkspaceAccount(transaction, input);
      if (!ownerId) throw new RequestError(409, "An account already exists for this email.");
      const workspace = await transaction.insertInto("workspaces")
        .values({ installation_id: installation.id, slug: "eldstad", name: input.workspaceName })
        .returning("id").executeTakeFirstOrThrow();
      const channel = await transaction.insertInto("channels")
        .values({ workspace_id: workspace.id, name: "releases", description: "Deploys, checks, and release decisions" })
        .returning("id").executeTakeFirstOrThrow();
      await transaction.updateTable("workspaces").set({ default_channel_id: channel.id }).where("id", "=", workspace.id).executeTakeFirst();
      await transaction.insertInto("workspace_members").values({ workspace_id: workspace.id, user_id: ownerId, role: "owner" }).execute();
      await transaction.insertInto("channel_members").values({ channel_id: channel.id, user_id: ownerId, role: "owner" }).execute();
    });
  }

  async canAcceptWorkspaceInvite(token: string, email: string): Promise<boolean> {
    return Boolean(await activeWorkspaceInvite(this.db, token, email.toLowerCase()));
  }

  async hasOpenWorkspaceSignup(): Promise<boolean> {
    return Boolean(await selfSignupWorkspace(this.db));
  }

  async requireWorkspaceSignupEmail(email: string, token?: string): Promise<void> {
    const signup = await selfSignupWorkspace(this.db, token);
    if (!signup) throw token === undefined ? new RequestError(404, "This workspace requires an invitation.") : invitationUnavailable();
    const { signup_mode, signup_domains } = signup.workspace;
    if (!admitsSignupEmail(signup_mode, signup_domains, email)) throw new SignupDomainError();
  }

  async canUseWorkspaceInviteLink(token: string): Promise<boolean> {
    return Boolean(await activeWorkspaceInviteLink(this.db, token));
  }

  async canJoinWithExternalIdentity(token?: string): Promise<boolean> {
    if (token === undefined) return this.hasOpenWorkspaceSignup();
    if (guestInvitePattern.test(token)) return Boolean(await activeGuestInvitation(this.db, token));
    if (workspaceInvitePattern.test(token)) return Boolean(await activeWorkspaceInvite(this.db, token));
    return this.canUseWorkspaceInviteLink(token);
  }

  async hasGoogleAccount(userId: string): Promise<boolean> {
    return Boolean(await this.db.selectFrom("account").select("id").where("userId", "=", userId)
      .where("providerId", "=", "google").executeTakeFirst());
  }

  async joinWorkspaceWithExternalIdentity(input: ExternalWorkspaceAccount, token?: string): Promise<string> {
    if (token !== undefined && guestInvitePattern.test(token)) {
      return this.acceptGuestInvitation(token, input, false);
    }
    if (token !== undefined && workspaceInvitePattern.test(token)) {
      return this.acceptWorkspaceInvite({ ...input, token });
    }
    return this.db.transaction().execute(async (transaction) => {
      const signup = await selfSignupWorkspace(transaction, token, true);
      if (!signup) throw invitationUnavailable();
      const { workspace, link } = signup;
      if (!admitsSignupEmail(workspace.signup_mode, workspace.signup_domains, input.email)) throw new SignupDomainError();
      await this.ensureSignupMethod(transaction, workspace.id, input);

      const userId = await this.createWorkspaceMemberAccount(transaction, workspace.id, input, true);
      if (!userId) throw invitationUnavailable();
      if (link && !await redeemWorkspaceInviteLink(transaction, workspace.id, link.id)) throw invitationUnavailable();
      return userId;
    });
  }

  private async ensureSignupMethod(database: Database, workspaceId: string, external?: ExternalWorkspaceAccount): Promise<void> {
    const oidc = await database.selectFrom("workspace_company_oidc").select(["required", "revision", "id", "tested_by"])
      .where("workspace_id", "=", workspaceId).executeTakeFirst();
    const method = external?.revision ? "companySso" : external ? "google" : "password";
    const allowed = (await this.signInState(database, workspaceId))?.sign_in_methods.includes(method);
    if (external?.revision) {
      if (!allowed || !oidc || oidc.id !== external.providerId || oidc.revision !== external.revision || !oidc.tested_by) throw invitationUnavailable();
    } else if (oidc?.required) throw new RequestError(403, "This workspace requires company sign-in.");
    else if (!allowed) throw new RequestError(403, "This sign-in method is disabled for the workspace.");
  }

  async issueWorkspaceSignupVerification(email: string, inviteToken?: string): Promise<string | undefined> {
    const address = email.toLowerCase();
    return this.db.transaction().execute(async (transaction) => {
      const signup = await selfSignupWorkspace(transaction, inviteToken, true);
      if (!signup) return undefined;
      const { workspace, link } = signup;
      if (!admitsSignupEmail(workspace.signup_mode, workspace.signup_domains, address)) return undefined;
      const companyOidc = await transaction.selectFrom("workspace_company_oidc").select("required")
        .where("workspace_id", "=", workspace.id).executeTakeFirst();
      if (companyOidc?.required || !(await this.signInState(transaction, workspace.id))?.sign_in_methods.includes("password")) return undefined;
      const existingAccount = await transaction.selectFrom("user").select("id").where("email", "=", address).executeTakeFirst();
      if (existingAccount) return undefined;

      const cooldown = sql<Date>`clock_timestamp() - interval '5 minutes'`;
      const recentlyIssued = transaction.selectFrom("workspace_signup_verifications").select("email")
        .where("workspace_id", "=", workspace.id).where("issued_at", ">", cooldown);
      if (await recentlyIssued.where("email", "=", address).executeTakeFirst()
        || await recentlyIssued.offset(WORKSPACE_SIGNUP_ISSUANCE_LIMIT - 1).limit(1).executeTakeFirst()) return undefined;

      await transaction.deleteFrom("workspace_signup_verifications").where("workspace_id", "=", workspace.id)
        .where("expires_at", "<=", sql<Date>`clock_timestamp()`).execute();
      const token = `eld_verify_${randomBytes(32).toString("base64url")}`;
      const challenge = { invite_link_id: link ? link.id : null, secret_digest: digestSecret(token),
        issued_at: sql<Date>`clock_timestamp()`, expires_at: sql<Date>`clock_timestamp() + interval '30 minutes'` };
      await transaction.insertInto("workspace_signup_verifications")
        .values({ workspace_id: workspace.id, email: address, ...challenge })
        .onConflict((conflict) => conflict.columns(["workspace_id", "email"]).doUpdateSet(challenge)).execute();
      return token;
    });
  }

  async cancelWorkspaceSignupVerification(token: string): Promise<void> {
    if (!workspaceSignupVerificationPattern.test(token)) return;
    // Keep the issuance timestamp so a failed delivery still counts toward the rate limits.
    await this.db.updateTable("workspace_signup_verifications").set({ secret_digest: null })
      .where("secret_digest", "=", digestSecret(token)).execute();
  }

  async canFinishWorkspaceSignup(token: string): Promise<boolean> {
    return Boolean(await activeWorkspaceSignupVerification(this.db, token));
  }

  async finishWorkspaceSignup(input: { token: string; name: string; passwordHash: string }): Promise<{ email: string }> {
    return this.db.transaction().execute(async (transaction) => {
      const matchingVerification = await activeWorkspaceSignupVerification(transaction, input.token);
      if (!matchingVerification) throw signupUnavailable();
      // All workspace membership, joining policy, and invite-link mutations acquire this lock first.
      const workspace = await transaction.selectFrom("workspaces").select("id")
        .where("id", "=", matchingVerification.workspace_id).where("demo", "=", false).forUpdate().executeTakeFirst();
      if (!workspace) throw signupUnavailable();
      await this.ensureSignupMethod(transaction, workspace.id);
      const verification = await activeWorkspaceSignupVerification(transaction, input.token);
      if (!verification) throw signupUnavailable();

      const userId = await this.createWorkspaceMemberAccount(transaction, workspace.id, { ...input, email: verification.email }, true);
      if (!userId) throw signupUnavailable();
      if (verification.invite_link_id && !await redeemWorkspaceInviteLink(transaction, workspace.id, verification.invite_link_id)) {
        throw signupUnavailable();
      }
      const consumed = await transaction.updateTable("workspace_signup_verifications").set({ secret_digest: null })
        .where("workspace_id", "=", workspace.id).where("secret_digest", "=", digestSecret(input.token))
        .where("expires_at", ">", sql<Date>`clock_timestamp()`).returning("email").executeTakeFirst();
      if (!consumed) throw signupUnavailable();
      return { email: consumed.email };
    });
  }

  async acceptWorkspaceInvite(input: WorkspaceIdentity & { token: string }): Promise<string> {
    const email = input.email.toLowerCase();
    if (!workspaceInvitePattern.test(input.token)) throw invitationUnavailable();
    return this.db.transaction().execute(async (transaction) => {
      const matchingInvite = await activeWorkspaceInvite(transaction, input.token, email);
      if (!matchingInvite) throw invitationUnavailable();
      const workspace = await transaction.selectFrom("workspaces").select(["id", "default_channel_id"])
        .where("id", "=", matchingInvite.workspace_id).where("demo", "=", false).forUpdate().executeTakeFirst();
      if (!workspace?.default_channel_id) throw invitationUnavailable();
      const external = "providerId" in input ? input : undefined;
      await this.ensureSignupMethod(transaction, workspace.id, external);
      const invite = await activeWorkspaceInvite(transaction, input.token, email);
      if (!invite) throw invitationUnavailable();

      const userId = await this.createWorkspaceMemberAccount(transaction, workspace.id, input, Boolean(external));
      if (!userId) throw invitationUnavailable();
      const redeemed = await transaction.updateTable("workspace_invites")
        .set({ secret_digest: null, accepted_at: sql<Date>`clock_timestamp()`, accepted_by: userId })
        .where("id", "=", invite.id).where("expires_at", ">", sql<Date>`clock_timestamp()`)
        .returning("id").executeTakeFirst();
      if (!redeemed) throw invitationUnavailable();
      return userId;
    });
  }

  private async createWorkspaceMemberAccount(database: Database, workspaceId: string, input: WorkspaceIdentity, emailVerified = false): Promise<string | undefined> {
    // Callers must acquire the workspace lock before this acquires channel locks.
    const channels = await database.selectFrom("channels").select("id")
      .where("workspace_id", "=", workspaceId).where("visibility", "=", "workspace").orderBy("id").forUpdate().execute();
    const userId = await this.createWorkspaceAccount(database, input, emailVerified);
    if (!userId) return undefined;
    await database.insertInto("workspace_members").values({ workspace_id: workspaceId, user_id: userId, role: "member" }).execute();
    if (channels.length) {
      await database.insertInto("channel_members").values(channels.map(({ id }) => ({ channel_id: id, user_id: userId }))).execute();
    }
    return userId;
  }

  private async createWorkspaceAccount(database: Database, input: WorkspaceIdentity, emailVerified = false): Promise<string | undefined> {
    const id = randomUUID();
    const row = await database.insertInto("user").values({ id, name: input.name, email: input.email.toLowerCase(), emailVerified })
      .onConflict((conflict) => conflict.column("email").doNothing()).returning("id").executeTakeFirst();
    if (!row) return undefined;
    // The provider identity, workspace membership, and invite redemption commit together.
    const identity = "providerId" in input
      ? { providerId: input.providerId, accountId: input.subject, password: null }
      : { providerId: "credential", accountId: id, password: input.passwordHash };
    const account = await database.insertInto("account").values({ id: randomUUID(), userId: id, ...identity })
      .onConflict((conflict) => conflict.columns(["providerId", "accountId"]).doNothing()).returning("id").executeTakeFirst();
    if (!account) throw invitationUnavailable();
    return id;
  }

  private async workspaceForRole(database: Database, userId: string, minimumRole: WorkspaceRole,
    { lock, allowDemo }: { lock?: boolean; allowDemo?: boolean } = {}): Promise<WorkspaceRecord> {
    let query = database.selectFrom("workspaces as workspace")
      .innerJoin("workspace_members as membership", "membership.workspace_id", "workspace.id")
      .select(["workspace.id", "workspace.name", "workspace.demo", "workspace.default_channel_id", "workspace.channel_creation_policy",
        "workspace.signup_mode", "workspace.signup_domains", "membership.role"])
      .where("membership.user_id", "=", userId).where("membership.revoked_at", "is", null);
    if (minimumRole === "owner") query = query.where("membership.role", "=", "owner");
    if (minimumRole === "admin") query = query.where("membership.role", "in", ["owner", "admin"]);
    if (!allowDemo) query = query.where("workspace.demo", "=", false);
    const found = await (lock ? query.forUpdate("workspace") : query).executeTakeFirst();
    // The membership row may have changed while waiting for the workspace lock.
    const workspace = lock && found ? await query.where("workspace.id", "=", found.id).executeTakeFirst() : found;
    if (!workspace) throw new RequestError(403, {
      owner: "Only workspace owners can manage this workspace.",
      admin: "Only workspace owners and admins can manage members.",
      member: "Active workspace membership is required.",
    }[minimumRole]);
    return workspace;
  }

  private async settingsForWorkspace(database: Database, workspace: WorkspaceRecord): Promise<WorkspaceSettings> {
    const channels = await database.selectFrom("channels as channel").select(["channel.id", "channel.name"])
      .where("channel.workspace_id", "=", workspace.id).where("channel.visibility", "=", "workspace")
      .where("channel.archived_at", "is", null)
      .where(isRoomChannel).orderBy("channel.name").orderBy("channel.id").execute();
    const defaultChannel = channels.find(({ id }) => id === workspace.default_channel_id) ?? channels[0];
    if (!defaultChannel) throw new RequestError(409, "Create a workspace channel first.");
    return { workspace: workspaceSummary(workspace), defaultChannelId: defaultChannel.id,
      channelCreationPolicy: workspace.channel_creation_policy, channels };
  }

  async getWorkspaceSettings(userId: string): Promise<WorkspaceSettings> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const workspace = await this.workspaceForRole(transaction, userId, "owner");
      return this.settingsForWorkspace(transaction, workspace);
    });
  }

  async updateWorkspaceSettings(userId: string, input: { name: string; defaultChannelId: string; channelCreationPolicy?: ChannelCreationPolicy }): Promise<WorkspaceSettings> {
    return this.db.transaction().execute(async (transaction) => {
      const workspace = await this.workspaceForRole(transaction, userId, "owner", { lock: true });
      const settings = await this.settingsForWorkspace(transaction, workspace);
      if (!settings.channels.some(({ id }) => id === input.defaultChannelId)) {
        throw new RequestError(400, "Choose a channel visible to everyone in the workspace.");
      }
      const channelCreationPolicy = input.channelCreationPolicy ?? workspace.channel_creation_policy;
      if (workspace.name !== input.name || workspace.default_channel_id !== input.defaultChannelId || workspace.channel_creation_policy !== channelCreationPolicy) {
        await transaction.updateTable("workspaces")
          .set({ name: input.name, default_channel_id: input.defaultChannelId, channel_creation_policy: channelCreationPolicy })
          .where("id", "=", workspace.id).execute();
      }
      return { ...settings, workspace: { ...settings.workspace, name: input.name }, defaultChannelId: input.defaultChannelId, channelCreationPolicy };
    });
  }

  private workspaceMembers(database: Database, workspaceId: string) {
    return database.selectFrom("workspace_members as membership")
      .innerJoin("user as person", "person.id", "membership.user_id")
      .select(["person.id", "person.name", "person.email", "membership.role", "membership.joined_at", "membership.revoked_at"])
      .where("membership.workspace_id", "=", workspaceId);
  }

  async listWorkspaceMembers(userId: string): Promise<{ members: WorkspaceMember[]; invites: WorkspaceInvite[] }> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const { id: workspaceId } = await this.workspaceForRole(transaction, userId, "admin");
      const members = await this.workspaceMembers(transaction, workspaceId)
        .orderBy("membership.revoked_at", (sort) => sort.asc().nullsFirst())
        .orderBy(sql`case membership.role when 'owner' then 0 when 'admin' then 1 else 2 end`)
        .orderBy("membership.joined_at").orderBy("person.id").execute();
      const invites = await transaction.selectFrom("workspace_invites").select(["id", "email", "created_at", "expires_at"])
        .where("workspace_id", "=", workspaceId).where("secret_digest", "is not", null)
        .where("expires_at", ">", sql<Date>`clock_timestamp()`).orderBy("created_at").orderBy("id").execute();
      return {
        members: members.map(workspaceMemberOf),
        invites: invites.map(workspaceInviteOf),
      };
    });
  }

  private customWorkspaceRoles(database: Database, workspaceId: string) {
    return database.selectFrom("workspace_custom_roles").select(["id", "name", "handle"])
      .where("workspace_id", "=", workspaceId).where("retired_at", "is", null);
  }

  private customRoleMembers(database: Database, workspaceId: string) {
    return database.selectFrom("workspace_custom_role_members as assignment")
      .innerJoin("workspace_members as membership", (join) => join
        .onRef("membership.workspace_id", "=", "assignment.workspace_id")
        .onRef("membership.user_id", "=", "assignment.user_id"))
      .select(["assignment.role_id", "assignment.user_id"])
      .where("assignment.workspace_id", "=", workspaceId).where("membership.revoked_at", "is", null)
      .orderBy("assignment.user_id");
  }

  async listCustomWorkspaceRoles(userId: string): Promise<CustomWorkspaceRole[]> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const { id: workspaceId } = await this.workspaceForRole(transaction, userId, "admin");
      const roles = await this.customWorkspaceRoles(transaction, workspaceId).orderBy("name").orderBy("id").execute();
      const assignments = await this.customRoleMembers(transaction, workspaceId).execute();
      const membersByRole = new Map<string, string[]>();
      for (const { role_id, user_id } of assignments) {
        const members = membersByRole.get(role_id);
        if (members) members.push(user_id);
        else membersByRole.set(role_id, [user_id]);
      }
      return roles.map((role) => ({ ...role, memberIds: membersByRole.get(role.id) ?? [] }));
    });
  }

  async saveCustomWorkspaceRole(userId: string, input: CustomRoleInput, roleId?: string): Promise<CustomWorkspaceRole> {
    try {
      return await this.db.transaction().execute(async (transaction) => {
        const { id: workspaceId } = await this.workspaceForRole(transaction, userId, "admin", { lock: true });
        if (!roleId) {
          const role = await transaction.insertInto("workspace_custom_roles").values({ workspace_id: workspaceId, ...input })
            .returning(["id", "name", "handle"]).executeTakeFirstOrThrow();
          return { ...role, memberIds: [] };
        }
        const role = await transaction.updateTable("workspace_custom_roles").set(input)
          .where("workspace_id", "=", workspaceId).where("id", "=", roleId).where("retired_at", "is", null)
          .returning(["id", "name", "handle"]).executeTakeFirst();
        if (!role) throw unavailable();
        const members = await this.customRoleMembers(transaction, workspaceId).where("assignment.role_id", "=", role.id).execute();
        return { ...role, memberIds: members.map(({ user_id }) => user_id) };
      });
    } catch (error) {
      if (error instanceof DatabaseError && error.code === "23505" && error.constraint === "workspace_custom_roles_active_handle") {
        throw new RequestError(409, "That mention handle is already in use.");
      }
      throw error;
    }
  }

  async retireCustomWorkspaceRole(userId: string, roleId: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const { id: workspaceId } = await this.workspaceForRole(transaction, userId, "admin", { lock: true });
      const role = await transaction.updateTable("workspace_custom_roles")
        .set({ retired_at: sql<Date>`coalesce(retired_at, clock_timestamp())` })
        .where("workspace_id", "=", workspaceId).where("id", "=", roleId).returning("id").executeTakeFirst();
      if (!role) throw unavailable();
      await transaction.deleteFrom("workspace_custom_role_members").where("workspace_id", "=", workspaceId)
        .where("role_id", "=", roleId).execute();
    });
  }

  async setCustomWorkspaceRoleMember(userId: string, roleId: string, memberId: string, assigned: boolean): Promise<CustomWorkspaceRole> {
    return this.db.transaction().execute(async (transaction) => {
      const { id: workspaceId } = await this.workspaceForRole(transaction, userId, "admin", { lock: true });
      const role = await this.customWorkspaceRoles(transaction, workspaceId).where("id", "=", roleId).executeTakeFirst();
      const member = await transaction.selectFrom("workspace_members").select("user_id")
        .where("workspace_id", "=", workspaceId).where("user_id", "=", memberId).where("revoked_at", "is", null).executeTakeFirst();
      if (!role || !member) throw unavailable();
      if (assigned) {
        await transaction.insertInto("workspace_custom_role_members").values({ workspace_id: workspaceId, role_id: roleId, user_id: memberId })
          .onConflict((conflict) => conflict.columns(["workspace_id", "role_id", "user_id"]).doNothing()).execute();
      } else {
        await transaction.deleteFrom("workspace_custom_role_members").where("workspace_id", "=", workspaceId)
          .where("role_id", "=", roleId).where("user_id", "=", memberId).execute();
      }
      const members = await this.customRoleMembers(transaction, workspaceId).where("assignment.role_id", "=", roleId).execute();
      return { ...role, memberIds: members.map(({ user_id }) => user_id) };
    });
  }

  async updateWorkspaceMemberRole(userId: string, memberId: string, role: WorkspaceRole): Promise<WorkspaceMember> {
    return this.db.transaction().execute(async (transaction) => {
      const { id: workspaceId } = await this.workspaceForRole(transaction, userId, "owner", { lock: true });
      const member = await this.workspaceMembers(transaction, workspaceId)
        .where("membership.user_id", "=", memberId).where("membership.revoked_at", "is", null).executeTakeFirst();
      if (!member) throw unavailable();
      if (member.role === "owner" && role !== "owner") {
        const oidc = await transaction.selectFrom("workspace_company_oidc").select(["tested_by", "emergency_owner_id"])
          .where("workspace_id", "=", workspaceId).where("required", "=", true).executeTakeFirst();
        if (oidc && (oidc.emergency_owner_id === memberId || oidc.tested_by === memberId)) {
          throw new RequestError(409, "Make company sign-in optional before changing this owner’s role.");
        }
        const otherOwner = await transaction.selectFrom("workspace_members").select("user_id")
          .where("workspace_id", "=", workspaceId).where("role", "=", "owner").where("revoked_at", "is", null)
          .where("user_id", "!=", memberId).executeTakeFirst();
        if (!otherOwner) throw new RequestError(409, "Promote another workspace owner before demoting the last owner.");
      }
      if (member.role !== role) {
        await transaction.updateTable("workspace_members").set({ role })
          .where("workspace_id", "=", workspaceId).where("user_id", "=", memberId).execute();
      }
      return workspaceMemberOf({ ...member, role });
    });
  }

  async createWorkspaceInvite(userId: string, email: string): Promise<{ invite: WorkspaceInvite; token: string }> {
    const normalizedEmail = email.toLowerCase();
    return this.db.transaction().execute(async (transaction) => {
      const { id: workspaceId } = await this.workspaceForRole(transaction, userId, "admin", { lock: true });
      const existingUser = await transaction.selectFrom("user").select("id").where("email", "=", normalizedEmail).executeTakeFirst();
      if (existingUser) throw new RequestError(409, "An account already exists for this email.");
      const openInvite = await transaction.selectFrom("workspace_invites").select("id")
        .where("workspace_id", "=", workspaceId).where("email", "=", normalizedEmail).where("secret_digest", "is not", null)
        .where("expires_at", ">", sql<Date>`clock_timestamp()`).executeTakeFirst();
      if (openInvite) throw new RequestError(409, "There is already a pending invitation for this email.");
      const token = `eld_inv_${randomBytes(32).toString("base64url")}`;
      const invite = await transaction.insertInto("workspace_invites")
        .values({ workspace_id: workspaceId, email: normalizedEmail, secret_digest: digestSecret(token), created_by: userId })
        .returning(["id", "email", "created_at", "expires_at"]).executeTakeFirstOrThrow();
      return { invite: workspaceInviteOf(invite), token };
    });
  }

  async cancelWorkspaceInvite(userId: string, inviteId: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const { id: workspaceId } = await this.workspaceForRole(transaction, userId, "admin", { lock: true });
      const invite = await transaction.updateTable("workspace_invites")
        .set({ secret_digest: null, cancelled_at: sql<Date>`coalesce(cancelled_at, clock_timestamp())` })
        .where("workspace_id", "=", workspaceId).where("id", "=", inviteId).where("accepted_at", "is", null)
        .returning("id").executeTakeFirst();
      if (!invite) throw invitationUnavailable();
    });
  }

  async getWorkspaceJoining(userId: string) {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const workspace = await this.workspaceForRole(transaction, userId, "admin");
      const links = await transaction.selectFrom("workspace_invite_links")
        .select(["id", "created_at", "expires_at", "max_joins", "join_count", "revoked_at"])
        .where("workspace_id", "=", workspace.id).orderBy("created_at", "desc").orderBy("id").execute();
      return { mode: workspace.signup_mode, canChangeMode: workspace.role === "owner", links: links.map(workspaceInviteLinkOf),
        ...(workspace.signup_domains.length > 0 && { allowedDomains: workspace.signup_domains }) };
    });
  }

  async updateWorkspaceJoining(userId: string, mode: WorkspaceSignupMode, allowedDomains?: string[]): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const workspace = await this.workspaceForRole(transaction, userId, "owner", { lock: true });
      const domains = allowedDomains ?? workspace.signup_domains;
      if (mode === "domains" && domains.length === 0) throw new RequestError(400, "Enter at least one approved email domain.");
      if (workspace.signup_mode === mode && isDeepStrictEqual(workspace.signup_domains, domains)) return;
      await transaction.updateTable("workspaces").set({ signup_mode: mode, signup_domains: domains }).where("id", "=", workspace.id).execute();
      if (mode === "invite") {
        // Turning off open sign-up also invalidates any unused open sign-up verification links.
        await transaction.updateTable("workspace_signup_verifications").set({ secret_digest: null })
          .where("workspace_id", "=", workspace.id).where("invite_link_id", "is", null).execute();
      }
    });
  }

  async createWorkspaceInviteLink(userId: string, { expiresInDays, maxJoins }: { expiresInDays: number; maxJoins: number }):
    Promise<{ link: WorkspaceInviteLink; token: string }> {
    if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > maxWorkspaceInviteDays
      || !Number.isInteger(maxJoins) || maxJoins < 1 || maxJoins > maxWorkspaceInviteJoins) {
      throw new RequestError(400, "Enter valid limits for the invite link.");
    }
    return this.db.transaction().execute(async (transaction) => {
      const { id: workspaceId } = await this.workspaceForRole(transaction, userId, "admin", { lock: true });
      const token = `eld_link_${randomBytes(32).toString("base64url")}`;
      const link = await transaction.insertInto("workspace_invite_links").values({
        workspace_id: workspaceId, secret_digest: digestSecret(token), created_by: userId,
        expires_at: sql<Date>`clock_timestamp() + ${expiresInDays} * interval '24 hours'`, max_joins: maxJoins,
      }).returning(["id", "created_at", "expires_at", "max_joins", "join_count", "revoked_at"]).executeTakeFirstOrThrow();
      return { link: workspaceInviteLinkOf(link), token };
    });
  }

  async revokeWorkspaceInviteLink(userId: string, linkId: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const { id: workspaceId } = await this.workspaceForRole(transaction, userId, "admin", { lock: true });
      const link = await transaction.updateTable("workspace_invite_links")
        .set({ secret_digest: null, revoked_at: sql<Date>`coalesce(revoked_at, clock_timestamp())` })
        .where("workspace_id", "=", workspaceId).where("id", "=", linkId).returning("id").executeTakeFirst();
      if (!link) throw invitationUnavailable();
    });
  }

  async revokeWorkspaceMember(userId: string, memberId: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const { id: workspaceId, role } = await this.workspaceForRole(transaction, userId, "admin", { lock: true });
      const member = await transaction.selectFrom("workspace_members").select(["role", "revoked_at"])
        .where("workspace_id", "=", workspaceId).where("user_id", "=", memberId).executeTakeFirst();
      if (!member) throw unavailable();
      if (role === "admin" && member.role !== "member") throw new RequestError(403, "Admins can only revoke access for members.");
      if (member.role === "owner") throw new RequestError(409, "Demote this workspace owner before revoking access.");
      if (member.revoked_at) return;

      await transaction.selectFrom("channels").select("id").where("workspace_id", "=", workspaceId).orderBy("id").forUpdate().execute();
      const workspaceChannels = transaction.selectFrom("channels").select("id").where("workspace_id", "=", workspaceId);
      await transaction.updateTable("workspace_members").set({ revoked_at: sql<Date>`clock_timestamp()` })
        .where("workspace_id", "=", workspaceId).where("user_id", "=", memberId).execute();
      await transaction.deleteFrom("workspace_custom_role_members").where("workspace_id", "=", workspaceId)
        .where("user_id", "=", memberId).execute();
      await transaction.deleteFrom("channel_members").where("channel_id", "in", workspaceChannels)
        .where("user_id", "=", memberId).execute();
      // An owner can have a live credential with no grants in this installation.
      await transaction.updateTable("agents").set({ secret_digest: null, revoked_at: sql<Date>`clock_timestamp()` })
        .where("owner_id", "=", memberId).where("revoked_at", "is", null).execute();
      await transaction.updateTable("agent_channel_grants").set({ revoked_at: sql<Date>`clock_timestamp()` })
        .where("agent_id", "in", transaction.selectFrom("agents").select("id").where("owner_id", "=", memberId).where("built_in", "=", false))
        .where("channel_id", "in", workspaceChannels).where("revoked_at", "is", null).execute();
      await transaction.deleteFrom("session").where("userId", "=", memberId).execute();
    });
  }

  private visibleChannels(database: Database, userId: string) {
    return database.selectFrom("channel_members as membership")
      .innerJoin("channels as channel", "channel.id", "membership.channel_id")
      .innerJoin("workspaces as workspace", "workspace.id", "channel.workspace_id")
      .innerJoin("workspace_members as workspace_membership", (join) => join
        .onRef("workspace_membership.workspace_id", "=", "workspace.id").onRef("workspace_membership.user_id", "=", "membership.user_id"))
      .leftJoin("user as direct_peer", (join) => join.on(sql<boolean>`
        direct_peer.id = case when channel.direct_user_low = ${userId} then channel.direct_user_high else channel.direct_user_low end
      `))
      .leftJoin("workspace_members as direct_peer_membership", (join) => join
        .onRef("direct_peer_membership.user_id", "=", "direct_peer.id")
        .onRef("direct_peer_membership.workspace_id", "=", "channel.workspace_id")
        .on("direct_peer_membership.revoked_at", "is", null))
      .leftJoin("user_avatars as direct_peer_avatar", "direct_peer_avatar.user_id", "direct_peer_membership.user_id")
      .leftJoinLateral((query) => query.selectFrom("user as person")
        .leftJoin("workspace_members as direct_group_membership", (join) => join
          .onRef("direct_group_membership.user_id", "=", "person.id")
          .onRef("direct_group_membership.workspace_id", "=", "channel.workspace_id")
          .on("direct_group_membership.revoked_at", "is", null))
        .leftJoin("user_avatars as direct_group_avatar", "direct_group_avatar.user_id", "direct_group_membership.user_id")
        .where(sql<boolean>`person.id = any(channel.direct_group_ids)`)
        .select([
          sql<string | null>`string_agg(person.name, ', ' order by person.name collate "C", person.id collate "C")
            filter (where person.id <> ${userId})`.as("name"),
          sql<ChatPerson[] | null>`jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
            'id', person.id, 'name', person.name, 'avatarId', direct_group_avatar.id))
            order by person.name collate "C", person.id collate "C")`.as("participants"),
        ]).as("direct_group"), (join) => join.onTrue())
      .leftJoin("channel_shares as share", (join) => join.onRef("share.channel_id", "=", "channel.id")
        .on("share.revoked_at", "is", null).on("share.peer_id", "is not", null))
      .select(["channel.id", "channel.description", "channel.visibility", "channel.event_sequence", "channel.archived_at", "direct_peer.id as direct_peer_id",
        "channel.direct_group_ids", "direct_peer_avatar.id as direct_peer_avatar_id", "direct_group.participants as direct_group_participants",
        "workspace.id as workspace_id", "workspace.name as workspace_name", "workspace.demo", "workspace.default_channel_id",
        "workspace.profile_version", "workspace.channel_creation_policy", "workspace_membership.role as workspace_role", "membership.role", "share.peer_name as shared_with"])
      .select([conversationName.as("name"), isDirectChannel.as("is_direct")])
      .where("membership.user_id", "=", userId).where("workspace_membership.revoked_at", "is", null)
      .where((filter) => filter.or([filter("channel.direct_user_low", "is", null),
        filter("channel.direct_user_low", "=", userId), filter("channel.direct_user_high", "=", userId)]))
      .where(sql<boolean>`(channel.direct_group_ids is null or ${userId} = any(channel.direct_group_ids))`);
  }

  private async memberChannel(database: Database, userId: string, channelId?: string) {
    const visible = this.visibleChannels(database, userId)
      .select(sql<boolean>`${isDirectChannel} and ${unreadConversation(userId)}`.as("direct_unread"));
    const channel = await (channelId === undefined
      ? visible.where(isRoomChannel).where("channel.archived_at", "is", null)
        .orderBy(sql<boolean>`channel.id = workspace.default_channel_id`, (order) => order.desc().nullsLast())
        .orderBy("channel.name").orderBy("channel.id")
      : visible.where("channel.id", "=", channelId)).executeTakeFirst();
    if (!channel) throw channelId === undefined ? new RequestError(403, "You do not have access to a channel.") : unavailable();
    return channel;
  }

  private visibleSharedDraftChannels(database: Database, userId: string) {
    return database.selectFrom("joined_channels as joined")
      .innerJoin("workspace_members as member", (join) => join.onRef("member.workspace_id", "=", "joined.workspace_id")
        .onRef("member.user_id", "=", "joined.owner_id"))
      .select("joined.id")
      .where("joined.owner_id", "=", userId).where("joined.revoked_at", "is", null)
      .where("member.role", "=", "owner").where("member.revoked_at", "is", null);
  }

  async listComposerDrafts(userId: string): Promise<SyncedComposerDraft[]> {
    const visibleLocal = this.visibleChannels(this.db, userId).clearSelect().select("channel.id")
      .where("channel.archived_at", "is", null);
    return this.db.selectFrom("composer_drafts as draft")
      .select(["draft.scope", "draft.revision", "draft.content"]).where("draft.user_id", "=", userId)
      .where((filter) => filter.or([
        filter.and([
          filter("draft.local_channel_id", "in", visibleLocal),
          filter.or([filter("draft.thread_id", "is", null), filter.exists(
            filter.selectFrom("messages as root").select("root.id")
              .whereRef("root.channel_id", "=", "draft.local_channel_id").whereRef("root.id", "=", "draft.thread_id")
              .where("root.thread_id", "is", null).where(visibleMessage("root")),
          )]),
        ]),
        filter("draft.shared_channel_id", "in", this.visibleSharedDraftChannels(this.db, userId)),
      ])).orderBy("draft.updated_at").orderBy("draft.scope").execute();
  }

  async writeComposerDraft(userId: string, { kind, channelId, threadId }: ComposerDraftScope, expectedRevision: number | "empty",
    input: ComposerDraftContent | null): Promise<{ draft: SyncedComposerDraft; conflict?: true }> {
    const scope = `${kind}:${channelId}:${threadId ?? ""}`;
    const references = input ? checkedReferenceRanges(input.text, input.references ?? []) : [];
    const content = input ? { text: input.text, ...(references.length && { references }) } : null;
    const fields = ["scope", "revision", "content"] as const;
    return this.db.transaction().execute(async (transaction) => {
      if (kind === "local") {
        if (expectedRevision === "empty") await this.lockMemberChannel(transaction, userId, channelId);
        else if ((await this.memberChannel(transaction, userId, channelId)).archived_at) throw unavailable();
        await this.checkThread(transaction, channelId, threadId);
      } else if (!await this.visibleSharedDraftChannels(transaction, userId).where("joined.id", "=", channelId).executeTakeFirst()) {
        throw unavailable();
      }

      const match = { user_id: userId, scope };
      const readSaved = () => transaction.selectFrom("composer_drafts").select(fields).where(({ and }) => and(match)).executeTakeFirst();
      let revision = typeof expectedRevision === "number" ? expectedRevision : 0;
      if (expectedRevision === "empty") {
        const saved = await readSaved();
        if (saved?.content) return isDeepStrictEqual(saved.content, content) ? { draft: saved } : { draft: saved, conflict: true };
        revision = saved?.revision ?? 0;
      }
      // A cleared row keeps its revision so a stale device cannot recreate it by writing against version zero.
      const updated = revision === 0
        ? await transaction.insertInto("composer_drafts").values({
          ...match, content, revision: 1, thread_id: threadId,
          local_channel_id: kind === "local" ? channelId : null, shared_channel_id: kind === "shared" ? channelId : null,
        }).onConflict((conflict) => conflict.columns(["user_id", "scope"]).doNothing()).returning(fields).executeTakeFirst()
        : await transaction.updateTable("composer_drafts")
          .set({ content, revision: revision + 1, updated_at: sql<Date>`clock_timestamp()` })
          .where(({ and }) => and(match)).where("revision", "=", revision).returning(fields).executeTakeFirst();
      if (updated) return { draft: updated };

      const saved = await readSaved();
      return { draft: saved ?? { scope, revision: 0, content: null }, conflict: true };
    });
  }

  async listChannels(userId: string): Promise<ChatChannelDirectory> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const visible = this.visibleChannels(transaction, userId);
      const rooms = await visible.where(isRoomChannel)
        .select(unreadRoom(userId).as("room_unread"))
        .orderBy("channel.name").orderBy("channel.id").execute();
      const channels = rooms.filter((channel) => channel.archived_at === null);
      const archivedChannels = rooms.filter((channel) => channel.archived_at !== null);
      const first = channels.find((channel) => channel.id === channel.default_channel_id) ?? channels[0];
      if (!first) throw new RequestError(403, "You do not have access to a channel.");
      const directMessages = await visible.where(isDirectChannel)
        .innerJoinLateral((join) => join.selectFrom("messages as recent").select(["recent.created_at", "recent.id"])
          .whereRef("recent.channel_id", "=", "channel.id").where("recent.deleted_at", "is", null)
          .orderBy("recent.sequence", "desc").limit(1).as("recent"), (join) => join.onTrue())
        .select(unreadConversation(userId).as("direct_unread"))
        .select(sql<boolean>`membership.dm_closed_through is not null and not exists (
          select 1 from messages as incoming where incoming.channel_id = channel.id
            and incoming.sequence > membership.dm_closed_through
        )`.as("direct_sidebar_closed"))
        .orderBy("recent.created_at", "desc").orderBy("recent.id", "desc").execute();
      return {
        workspace: workspaceOfChannel(first), channels: channels.map(channelOf), defaultChannelId: first.id,
        ...(archivedChannels.length > 0 && { archivedChannels: archivedChannels.map(channelOf) }),
        canCreateChannel: canCreateChannel(first.workspace_role, first.channel_creation_policy),
        channelGroups: await this.channelGroups(transaction, userId, { id: first.workspace_id, role: first.workspace_role }).execute(),
        directMessages: directMessages.map(channelOf), profileVersion: first.profile_version,
      };
    });
  }

  // The caller has verified active workspace membership in the same directory snapshot or write transaction.
  private channelGroups(database: Database, userId: string, workspace: Pick<WorkspaceRecord, "id" | "role">, groupId?: string) {
    let groups = database.selectFrom("channel_groups as g")
      .where("g.workspace_id", "=", workspace.id)
      .select(["g.id", "g.name", sql<boolean>`(${workspace.role === "owner"} or g.creator_id = ${userId})`.as("canManage")])
      .select(sql<string[]>`array(
        select rooms.key from (
          select 'channel:' || channel.id as key, channel.name from channels as channel
          join channel_members as member on member.channel_id = channel.id and member.user_id = ${userId}
          where channel.group_id = g.id and channel.archived_at is null and ${isRoomChannel}
          union all
          select 'shared:' || joined.id, joined.name from joined_channels as joined
          where joined.group_id = g.id and joined.owner_id = ${userId} and ${workspace.role === "owner"} and joined.revoked_at is null
        ) as rooms order by rooms.name, rooms.key
      )`.as("channels"));
    if (groupId) groups = groups.where("g.id", "=", groupId);
    return groups.orderBy(sql`lower(g.name)`).orderBy("g.id");
  }

  private async requireGroupManager(database: Database, userId: string, workspace: WorkspaceRecord, groupId: string) {
    const group = await database.selectFrom("channel_groups").select("creator_id")
      .where("workspace_id", "=", workspace.id).where("id", "=", groupId).executeTakeFirst();
    if (!group) throw unavailable();
    if (workspace.role !== "owner" && group.creator_id !== userId) {
      throw new RequestError(403, "Only the group creator or a workspace owner can manage this group.");
    }
  }

  async createChannelGroup(userId: string, name: string): Promise<WorkspaceChannelGroup> {
    return this.db.transaction().execute(async (transaction) => {
      const workspace = await this.workspaceForRole(transaction, userId, "member", { lock: true, allowDemo: true });
      if (!canCreateChannel(workspace.role, workspace.channel_creation_policy)) {
        throw new RequestError(403, "Your workspace role cannot create channel groups.");
      }
      const group = await transaction.insertInto("channel_groups").values({ workspace_id: workspace.id, creator_id: userId, name })
        .returning(["id", "name"]).executeTakeFirstOrThrow();
      return { ...group, canManage: true, channels: [] };
    }).catch(handleGroupNameConflict);
  }

  async renameChannelGroup(userId: string, groupId: string, name: string): Promise<WorkspaceChannelGroup> {
    return this.db.transaction().execute(async (transaction) => {
      const workspace = await this.workspaceForRole(transaction, userId, "member", { lock: true, allowDemo: true });
      await this.requireGroupManager(transaction, userId, workspace, groupId);
      await transaction.updateTable("channel_groups").set({ name }).where("id", "=", groupId).execute();
      return this.channelGroups(transaction, userId, workspace, groupId).executeTakeFirstOrThrow();
    }).catch(handleGroupNameConflict);
  }

  async deleteChannelGroup(userId: string, groupId: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const workspace = await this.workspaceForRole(transaction, userId, "member", { lock: true, allowDemo: true });
      await this.requireGroupManager(transaction, userId, workspace, groupId);
      await transaction.deleteFrom("channel_groups").where("id", "=", groupId).execute();
    });
  }

  async setChannelGroupAssignment(userId: string, groupId: string, channelKey: string, assigned: boolean): Promise<void> {
    const local = channelKey.startsWith("channel:");
    const id = channelKey.slice(channelKey.indexOf(":") + 1);
    await this.db.transaction().execute(async (transaction) => {
      const workspace = await this.workspaceForRole(transaction, userId, "member", { lock: true, allowDemo: true });
      await this.requireGroupManager(transaction, userId, workspace, groupId);
      const room = local
        ? await this.visibleChannels(transaction, userId).clearSelect().select("channel.group_id")
          .where("workspace.id", "=", workspace.id).where("channel.id", "=", id)
          .where(isRoomChannel).where("channel.archived_at", "is", null).executeTakeFirst()
        : workspace.role === "owner" && await transaction.selectFrom("joined_channels").select("group_id")
          .where("id", "=", id).where("workspace_id", "=", workspace.id).where("owner_id", "=", userId)
          .where("revoked_at", "is", null).forUpdate().executeTakeFirst();
      if (!room) throw unavailable();
      if (assigned ? room.group_id === groupId : room.group_id !== groupId) return;
      if (assigned && room.group_id) await this.requireGroupManager(transaction, userId, workspace, room.group_id);
      await transaction.updateTable(local ? "channels" : "joined_channels").set({ group_id: assigned ? groupId : null })
        .where("id", "=", id).where("workspace_id", "=", workspace.id).execute();
    });
  }

  private activeWorkspaceMembers(database: Database, workspaceId: string) {
    return database.selectFrom("workspace_members as member")
      .innerJoin("user as person", "person.id", "member.user_id")
      .where("member.workspace_id", "=", workspaceId).where("member.revoked_at", "is", null);
  }

  async listDirectMessagePeople(userId: string): Promise<{ people: ChatPerson[] }> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const { workspace_id } = await this.memberChannel(transaction, userId);
      const people = await this.activeWorkspaceMembers(transaction, workspace_id)
        .leftJoin("user_avatars as avatar", "avatar.user_id", "person.id")
        .select(["person.id", "person.name", "avatar.id as avatar_id"]).where("person.id", "!=", userId)
        .orderBy("person.name").orderBy("person.id").execute();
      return { people: people.map(({ id, name, avatar_id }) => chatPerson(id, name, avatar_id)) };
    });
  }

  async openDirectMessage(userId: string, recipients: string | readonly string[]): Promise<ChatChannel> {
    const peers = typeof recipients === "string" ? [recipients] : recipients;
    if (peers.length < 1 || peers.length > maxDirectMessageRecipients || peers.includes(userId)
      || new Set(peers).size !== peers.length) throw new RequestError(400, "Choose distinct workspace teammates.");
    const ids = [userId, ...peers];
    return this.db.transaction().execute(async (transaction) => {
      const { workspace_id: workspaceId } = await this.memberChannel(transaction, userId);
      // Workspace changes and conversation creation share the lock before any channel locks.
      await transaction.selectFrom("workspaces").select("id").where("id", "=", workspaceId).forUpdate().executeTakeFirstOrThrow();
      const participants = await this.activeWorkspaceMembers(transaction, workspaceId)
        .select("person.id").where("person.id", "in", ids)
        .orderBy(sql`person.id collate "C"`).execute();
      if (participants.length !== ids.length) throw unavailable();
      const participantIds = participants.map(({ id }) => id);
      const [low, high] = participantIds;
      const pair = participantIds.length === 2;
      const channels = transaction.selectFrom("channels").select("id").where("workspace_id", "=", workspaceId);
      let channel = await (pair
        ? channels.where("direct_user_low", "=", low).where("direct_user_high", "=", high)
        : channels.where("direct_group_ids", "=", sql<string[]>`${participantIds}::text[]`)).executeTakeFirst();
      if (!channel) {
        channel = await transaction.insertInto("channels").values({
          workspace_id: workspaceId, name: "dm:" + randomUUID(), visibility: "private",
          ...(pair ? { direct_user_low: low, direct_user_high: high } : { direct_group_ids: participantIds }),
        }).returning("id").executeTakeFirstOrThrow();
        const channelId = channel.id;
        await transaction.insertInto("channel_members")
          .values(participantIds.map((id) => ({ channel_id: channelId, user_id: id }))).execute();
      } else {
        await transaction.updateTable("channel_members").set({ dm_closed_through: null })
          .where("channel_id", "=", channel.id).where("user_id", "=", userId).where("dm_closed_through", "is not", null).execute();
      }
      return channelOf(await this.memberChannel(transaction, userId, channel.id));
    });
  }

  async setDirectMessageSidebarClosed(userId: string, channelId: string, closed: boolean): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, userId, channelId);
      if (!channel.is_direct) throw unavailable();
      const result = await transaction.updateTable("channel_members")
        .set({ dm_closed_through: closed ? channel.event_sequence : null })
        .where("channel_id", "=", channelId).where("user_id", "=", userId).executeTakeFirst();
      if (!result.numUpdatedRows) throw unavailable();
    });
  }

  private activeChannelMembers(database: Database, channel: { id: string; workspace_id: string }) {
    return this.activeWorkspaceMembers(database, channel.workspace_id)
      .innerJoin("channel_members as membership", "membership.user_id", "person.id")
      .where("membership.channel_id", "=", channel.id);
  }

  private otherChannelPeople(database: Database, userId: string, channel: { id: string; workspace_id: string }) {
    return this.activeChannelMembers(database, channel)
      .leftJoin("user_avatars as avatar", "avatar.user_id", "person.id")
      .select(["person.id", "person.name", "avatar.id as avatar_id"])
      .where("person.id", "!=", userId);
  }

  private async channelPeople(database: Database, userId: string, channel: { id: string; workspace_id: string }): Promise<ChatPerson[]> {
    const people = await this.otherChannelPeople(database, userId, channel).orderBy("person.name").orderBy("person.id").execute();
    return people.map(({ id, name, avatar_id }) => chatPerson(id, name, avatar_id));
  }

  private async referenceChoices(
    database: Database, userId: string, channel: { id: string; workspace_id: string },
  ) {
    const users = await this.channelPeople(database, userId, channel);
    const channels = await this.visibleChannels(database, userId)
      .clearSelect().select(["channel.id", "channel.name"])
      .where("workspace.id", "=", channel.workspace_id)
      .where(isRoomChannel)
      .where((filter) => filter.or([filter("channel.id", "=", channel.id), filter("channel.visibility", "=", "workspace")]))
      .orderBy("channel.name").orderBy("channel.id").execute();
    const roleAudiences = new Map<string, RoleAudience>();
    const roleMembers = await database.selectFrom("workspace_custom_roles as role")
      .innerJoin("workspace_custom_role_members as assignment", (join) => join
        .onRef("assignment.workspace_id", "=", "role.workspace_id").onRef("assignment.role_id", "=", "role.id"))
      .innerJoin("channel_members as membership", (join) => join
        .onRef("membership.user_id", "=", "assignment.user_id").on("membership.channel_id", "=", channel.id))
      .innerJoin("workspace_members as workspace_member", (join) => join
        .onRef("workspace_member.user_id", "=", "assignment.user_id").onRef("workspace_member.workspace_id", "=", "role.workspace_id"))
      .where("role.workspace_id", "=", channel.workspace_id).where("role.retired_at", "is", null)
      .where("workspace_member.revoked_at", "is", null).where("assignment.user_id", "!=", userId)
      .select(["role.id", "role.name", "role.handle", "assignment.user_id"])
      .orderBy("role.name").orderBy("role.id").orderBy("assignment.user_id").execute();
    for (const { id, name, handle, user_id } of roleMembers) {
      const role = roleAudiences.get(id);
      if (role) role.recipients.push(user_id);
      else roleAudiences.set(id, { id, name, handle, recipients: [user_id] });
    }
    const agents = await this.availableBuiltInAgents(database, channel.id);
    return { users, channels, roleAudiences, agents };
  }

  async messageReferenceChoices(userId: string, channelId: string): Promise<MessageReferenceChoices> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, userId, channelId);
      const { users, channels, roleAudiences, agents } = await this.referenceChoices(transaction, userId, channel);
      const roles = [...roleAudiences.values()].map(({ id, name, handle, recipients }) => ({ id, name, handle, memberCount: recipients.length }));
      return { users, channels, ...(roles.length && { roles }), ...(agents.length && { agents }) };
    });
  }

  async createChannel(userId: string, input: { name: string; description: string; visibility: ChannelVisibility }): Promise<ChatChannel> {
    return this.db.transaction().execute(async (transaction) => {
      const { id: workspaceId, role, channel_creation_policy } = await this.workspaceForRole(transaction, userId, "member", { lock: true, allowDemo: true });
      if (!canCreateChannel(role, channel_creation_policy)) throw new RequestError(403, "Your workspace role cannot create channels.");
      const channel = await transaction.insertInto("channels").values({ workspace_id: workspaceId, ...input })
        .onConflict((conflict) => conflict.columns(["workspace_id", "name"]).doNothing())
        .returning(["id", "name", "description", "visibility"]).executeTakeFirst();
      if (!channel) throw new RequestError(409, "That channel name is already in use.");
      await transaction.insertInto("channel_members").values({ channel_id: channel.id, user_id: userId, role: "owner" }).execute();
      if (channel.visibility === "workspace") {
        await transaction.insertInto("channel_members").columns(["channel_id", "user_id"]).expression(
          transaction.selectFrom("workspace_members")
            .select([sql<string>`${channel.id}::uuid`.as("channel_id"), "user_id"])
            .where("workspace_id", "=", workspaceId).where("user_id", "!=", userId).where("revoked_at", "is", null),
        ).execute();
      }
      return channelOf({ ...channel, role: "owner", workspace_role: role });
    });
  }

  async updateChannel(userId: string, channelId: string, input: { name: string; description: string }): Promise<ChatChannel> {
    const requireOwner = (channel: ChannelRecord) => {
      if (!ownsRoom(channel)) throw new RequestError(403, "Only the channel owner can edit channel settings.");
    };
    try {
      return await this.db.transaction().execute(async (transaction) => {
        const visible = await this.memberChannel(transaction, userId, channelId);
        requireOwner(visible);
        // Creation, renames, and membership changes acquire the workspace lock before channel locks.
        await transaction.selectFrom("workspaces").select("id").where("id", "=", visible.workspace_id).forUpdate().executeTakeFirstOrThrow();
        requireWritableChannel(await this.lockChannel(transaction, channelId));
        const channel = await this.memberChannel(transaction, userId, channelId);
        requireOwner(channel);
        if (channel.name === input.name && channel.description === input.description) return channelOf(channel);

        await transaction.updateTable("channels").set(input).where("id", "=", channelId).execute();
        await this.recordChannelUpdate(transaction, channelId);
        return channelOf({ ...channel, ...input });
      });
    } catch (error) {
      if (error instanceof DatabaseError && error.code === "23505" && error.constraint === "channels_workspace_id_name_key") {
        throw new RequestError(409, "That channel name is already in use.");
      }
      throw error;
    }
  }

  private async lockOwnedRoom(database: Database, userId: string, channelId: string) {
    const visible = await this.memberChannel(database, userId, channelId);
    if (!ownsRoom(visible)) throw new RequestError(403, "Only the channel owner can manage this channel.");
    await database.selectFrom("workspaces").select("id").where("id", "=", visible.workspace_id).forUpdate().executeTakeFirstOrThrow();
    await this.lockChannel(database, channelId);
    const channel = await this.memberChannel(database, userId, channelId);
    if (!ownsRoom(channel)) throw new RequestError(403, "Only the channel owner can manage this channel.");
    return channel;
  }

  async channelOwnershipCandidates(userId: string, channelId: string): Promise<ChatPerson[]> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, userId, channelId);
      if (!ownsRoom(channel)) throw new RequestError(403, "Only the channel owner can transfer ownership.");
      return this.channelPeople(transaction, userId, channel);
    });
  }

  async transferChannelOwnership(userId: string, channelId: string, memberId: string): Promise<ChatChannel> {
    return this.db.transaction().execute(async (transaction) => {
      const channel = await this.lockOwnedRoom(transaction, userId, channelId);
      const successor = await this.otherChannelPeople(transaction, userId, channel).where("person.id", "=", memberId).executeTakeFirst();
      if (!successor) throw unavailable();
      await transaction.updateTable("channel_members").set({ role: "member" })
        .where("channel_id", "=", channelId).where("user_id", "=", userId).execute();
      await transaction.updateTable("channel_members").set({ role: "owner" })
        .where("channel_id", "=", channelId).where("user_id", "=", successor.id).execute();
      await this.recordChannelUpdate(transaction, channelId);
      return channelOf({ ...channel, role: "member" });
    });
  }

  private async recordChannelUpdate(database: Database, channelId: string): Promise<void> {
    const sequence = await this.nextSequence(database, channelId);
    await database.insertInto("channel_events").values({
      channel_id: channelId, sequence, kind: "channel.updated", subject_id: channelId, viewer_id: null,
    }).execute();
  }

  async setChannelArchived(userId: string, channelId: string, archived: boolean): Promise<ChatChannel> {
    return this.db.transaction().execute(async (transaction) => {
      const channel = await this.lockOwnedRoom(transaction, userId, channelId);
      if (archived && channel.default_channel_id === channelId) {
        throw new RequestError(409, "Choose a different default channel before archiving this one.");
      }
      if (archived === Boolean(channel.archived_at)) return channelOf(channel);

      if (archived) {
        // Federation peers cannot read an archive. Existing local copies of received messages remain.
        await transaction.updateTable("channel_shares")
          .set({ invite_digest: null, access_digest: null, revoked_at: sql<Date>`clock_timestamp()` })
          .where("channel_id", "=", channelId).where("revoked_at", "is", null).execute();
        await transaction.deleteFrom("mention_push_jobs").where("channel_id", "=", channelId).execute();
      }
      const { archived_at } = await transaction.updateTable("channels")
        .set({ archived_at: archived ? sql<Date>`clock_timestamp()` : null })
        .where("id", "=", channelId).returning("archived_at").executeTakeFirstOrThrow();
      await this.recordChannelUpdate(transaction, channelId);
      return channelOf({ ...channel, archived_at, shared_with: null });
    });
  }

  async deleteChannel(userId: string, channelId: string, confirmation: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const channel = await this.lockOwnedRoom(transaction, userId, channelId);
      if (channel.default_channel_id === channelId) {
        throw new RequestError(409, "Choose a different default channel before deleting this one.");
      }
      if (confirmation !== channel.name) throw new RequestError(409, "Enter the current channel name to confirm deletion.");

      // Queue physical cleanup in the same transaction that removes all access to the records.
      await transaction.insertInto("attachment_removals").columns(["object_key"]).expression(
        transaction.selectFrom("message_attachments").select("object_key").where("channel_id", "=", channelId),
      ).execute();
      await transaction.deleteFrom("message_attachments").where("channel_id", "=", channelId).execute();
      await this.revokeChannelAgents(transaction, channelId);
      // Keep the agent and its credentials when another assignment survives. A last-channel deletion still uses the existing cascade.
      await transaction.updateTable("built_in_agent_settings as settings")
        .set({ channel_id: sql<string>`coalesce((select grant_row.channel_id from agent_channel_grants as grant_row
          where grant_row.agent_id = settings.agent_id and grant_row.channel_id != ${channelId}
            and grant_row.revoked_at is null order by grant_row.channel_id limit 1), settings.channel_id)` })
        .where("settings.channel_id", "=", channelId).execute();
      await transaction.deleteFrom("channels").where("id", "=", channelId).execute();
    });
  }

  private requirePrivateChannelOwner(channel: ChannelRecord): void {
    if (channel.is_direct || channel.visibility !== "private" || channel.role !== "owner") {
      throw new RequestError(403, "Only the owner of a private channel can manage its members.");
    }
  }

  async listChannelGuestAccess(userId: string, channelId: string) {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, userId, channelId);
      this.requirePrivateChannelOwner(channel);
      const invites = await activeGuestInvites(transaction).select(["invite.id", "invite.email", "invite.expires_at"])
        .where("invite.channel_id", "=", channelId).orderBy("invite.email").execute();
      const grants = await transaction.selectFrom("guest_channel_access as guest").innerJoin("user as person", "person.id", "guest.user_id")
        .select(["person.id", "person.name", "person.email", "guest.joined_at"])
        .where("guest.channel_id", "=", channelId).where("guest.revoked_at", "is", null).orderBy("person.name").execute();
      return { invitations: invites.map(({ id, email, expires_at }) => ({ id, email, expiresAt: expires_at.toISOString() })),
        guests: grants.map(({ id, name, email, joined_at }) => ({ id, name, email, joinedAt: joined_at.toISOString() })) };
    });
  }

  private async lockGuestManager(database: Database, userId: string, channelId: string) {
    const channel = await this.memberChannel(database, userId, channelId);
    this.requirePrivateChannelOwner(channel);
    await this.lockChannel(database, channelId);
    const current = await this.memberChannel(database, userId, channelId);
    this.requirePrivateChannelOwner(current);
    return current;
  }

  private async ensureGuestChannelUnshared(database: Database, channelId: string): Promise<void> {
    const share = await database.selectFrom("channel_shares").select("id")
      .where("channel_id", "=", channelId).where("revoked_at", "is", null)
      .where(({ or, eb }) => or([eb("peer_id", "is not", null), eb("expires_at", ">", sql<Date>`clock_timestamp()`)]))
      .executeTakeFirst();
    if (share) throw new RequestError(409, "Disconnect channel sharing and cancel outstanding share invitations before inviting guests.");
  }

  async createChannelGuestInvitation(userId: string, channelId: string, email: string) {
    return this.db.transaction().execute(async (transaction) => {
      const channel = await this.lockGuestManager(transaction, userId, channelId);
      requireWritableChannel(channel);
      await this.ensureGuestChannelUnshared(transaction, channelId);
      if (await transaction.selectFrom("user").select("id").where("email", "=", email).executeTakeFirst()) {
        throw new RequestError(409, "This email already has an Eldstad account.");
      }
      if (await activeGuestInvites(transaction).select("invite.id").where("invite.channel_id", "=", channelId)
        .where("invite.email", "=", email).executeTakeFirst()) {
        throw new RequestError(409, "A guest invitation already exists for this email in this channel.");
      }
      const token = `eld_guest_${randomBytes(32).toString("base64url")}`;
      const invite = await transaction.insertInto("channel_guest_invites")
        .values({ channel_id: channelId, email, secret_digest: digestSecret(token), created_by: userId })
        .returning(["id", "expires_at"]).executeTakeFirstOrThrow();
      return { invitation: { id: invite.id, email, expiresAt: invite.expires_at.toISOString() }, token };
    });
  }

  async revokeChannelGuestInvitation(userId: string, channelId: string, invitationId: string) {
    await this.db.transaction().execute(async (transaction) => {
      await this.lockGuestManager(transaction, userId, channelId);
      const invite = await transaction.updateTable("channel_guest_invites")
        .set({ revoked_at: sql<Date>`clock_timestamp()`, secret_digest: null, verification_digest: null })
        .where("channel_id", "=", channelId).where("id", "=", invitationId).where("secret_digest", "is not", null)
        .returning("id").executeTakeFirst();
      if (!invite) throw invitationUnavailable();
    });
  }

  async revokeChannelGuest(userId: string, channelId: string, guestId: string) {
    await this.db.transaction().execute(async (transaction) => {
      await this.lockGuestManager(transaction, userId, channelId);
      const grant = await transaction.updateTable("guest_channel_access").set({ revoked_at: sql<Date>`clock_timestamp()` })
        .where("channel_id", "=", channelId).where("user_id", "=", guestId).where("revoked_at", "is", null)
        .returning("user_id").executeTakeFirst();
      if (!grant) throw unavailable();
      await transaction.deleteFrom("session").where("userId", "=", guestId).execute();
    });
  }

  async guestInvitationInfo(token: string) {
    if (!guestInvitePattern.test(token)) throw invitationUnavailable();
    const invite = await activeGuestInvitation(this.db, token);
    if (!invite) throw invitationUnavailable();
    return { channel: { id: invite.channelId, name: invite.name }, email: invite.email };
  }

  async issueGuestSignupVerification(email: string, inviteToken: string): Promise<string | undefined> {
    if (!guestInvitePattern.test(inviteToken)) return undefined;
    const token = `eld_guest_verify_${randomBytes(32).toString("base64url")}`;
    return this.db.transaction().execute(async (transaction) => {
      const invite = await activeGuestInvitation(transaction, inviteToken);
      if (!invite || invite.email !== email) return undefined;
      const state = await this.signInState(transaction, invite.workspace_id);
      if (!state || state.required || !state.sign_in_methods.includes("password")) return undefined;
      const verification = await transaction.updateTable("channel_guest_invites").set({ verification_digest: digestSecret(token),
        verification_issued_at: sql<Date>`clock_timestamp()`, verification_expires_at: sql<Date>`clock_timestamp() + interval '30 minutes'` })
        .where("id", "=", invite.id).where("secret_digest", "=", digestSecret(inviteToken))
        .where(({ or, eb }) => or([eb("verification_issued_at", "is", null),
          eb("verification_issued_at", "<=", sql<Date>`clock_timestamp() - interval '5 minutes'`)]))
        .returning("id").executeTakeFirst();
      return verification ? token : undefined;
    });
  }

  async cancelGuestSignupVerification(token: string) {
    await this.db.updateTable("channel_guest_invites").set({ verification_digest: null })
      .where("verification_digest", "=", digestSecret(token)).execute();
  }

  async finishGuestSignup(token: string, name: string, passwordHash: string) {
    if (!guestVerificationPattern.test(token)) throw invitationUnavailable();
    const invite = await activeGuestInvitation(this.db, token, true);
    if (!invite) throw invitationUnavailable();
    await this.acceptGuestInvitation(token, { name, email: invite.email, passwordHash }, true);
    return { email: invite.email };
  }

  private async acceptGuestInvitation(token: string, identity: WorkspaceIdentity, verified: boolean) {
    return this.db.transaction().execute(async (transaction) => {
      const initial = await activeGuestInvitation(transaction, token, verified);
      if (!initial) throw invitationUnavailable();
      await transaction.selectFrom("workspaces").select("id").where("id", "=", initial.workspace_id).forShare().executeTakeFirstOrThrow();
      await this.lockChannel(transaction, initial.channelId);
      const invite = await activeGuestInvitation(transaction, token, verified);
      if (!invite || invite.email !== identity.email.toLowerCase()) throw invitationUnavailable();
      await this.ensureGuestChannelUnshared(transaction, invite.channelId);
      await this.ensureSignupMethod(transaction, invite.workspace_id, "providerId" in identity ? identity : undefined);
      const userId = await this.createWorkspaceAccount(transaction, identity, true);
      if (!userId) throw invitationUnavailable();
      await transaction.insertInto("guest_channel_access").values({ user_id: userId, channel_id: invite.channelId,
        joined_sequence: invite.event_sequence, read_through: invite.event_sequence }).execute();
      await transaction.updateTable("channel_guest_invites").set({ accepted_by: userId, secret_digest: null, verification_digest: null })
        .where("id", "=", invite.id).execute();
      return userId;
    });
  }

  async getChannelShare(userId: string, channelId: string): Promise<FederationShare | null> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, userId, channelId);
      this.requireShareOwner(channel);
      const share = await transaction.selectFrom("channel_shares").select(["id", "expires_at", "peer_name"])
        .where("channel_id", "=", channelId).where("revoked_at", "is", null)
        .where((filter) => filter.or([filter("peer_id", "is not", null), filter("expires_at", ">", sql<Date>`clock_timestamp()`)]))
        .executeTakeFirst();
      return share ? shareOf(share) : null;
    });
  }

  async createChannelShare(userId: string, channelId: string): Promise<{ share: FederationShare; token: string }> {
    const token = randomBytes(32).toString("base64url");
    return this.db.transaction().execute(async (transaction) => {
      await this.lockShareOwner(transaction, userId, channelId);
      if (await transaction.selectFrom("guest_channel_access").select("user_id").where("channel_id", "=", channelId)
        .where("revoked_at", "is", null).executeTakeFirst()
        || await activeGuestInvites(transaction).select("invite.id").where("invite.channel_id", "=", channelId).executeTakeFirst()) {
        throw new RequestError(409, "Remove channel guests and pending guest invitations before sharing.");
      }
      await transaction.updateTable("channel_shares")
        .set({ invite_digest: null, revoked_at: sql<Date>`clock_timestamp()` })
        .where("channel_id", "=", channelId).where("revoked_at", "is", null).where("peer_id", "is", null)
        .where("expires_at", "<=", sql<Date>`clock_timestamp()`).execute();
      const share = await transaction.insertInto("channel_shares")
        .values({ channel_id: channelId, invite_digest: digestSecret(token) })
        .onConflict((conflict) => conflict.doNothing()).returning(["id", "expires_at", "peer_name"]).executeTakeFirst();
      if (!share) throw new RequestError(409, "Disconnect the current share before creating a new invitation.");
      return { share: shareOf(share), token };
    });
  }

  async revokeChannelShare(userId: string, channelId: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      await this.lockShareOwner(transaction, userId, channelId);
      const share = await transaction.updateTable("channel_shares")
        .set({ invite_digest: null, access_digest: null, revoked_at: sql<Date>`clock_timestamp()` })
        .where("channel_id", "=", channelId).where("revoked_at", "is", null)
        .returning(["id", "peer_id"]).executeTakeFirst();
      if (share?.peer_id) await this.recordShareUpdate(transaction, channelId, share.id);
    });
  }

  private requireShareOwner(channel: ChannelRecord): void {
    if (channel.is_direct || channel.workspace_role !== "owner") {
      throw new RequestError(403, "Only workspace owners who belong to this channel can share it.");
    }
  }

  private async lockShareOwner(database: Database, userId: string, channelId: string): Promise<void> {
    const channel = await this.memberChannel(database, userId, channelId);
    this.requireShareOwner(channel);
    await database.selectFrom("workspaces").select("id").where("id", "=", channel.workspace_id).forShare().executeTakeFirstOrThrow();
    const locked = await this.lockChannel(database, channelId);
    // Both workspace demotion and channel removal can change sharing authority while we wait.
    this.requireShareOwner(await this.memberChannel(database, userId, channel.id));
    requireWritableChannel(locked);
  }

  async acceptChannelShare(input: ShareClaim) {
    const inviteDigest = digestSecret(input.token);
    const accessDigest = digestSecret(input.accessToken);
    return this.db.transaction().execute(async (transaction) => {
      // Look up the opaque invitation before trying to acquire any channel lock.
      const invitation = await transaction.selectFrom("channel_shares").select("channel_id")
        .where("invite_digest", "=", inviteDigest).executeTakeFirst();
      if (!invitation) throw unavailable();
      await this.lockChannel(transaction, invitation.channel_id);
      const grant = await transaction.selectFrom("channel_shares as share")
        .innerJoin("channels as channel", "channel.id", "share.channel_id")
        .innerJoin("workspaces as workspace", "workspace.id", "channel.workspace_id")
        .select(["share.id", "share.peer_id", "share.peer_name", "share.access_digest",
          "channel.id as channel_id", "channel.name", "channel.description", "channel.event_sequence",
          "workspace.name as workspace_name", "workspace.installation_id"])
        .where("share.channel_id", "=", invitation.channel_id).where("share.invite_digest", "=", inviteDigest)
        .where(isRoomChannel)
        .where("share.revoked_at", "is", null).where("share.expires_at", ">", sql<Date>`clock_timestamp()`)
        .executeTakeFirst();
      if (!grant || grant.installation_id === input.peerId) throw unavailable();
      if (grant.peer_id === null) {
        await transaction.updateTable("channel_shares").set({
          peer_id: input.peerId, peer_name: input.peerName, access_digest: accessDigest, start_sequence: grant.event_sequence,
        }).where("id", "=", grant.id).execute();
        await this.recordShareUpdate(transaction, grant.channel_id, grant.id);
      } else if (grant.peer_id !== input.peerId || grant.peer_name !== input.peerName || grant.access_digest !== accessDigest) {
        throw unavailable();
      }
      return { channel: { id: grant.channel_id, name: grant.name, description: grant.description }, workspaceName: grant.workspace_name };
    });
  }

  private async recordShareUpdate(database: Database, channelId: string, shareId: string): Promise<void> {
    const sequence = await this.nextSequence(database, channelId);
    await database.insertInto("channel_events").values({
      channel_id: channelId, sequence, kind: "share.updated", subject_id: shareId, viewer_id: null,
    }).execute();
  }

  private async sharedChannel(database: Database, channelId: string, accessDigest: string, lock = false) {
    const query = database.selectFrom("channel_shares as share")
      .innerJoin("channels as channel", "channel.id", "share.channel_id")
      .innerJoin("workspaces as workspace", "workspace.id", "channel.workspace_id")
      .select(["share.id", "share.peer_id", "share.peer_name", "share.start_sequence",
        "channel.name", "channel.description", "workspace.name as workspace_name", "workspace.installation_id"])
      .where("share.channel_id", "=", channelId).where("share.access_digest", "=", accessDigest)
      .where(isRoomChannel)
      .where("share.revoked_at", "is", null);
    const grant = await (lock ? query.forShare("share") : query).executeTakeFirst();
    if (!grant || grant.peer_id === null || grant.peer_name === null || grant.start_sequence === null) throw unavailable();
    return { ...grant, peer_id: grant.peer_id, peer_name: grant.peer_name, start_sequence: grant.start_sequence };
  }

  async readSharedChannel(channelId: string, accessToken: string) {
    return this.db.transaction().execute(async (transaction) => {
      const grant = await this.sharedChannel(transaction, channelId, digestSecret(accessToken), true);
      const rows = await selectMessages(transaction, false).where("messages.channel_id", "=", channelId)
        .where("messages.sequence", ">", grant.start_sequence)
        .where((filter) => filter.or([filter("messages.author_id", "is not", null), filter("messages.channel_share_id", "=", grant.id)]))
        .where(visibleMessage("messages", grant))
        .where((filter) => filter.or([filter("messages.thread_id", "is", null), filter.exists(
          filter.selectFrom("messages as root").select("root.id").whereRef("root.id", "=", "messages.thread_id")
            .whereRef("root.channel_id", "=", "messages.channel_id").where("root.sequence", ">", grant.start_sequence)
            .where((root) => root.or([root("root.author_id", "is not", null), root("root.channel_share_id", "=", grant.id)])),
        )])).orderBy("messages.sequence").execute();
      const messages = rows.map((row) => {
        const author = savedAuthor(row);
        return messageOf(row, row.author_id ? federatedAuthor(grant.installation_id, grant.workspace_name, author) : author);
      });
      return { channel: { id: channelId, name: grant.name, description: grant.description }, workspaceName: grant.workspace_name, messages };
    });
  }

  async postSharedMessage(channelId: string, accessToken: string, input: FederatedPost): Promise<ChatMessage> {
    const accessDigest = digestSecret(accessToken);
    return this.db.transaction().execute(async (transaction) => {
      await this.sharedChannel(transaction, channelId, accessDigest);
      await this.lockChannel(transaction, channelId);
      const grant = await this.sharedChannel(transaction, channelId, accessDigest);
      const existing = await transaction.selectFrom("messages").selectAll()
        .where("channel_id", "=", channelId).where("channel_share_id", "=", grant.id)
        .where("federated_author_id", "=", input.author.id).where("idempotency_key", "=", input.idempotencyKey).executeTakeFirst();
      if (existing) {
        if (existing.body !== input.body || existing.thread_id !== input.threadId) {
          throw new RequestError(409, "This send ID is already associated with another message.");
        }
        return messageOf(existing, federatedAuthor(grant.peer_id, grant.peer_name,
          { id: input.author.id, name: existing.federated_author_name ?? input.author.name }));
      }
      if (input.threadId !== null) {
        const root = await transaction.selectFrom("messages").select("id")
          .where("channel_id", "=", channelId).where("id", "=", input.threadId).where("thread_id", "is", null)
          .where("sequence", ">", grant.start_sequence)
          .where((filter) => filter.or([filter("author_id", "is not", null), filter("channel_share_id", "=", grant.id)]))
          .where(visibleMessage("messages", grant))
          .executeTakeFirst();
        if (!root) throw new RequestError(422, "That thread does not exist in this channel.");
      }
      const sequence = await this.nextSequence(transaction, channelId);
      const message = await transaction.insertInto("messages").values({
        channel_id: channelId, channel_share_id: grant.id, federated_author_id: input.author.id, federated_author_name: input.author.name,
        body: input.body, idempotency_key: input.idempotencyKey, thread_id: input.threadId, sequence,
      }).returningAll().executeTakeFirstOrThrow();
      await this.recordPost(transaction, channelId, sequence, message.id);
      return messageOf(message, federatedAuthor(grant.peer_id, grant.peer_name, input.author));
    });
  }

  async getChannelMembers(userId: string, channelId: string): Promise<{ members: ChannelMemberChoice[] }> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, userId, channelId);
      this.requirePrivateChannelOwner(channel);
      const members = await transaction.selectFrom("workspace_members as membership")
        .innerJoin("user as person", "person.id", "membership.user_id")
        .leftJoin("channel_members as channel_member", (join) => join.onRef("channel_member.user_id", "=", "person.id")
          .on("channel_member.channel_id", "=", channelId))
        .select(["person.id", "person.name", "channel_member.role"])
        .where("membership.workspace_id", "=", channel.workspace_id).where("membership.revoked_at", "is", null)
        .orderBy("person.name").orderBy("person.id").execute();
      return { members };
    });
  }

  async getChannelPeople(userId: string, channelId: string): Promise<ChannelPeople> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, userId, channelId);
      if (channel.is_direct) throw unavailable();
      const members = await this.activeChannelMembers(transaction, channel)
        .leftJoin("user_avatars as avatar", "avatar.user_id", "person.id")
        .select(["person.id", "person.name", "avatar.id as avatar_id", "membership.role"])
        .orderBy(sql`case membership.role when 'owner' then 0 else 1 end`)
        .orderBy("person.name").orderBy("person.id").execute();
      const guests = channel.visibility === "private"
        ? await transaction.selectFrom("guest_channel_access as guest").innerJoin("user as person", "person.id", "guest.user_id")
          .select(["person.id", "person.name"])
          .where("guest.channel_id", "=", channelId).where("guest.revoked_at", "is", null)
          .orderBy("person.name").orderBy("person.id").execute()
        : [];
      return { people: [
        ...members.map(({ id, name, avatar_id, role }) => ({ ...chatPerson(id, name, avatar_id), role })),
        ...guests.map(({ id, name }) => ({ id, name, role: "guest" as const })),
      ] };
    });
  }

  async setPrivateChannelMember(userId: string, channelId: string, memberId: string, allowed: boolean): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, userId, channelId);
      this.requirePrivateChannelOwner(channel);
      // Workspace-level changes acquire the same lock before taking channel locks.
      await transaction.selectFrom("workspaces").select("id").where("id", "=", channel.workspace_id).forUpdate().executeTakeFirstOrThrow();
      const locked = await this.lockChannel(transaction, channelId);
      this.requirePrivateChannelOwner(await this.memberChannel(transaction, userId, channelId));
      requireWritableChannel(locked);
      const person = await transaction.selectFrom("workspace_members").select("user_id")
        .where("workspace_id", "=", channel.workspace_id).where("user_id", "=", memberId)
        .where("revoked_at", "is", null).executeTakeFirst();
      if (!person) throw unavailable();

      if (allowed) {
        await transaction.insertInto("channel_members").values({ channel_id: channelId, user_id: memberId, role: "member" })
          .onConflict((conflict) => conflict.doNothing()).execute();
        return;
      }
      const member = await transaction.selectFrom("channel_members").select("role")
        .where("channel_id", "=", channelId).where("user_id", "=", memberId).executeTakeFirst();
      if (member?.role === "owner") throw new RequestError(409, "The channel owner’s access cannot be removed.");
      await transaction.deleteFrom("channel_members").where("channel_id", "=", channelId).where("user_id", "=", memberId).execute();
      await this.revokeChannelAgents(transaction, channelId, memberId);
    });
  }

  private async revokeChannelAgents(database: Database, channelId: string, ownerId?: string): Promise<void> {
    let agents = database.selectFrom("agents").select("id")
      .where("id", "in", database.selectFrom("agent_channel_grants").select("agent_id")
        .where("channel_id", "=", channelId).where("revoked_at", "is", null));
    if (ownerId !== undefined) agents = agents.where("owner_id", "=", ownerId);
    const locked = await agents.orderBy("id").forUpdate().execute();
    if (!locked.length) return;
    // An owner edit may have removed this grant while we waited for the agent lock.
    const removed = await database.updateTable("agent_channel_grants").set({ revoked_at: sql<Date>`clock_timestamp()` })
      .where("channel_id", "=", channelId).where("agent_id", "in", locked.map(({ id }) => id))
      .where("revoked_at", "is", null).returning("agent_id").execute();
    if (removed.length) {
      await database.updateTable("agents").set({ secret_digest: null, revoked_at: sql<Date>`clock_timestamp()` })
        .where("id", "in", removed.map(({ agent_id }) => agent_id)).where("revoked_at", "is", null)
        .where("id", "not in", database.selectFrom("agent_channel_grants").select("agent_id").where("revoked_at", "is", null)).execute();
    }
  }

  async findChannelForLink(userId: string, kind: ChannelLinkKind, id: string): Promise<string> {
    let query = this.visibleChannels(this.db, userId);
    if (kind === "handoffs") {
      query = query.where("channel.id", "in", this.db.selectFrom("agent_handoffs").select("channel_id").where("id", "=", id));
    } else {
      let target = this.db.selectFrom("messages").select("channel_id").where("id", "=", id).where(visibleMessage("messages"));
      if (kind === "threads") target = target.where("thread_id", "is", null);
      query = query.where("channel.id", "in", target);
    }
    const channel = await query.executeTakeFirst();
    if (!channel) throw unavailable();
    return channel.id;
  }

  async searchMessages(userId: string, term: string, channelId?: string, window?: { since?: Date; until?: Date },
    filters?: { authorId?: string; hasFile?: boolean }): Promise<ChatSearchResponse> {
    if (!term && !filters) return { results: [], hasMore: false };
    let visible = this.visibleChannelLabels(this.db, userId);
    if (channelId) visible = visible.where("channel.id", "=", channelId);
    const visibleIds = visible.clearSelect().select("channel.id");

    const query = sql`plainto_tsquery('simple', ${term})`;
    const bodyMatches = sql<boolean>`to_tsvector('simple', messages.body) @@ ${query}`;
    const publishedFiles = this.db.selectFrom("message_attachments").where("message_id", "is not", null);
    const matchingFiles = publishedFiles
      .where(sql<boolean>`
        to_tsvector('simple', regexp_replace(file_name, '[^[:alnum:]]+', ' ', 'g'))
        @@ plainto_tsquery('simple', regexp_replace(${term}, '[^[:alnum:]]+', ' ', 'g'))
      `);
    const messageFiles = publishedFiles.whereRef("message_attachments.channel_id", "=", sql.ref("messages.channel_id"))
      .whereRef("message_attachments.message_id", "=", sql.ref("messages.id"));
    let matches = selectMessages(this.db, false)
      .innerJoin(visible.as("search_channel"), "search_channel.id", "messages.channel_id")
      .where("messages.deleted_at", "is", null);
    if (term) {
      const matched = this.db.selectFrom("messages").select("id").where("channel_id", "in", visibleIds).where(bodyMatches)
        .union(matchingFiles.select("message_id as id").where("channel_id", "in", visibleIds).$narrowType<{ id: string }>());
      matches = matches.where("messages.id", "in", matched);
    }
    if (filters?.authorId) matches = matches.where("messages.author_id", "=", filters.authorId);
    if (window?.since) matches = matches.where("messages.created_at", ">=", window.since);
    if (window?.until) matches = matches.where("messages.created_at", "<", window.until);
    if (filters?.hasFile) matches = matches.where((filter) => filter.exists(messageFiles.select("id")));
    // Per-query markers cannot be supplied by message authors. Only text and UTF-16 ranges leave the server.
    const marker = "__eldstad_" + randomBytes(16).toString("hex") + "__";
    const headlineOptions = `StartSel=${marker}, StopSel=${marker}, MinWords=8, MaxWords=24, MaxFragments=1`;
    const rows = await matches
      .select(["search_channel.name as channel_name", "search_channel.is_direct"])
      .select((term ? sql<string>`case when ${bodyMatches}
        then ts_headline('simple', messages.body, ${query}, ${headlineOptions})
        else messages.body end` : sql<string>`messages.body`).as("snippet"))
      .$if(Boolean(term), (builder) => builder.select(sql<string[]>`array${matchingFiles.select("file_name")
        .whereRef("message_attachments.channel_id", "=", sql.ref("messages.channel_id"))
        .whereRef("message_attachments.message_id", "=", sql.ref("messages.id")).orderBy("position")}`.as("matched_filenames")))
      .$if(filters?.hasFile === true, (builder) => builder.select(sql<string[]>`array${messageFiles.select("file_name")
        .orderBy("position")}`.as("attachment_filenames")))
      .orderBy("messages.created_at", "desc").orderBy("messages.id", "desc").limit(SEARCH_RESULT_LIMIT + 1).execute();

    return {
      results: rows.slice(0, SEARCH_RESULT_LIMIT).map((row) => ({
        messageId: row.id, channelId: row.channel_id, channelName: row.channel_name, threadId: row.thread_id,
        ...(row.is_direct && { direct: true }),
        authorName: savedAuthor(row).name, createdAt: row.created_at.toISOString(),
        ...(row.edited_at && { editedAt: row.edited_at.toISOString() }),
        ...searchPreview(row.snippet, marker),
        ...(row.matched_filenames?.length && { matchedFilenames: row.matched_filenames }),
        ...(row.attachment_filenames?.length && { attachmentFilenames: row.attachment_filenames }),
      })),
      hasMore: rows.length > SEARCH_RESULT_LIMIT,
    };
  }

  async checkPersonalTaskChannel(userId: string, channelId: string): Promise<void> {
    const channel = await this.visibleChannelLabels(this.db, userId).where("channel.id", "=", channelId).executeTakeFirst();
    if (!channel) throw unavailable();
  }

  async personalTaskRecentMessages(userId: string, window: { since: Date; until: Date }, channelId?: string) {
    let visible = this.visibleChannelLabels(this.db, userId);
    if (channelId) visible = visible.where("channel.id", "=", channelId);
    const rows = await selectMessages(this.db, false)
      .innerJoin(visible.as("source_channel"), "source_channel.id", "messages.channel_id")
      .select(["source_channel.name as channel_name", "source_channel.is_direct"])
      .where("messages.created_at", ">=", window.since).where("messages.created_at", "<", window.until)
      .where("messages.deleted_at", "is", null)
      .where("messages.is_handoff", "=", false).where("messages.body", "!=", "")
      .orderBy("messages.created_at", "desc").orderBy("messages.id", "desc").limit(8).execute();
    return rows.map((row) => ({ ...personalAgentMessageOf(row), label: row.is_direct ? row.channel_name : `#${row.channel_name}`,
      thread: { channelId: row.channel_id, threadId: row.thread_id ?? row.id } }));
  }

  async readPersonalAgentSource(userId: string, messageId: string): Promise<
    (PersonalAgentContextMessage & { label: string; thread: { channelId: string; threadId: string } }) | undefined> {
    const visible = this.visibleChannelLabels(this.db, userId);
    const row = await selectMessages(this.db, false)
      .innerJoin(visible.as("source_channel"), "source_channel.id", "messages.channel_id")
      .select(["source_channel.name as channel_name", "source_channel.is_direct"])
      .where("messages.id", "=", messageId).where("messages.deleted_at", "is", null)
      .where("messages.is_handoff", "=", false).where("messages.body", "!=", "").executeTakeFirst();
    return row && { ...personalAgentMessageOf(row), label: row.is_direct ? row.channel_name : `#${row.channel_name}`,
      thread: { channelId: row.channel_id, threadId: row.thread_id ?? row.id } };
  }

  async personalAgentChannelContext(userId: string, channelId: string, threadId?: string,
    sourceIds?: string[], selectedMessageId?: string, requireVisibleThread = false): Promise<PersonalAgentChannelContext> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, userId, channelId);
      requireWritableChannel(channel);
      await this.checkThread(transaction, channel.id, threadId ?? null);
      const label = channel.is_direct ? channel.name : `#${channel.name}`;
      const guest = await transaction.selectFrom("guest_channel_access").select("joined_sequence")
        .where("channel_id", "=", channel.id).where("revoked_at", "is", null)
        .orderBy("joined_sequence", "desc").executeTakeFirst();
      const share = await transaction.selectFrom("channel_shares").select(["id", "start_sequence"])
        .where("channel_id", "=", channel.id).where("peer_id", "is not", null).where("revoked_at", "is", null).executeTakeFirst();

      // Use the intersection of full-member, guest and active peer history. A reply inherits its root's boundary.
      let audience = selectMessages(transaction, false).where("messages.channel_id", "=", channel.id);
      if (guest) audience = audience.where("messages.sequence", ">", guest.joined_sequence);
      if (share?.start_sequence != null) {
        audience = audience.where("messages.sequence", ">", share.start_sequence)
          .where((filter) => filter.or([filter("messages.author_id", "is not", null), filter("messages.channel_share_id", "=", share.id)]));
      }
      const visible = audience.where("messages.deleted_at", "is", null).where("messages.is_handoff", "=", false);
      const usable = sourceIds ? visible.where("messages.id", "in", sourceIds) : visible.where("messages.body", "!=", "");
      if (threadId === undefined) {
        if (sourceIds?.length === 0) return { label, messages: [] };
        const rows = await usable.where("messages.thread_id", "is", null).orderBy("messages.sequence", "desc")
          .limit(sourceIds?.length ?? personalAgentContextLimit).execute();
        return { label, messages: rows.reverse().map(personalAgentMessageOf) };
      }
      const root = await audience.where("messages.id", "=", threadId).where("messages.thread_id", "is", null).executeTakeFirst();
      if (!root) {
        if (selectedMessageId || requireVisibleThread) throw unavailable();
        return { label, messages: [] };
      }
      const selected = selectedMessageId === root.id ? root : selectedMessageId
        ? await audience.where("messages.id", "=", selectedMessageId).where("messages.thread_id", "=", threadId).executeTakeFirst()
        : undefined;
      if (selectedMessageId && (!selected || selected.deleted_at !== null || selected.is_handoff)) throw unavailable();
      if (sourceIds?.length === 0) return { label, messages: [] };
      const limit = sourceIds?.length ?? personalAgentContextLimit - 1;
      const replies = await usable.where("messages.thread_id", "=", threadId).orderBy("messages.sequence", "desc").limit(limit).execute();
      const selectedReply = selected?.thread_id != null && (!sourceIds || sourceIds.includes(selected.id)) ? selected : undefined;
      const messages = includeSelectedAgentMessage(replies.reverse(), selectedReply, limit).map(personalAgentMessageOf);
      if (root.deleted_at === null && !root.is_handoff
          && (sourceIds ? sourceIds.includes(root.id) : root.body || selectedMessageId === root.id)) {
        messages.unshift(personalAgentMessageOf(root));
      }
      return { label, messages };
    });
  }

  private visibleChannelLabels(database: Database, userId: string) {
    return this.visibleChannels(database, userId).clearSelect()
      .select("channel.id").select([conversationName.as("name"), isDirectChannel.as("is_direct")]);
  }

  private followedThreads(database: Database, userId: string | Expression<string>) {
    return database.selectFrom("messages as root")
      .leftJoin("thread_follows as follow", (join) => join.onRef("follow.channel_id", "=", "root.channel_id")
        .onRef("follow.thread_id", "=", "root.id").on("follow.user_id", "=", userId))
      .where("root.thread_id", "is", null).where(visibleMessage("root"))
      .where((filter) => filter.or([
        filter("follow.following", "=", true),
        filter.and([
          filter("follow.following", "is", null),
          filter.or([
            filter("root.author_id", "=", userId),
            filter.exists(filter.selectFrom("messages as participation").select("participation.id")
              .whereRef("participation.channel_id", "=", "root.channel_id")
              .whereRef("participation.thread_id", "=", "root.id")
              .where("participation.author_id", "=", userId).where("participation.deleted_at", "is", null)),
          ]),
        ]),
      ]));
  }

  private async threadActivity(database: Database, userId: string): Promise<ThreadActivityEntry[]> {
    const visible = this.visibleChannelLabels(database, userId);
    const followed = this.followedThreads(database, userId)
      .innerJoin(visible.as("activity_channel"), "activity_channel.id", "root.channel_id")
      .leftJoin("read_positions as position", (join) => join.onRef("position.channel_id", "=", "root.channel_id")
        .onRef("position.topic_id", "=", "root.id").on("position.user_id", "=", userId))
      .innerJoinLateral((query) => query.selectFrom("messages as reply").select("reply.id")
        .whereRef("reply.channel_id", "=", "root.channel_id").whereRef("reply.thread_id", "=", "root.id")
        .where("reply.deleted_at", "is", null)
        .orderBy("reply.sequence", "desc").limit(1).as("latest"), (join) => join.onTrue())
      .leftJoinLateral((query) => query.selectFrom("messages as unread")
        .select(["unread.id", sql<string>`count(*) over ()`.as("count")])
        .whereRef("unread.channel_id", "=", "root.channel_id").whereRef("unread.thread_id", "=", "root.id")
        .where("unread.sequence", ">", sql<string>`coalesce(position.through_sequence, 0)`)
        .where("unread.author_id", "is distinct from", userId).where("unread.deleted_at", "is", null)
        .orderBy("unread.sequence").limit(1).as("first_unread"), (join) => join.onTrue())
      .select(["root.id as root_id", "root.body as root_body", "root.deleted_at as root_deleted_at",
        "activity_channel.name as channel_name", "activity_channel.is_direct",
        "latest.id as reply_id", "first_unread.id as first_unread_reply_id", "first_unread.count as unread_count"]);
    const rows = await selectMessages(database).innerJoin(followed.as("activity"), "activity.reply_id", "messages.id")
      .select(["activity.root_id", "activity.root_body", "activity.root_deleted_at",
        "activity.channel_name", "activity.is_direct", "activity.first_unread_reply_id", "activity.unread_count"])
      .orderBy("messages.created_at", "desc").orderBy("messages.id").execute();
    return rows.map((row) => ({
      threadId: row.root_id,
      channelId: row.channel_id,
      channelName: row.channel_name,
      ...(row.is_direct && { direct: true }),
      subject: activityPreview(row.root_body, 160) || (row.root_deleted_at ? "Message deleted" : "Attachment"),
      latestReply: { author: savedAuthor(row), body: activityPreview(row.body, 240) || "Attachment", createdAt: row.created_at.toISOString() },
      latestReplyId: row.id,
      ...(row.first_unread_reply_id && { firstUnreadReplyId: row.first_unread_reply_id }),
      unreadCount: row.unread_count === null ? 0 : cursorOf(row.unread_count),
    }));
  }

  private async mentionActivity(database: Database, userId: string): Promise<MentionActivityEntry[]> {
    const visible = this.visibleChannelLabels(database, userId);
    const rows = await selectMessages(database)
      .innerJoin(visible.as("activity_channel"), "activity_channel.id", "messages.channel_id")
      .innerJoin("message_mention_recipients as mention", (join) => join
        .onRef("mention.channel_id", "=", "messages.channel_id").onRef("mention.message_id", "=", "messages.id")
        .on("mention.user_id", "=", userId).on("mention.active", "=", true))
      .leftJoin("read_positions as position", (join) => join.onRef("position.channel_id", "=", "messages.channel_id")
        .onRef("position.topic_id", "=", sql<string>`coalesce(messages.thread_id, messages.channel_id)`)
        .on("position.user_id", "=", userId))
      .where("messages.author_id", "!=", userId).where("messages.deleted_at", "is", null)
      .select(["activity_channel.name as channel_name", "activity_channel.is_direct", "mention.first_mentioned_at"])
      .select(sql<boolean>`not mention.activity_read and (mention.unread_edit or messages.sequence > coalesce(position.through_sequence, 0))`.as("unread"))
      .orderBy("mention.first_mentioned_at", "desc").orderBy("messages.id").execute();
    return rows.map((row) => ({
      messageId: row.id, threadId: row.thread_id, channelId: row.channel_id, channelName: row.channel_name,
      ...(row.is_direct && { direct: true }),
      author: savedAuthor(row), body: activityPreview(row.body, 240), createdAt: (row.first_mentioned_at ?? row.created_at).toISOString(), unread: row.unread,
    }));
  }

  private async handoffActivity(database: Database, userId: string): Promise<HandoffActivityEntry[]> {
    const visible = this.visibleChannelLabels(database, userId);
    const rows = await selectMessages(database, false)
      .innerJoin(visible.as("activity_channel"), "activity_channel.id", "messages.channel_id")
      .innerJoin("agent_handoffs as handoff", (join) => join
        .onRef("handoff.channel_id", "=", "messages.channel_id").onRef("handoff.message_id", "=", "messages.id")
        .onRef("handoff.thread_id", "=", "messages.thread_id").on("handoff.recipient_id", "=", userId))
      .leftJoin("read_positions as position", (join) => join.onRef("position.channel_id", "=", "handoff.channel_id")
        .onRef("position.topic_id", "=", "handoff.thread_id").on("position.user_id", "=", userId))
      .where("messages.deleted_at", "is", null)
      .select(["handoff.id as handoff_id", "handoff.thread_id as handoff_thread_id", "handoff.summary",
        "handoff.picked_up_agent_id", "handoff.reply_message_id", "activity_channel.name as channel_name"])
      .select(sql<boolean>`not handoff.activity_read and messages.sequence > coalesce(position.through_sequence, 0)`.as("unread"))
      .orderBy("messages.created_at", "desc").orderBy("messages.id").execute();
    return rows.map((row) => ({
      handoffId: row.handoff_id, threadId: row.handoff_thread_id, channelId: row.channel_id, channelName: row.channel_name,
      author: savedAuthor(row), summary: activityPreview(row.summary, 160), createdAt: row.created_at.toISOString(),
      state: handoffState(row), unread: row.unread,
    }));
  }

  async activity(userId: string): Promise<{ threads: ThreadActivityEntry[]; mentions: MentionActivityEntry[]; handoffs: HandoffActivityEntry[] }> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => ({
      threads: await this.threadActivity(transaction, userId),
      mentions: await this.mentionActivity(transaction, userId),
      handoffs: await this.handoffActivity(transaction, userId),
    }));
  }

  async markMentionRead(userId: string, messageId: string): Promise<void> {
    const visible = this.visibleChannels(this.db, userId).clearSelect().select("channel.id");
    await this.db.updateTable("message_mention_recipients").set({ unread_edit: false, activity_read: true })
      .where("user_id", "=", userId).where("message_id", "=", messageId).where("active", "=", true).where("activity_read", "=", false)
      .where("channel_id", "in", visible).execute();
  }

  async markHandoffRead(userId: string, handoffId: string): Promise<void> {
    const visible = this.visibleChannels(this.db, userId).clearSelect().select("channel.id");
    await this.db.updateTable("agent_handoffs").set({ activity_read: true })
      .where("recipient_id", "=", userId).where("id", "=", handoffId).where("activity_read", "=", false)
      .where("channel_id", "in", visible).execute();
  }

  async getPushPreferences(userId: string): Promise<ChatPushPreferences> {
    const membership = await this.db.selectFrom("workspace_members").select("followed_thread_push")
      .where("user_id", "=", userId).where("revoked_at", "is", null).executeTakeFirst();
    if (!membership) throw unavailable();
    return { followedThreads: membership.followed_thread_push };
  }

  async setPushPreferences(userId: string, { followedThreads }: ChatPushPreferences): Promise<void> {
    const membership = await this.db.updateTable("workspace_members").set({ followed_thread_push: followedThreads })
      .where("user_id", "=", userId).where("revoked_at", "is", null).returning("user_id").executeTakeFirst();
    if (!membership) throw unavailable();
  }

  async getChannelPushMode(userId: string, channelId: string): Promise<ChannelPushMode> {
    const membership = await this.visibleChannels(this.db, userId).clearSelect().select("membership.push_mode")
      .where("channel.id", "=", channelId).where(isRoomChannel).executeTakeFirst();
    if (!membership) throw unavailable();
    return membership.push_mode;
  }

  async setChannelPushMode(userId: string, channelId: string, mode: ChannelPushMode): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      await this.lockMemberChannel(transaction, userId, channelId, { roomOnly: true });
      await transaction.updateTable("channel_members").set({ push_mode: mode })
        .where("channel_id", "=", channelId).where("user_id", "=", userId).execute();
    });
  }

  async subscribePush(userId: string, { endpoint, keys }: ChatPushSubscription): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      await transaction.selectFrom("user").select("id").where("id", "=", userId).forNoKeyUpdate().executeTakeFirstOrThrow();
      const membership = await transaction.selectFrom("workspace_members").select("workspace_id")
        .where("user_id", "=", userId).where("revoked_at", "is", null).forShare().executeTakeFirst();
      if (!membership) throw unavailable();
      const devices = await transaction.selectFrom("push_subscriptions").select("endpoint").where("user_id", "=", userId).execute();
      if (devices.length >= PUSH_SUBSCRIPTION_LIMIT && !devices.some((device) => device.endpoint === endpoint)) {
        throw new RequestError(422, "Disable notifications on another device before adding this one.");
      }
      const saved = await transaction.insertInto("push_subscriptions").values({
        user_id: userId, endpoint, p256dh: keys.p256dh, auth: keys.auth,
      }).onConflict((conflict) => conflict.column("endpoint").doUpdateSet({
        user_id: userId, p256dh: keys.p256dh, auth: keys.auth,
        binding_id: sql<string>`case
          when push_subscriptions.user_id = ${userId} and push_subscriptions.p256dh = ${keys.p256dh}
            and push_subscriptions.auth = ${keys.auth} then push_subscriptions.binding_id
          else gen_random_uuid() end`,
      }).where((filter) => filter.or([
        filter("push_subscriptions.user_id", "=", userId),
        filter.and([
          filter("push_subscriptions.p256dh", "=", keys.p256dh),
          filter("push_subscriptions.auth", "=", keys.auth),
        ]),
      ]))).returning("id").executeTakeFirst();
      if (!saved) throw new RequestError(409, "Create a new notification subscription on this device.");
    });
  }

  async unsubscribePush(userId: string, endpoint: string): Promise<void> {
    await this.db.deleteFrom("push_subscriptions").where("user_id", "=", userId).where("endpoint", "=", endpoint).execute();
  }

  async claimPush(): Promise<PushJob | undefined> {
    await this.db.deleteFrom("mention_push_jobs").where((filter) => filter.or([
      filter("expires_at", "<=", sql<Date>`clock_timestamp()`),
      filter.and([filter("attempts", "=", PUSH_RETRY_SECONDS.length + 1), filter("run_after", "<=", sql<Date>`clock_timestamp()`)]),
    ])).execute();

    return this.db.transaction().execute(async (transaction) => {
      const due = await transaction.selectFrom("mention_push_jobs").select("id")
        .where("run_after", "<=", sql<Date>`clock_timestamp()`).where("expires_at", ">", sql<Date>`clock_timestamp()`)
        .where("attempts", "<", PUSH_RETRY_SECONDS.length + 1).orderBy("run_after").orderBy("id")
        .limit(1).forUpdate().skipLocked().executeTakeFirst();
      if (!due) return undefined;
      return transaction.updateTable("mention_push_jobs").set({
        attempts: sql<number>`attempts + 1`,
        run_after: sql<Date>`clock_timestamp() + interval '30 seconds'`,
      }).where("id", "=", due.id).returning(["id", "subscription_id", "binding_id", "message_id", "attempts"]).executeTakeFirstOrThrow();
    });
  }

  async authorizedPush(job: PushJob): Promise<{ subscription: ChatPushSubscription; kind: PushKind } | undefined> {
    const row = await this.db.selectFrom("mention_push_jobs as job")
      .innerJoin("push_subscriptions as device", (join) => join.onRef("device.id", "=", "job.subscription_id")
        .onRef("device.binding_id", "=", "job.binding_id"))
      .innerJoin("messages as message", (join) => join.onRef("message.channel_id", "=", "job.channel_id")
        .onRef("message.id", "=", "job.message_id"))
      .innerJoin("channels as channel", "channel.id", "job.channel_id")
      .innerJoin("channel_members as member", (join) => join.onRef("member.channel_id", "=", "channel.id")
        .onRef("member.user_id", "=", "device.user_id"))
      .innerJoin("workspace_members as workspace_member", (join) => join.onRef("workspace_member.workspace_id", "=", "channel.workspace_id")
        .onRef("workspace_member.user_id", "=", "device.user_id"))
      .leftJoin("read_positions as position", (join) => join.onRef("position.channel_id", "=", "channel.id")
        .onRef("position.user_id", "=", "device.user_id")
        .onRef("position.topic_id", "=", sql<string>`coalesce(message.thread_id, message.channel_id)`))
      .leftJoin("message_mention_recipients as mention", (join) => join
        .onRef("mention.channel_id", "=", "job.channel_id").onRef("mention.message_id", "=", "job.message_id")
        .onRef("mention.user_id", "=", "device.user_id").on("mention.active", "=", true))
      .where("job.id", "=", job.id).where("job.attempts", "=", job.attempts)
      .where("job.expires_at", ">", sql<Date>`clock_timestamp()`).where("workspace_member.revoked_at", "is", null)
      .where("message.deleted_at", "is", null)
      .where("channel.archived_at", "is", null)
      .where(sql<boolean>`message.author_id is distinct from device.user_id`)
      .where((filter) => filter.or([
        sql<boolean>`message.sequence > coalesce(position.through_sequence, 0)`, filter("mention.unread_edit", "=", true),
      ]))
      .select(["device.endpoint", "device.p256dh", "device.auth"])
      .select((filter) => filter.case()
        .when(filter.or([
          filter.and([filter("device.user_id", "=", filter.ref("channel.direct_user_low")),
            filter("message.author_id", "=", filter.ref("channel.direct_user_high"))]),
          filter.and([filter("device.user_id", "=", filter.ref("channel.direct_user_high")),
            filter("message.author_id", "=", filter.ref("channel.direct_user_low"))]),
          sql<boolean>`device.user_id = any(channel.direct_group_ids) and message.author_id = any(channel.direct_group_ids)`,
        ])).then("direct" as const)
        .when(filter.and([
          isRoomChannel,
          filter("member.push_mode", "!=", "muted"),
          filter("mention.activity_read", "=", false),
        ])).then("mention" as const)
        .when(filter.and([
          isRoomChannel,
          filter("member.push_mode", "=", "all"),
          filter("job.channel_message_eligible", "=", true),
          filter("mention.activity_read", "is distinct from", true),
        ])).then("channel" as const)
        .when(filter.and([
          isRoomChannel,
          filter.or([
            filter("member.push_mode", "=", "default"),
            filter.and([filter("member.push_mode", "=", "all"), filter("mention.activity_read", "is distinct from", true)]),
          ]),
          filter("job.followed_thread_eligible", "=", true),
          filter("workspace_member.followed_thread_push", "=", true),
          filter.exists(this.followedThreads(this.db, filter.ref("device.user_id")).select("root.id")
            .where("root.channel_id", "=", filter.ref("job.channel_id"))
            .where("root.id", "=", filter.ref("message.thread_id"))),
        ])).then("thread" as const).end().as("kind")).executeTakeFirst();
    if (!row?.kind) return;
    return { kind: row.kind, subscription: { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } } };
  }

  async finishPush(job: PushJob, outcome: PushOutcome): Promise<void> {
    const retryDelay = PUSH_RETRY_SECONDS[job.attempts - 1];
    if (outcome === "retry" && retryDelay !== undefined) {
      await this.db.updateTable("mention_push_jobs")
        .set({ run_after: sql<Date>`clock_timestamp() + ${retryDelay} * interval '1 second'` })
        .where("id", "=", job.id).where("attempts", "=", job.attempts).execute();
      return;
    }
    await this.db.transaction().execute(async (transaction) => {
      if (outcome === "gone") {
        // A stale delivery must not remove a subscription rebound to another user or already claimed again.
        await transaction.deleteFrom("push_subscriptions").where("id", "=", job.subscription_id)
          .where("binding_id", "=", job.binding_id)
          .where((filter) => filter.exists(filter.selectFrom("mention_push_jobs").select("id")
            .where("id", "=", job.id).where("attempts", "=", job.attempts))).execute();
      }
      await transaction.deleteFrom("mention_push_jobs").where("id", "=", job.id).where("attempts", "=", job.attempts).execute();
    });
  }

  async setThreadFollow(userId: string, threadId: string, following: boolean): Promise<void> {
    const channelId = await this.findChannelForLink(userId, "threads", threadId);
    await this.db.transaction().execute(async (transaction) => {
      await this.lockMemberChannel(transaction, userId, channelId);
      await this.checkThread(transaction, channelId, threadId);
      const changed = await transaction.insertInto("thread_follows").values({
        channel_id: channelId, user_id: userId, thread_id: threadId, following,
      }).onConflict((conflict) => conflict.columns(["channel_id", "user_id", "thread_id"])
        .doUpdateSet({ following }).where("thread_follows.following", "!=", following))
        .returning("thread_id").executeTakeFirst();
      if (!changed) return;
      const sequence = await this.nextSequence(transaction, channelId);
      await transaction.insertInto("channel_events").values({
        channel_id: channelId, sequence, kind: "follow.updated", subject_id: threadId, viewer_id: userId,
      }).execute();
    });
  }

  async messagePreviewBody(userId: string, channelId: string, messageId: string, editVersion: number): Promise<string> {
    const channels = this.visibleChannels(this.db, userId).clearSelect().select("channel.id")
      .where("channel.id", "=", channelId);
    const message = await this.db.selectFrom("messages").select("body")
      .where("channel_id", "in", channels).where("id", "=", messageId).where("edit_version", "=", editVersion)
      .where("deleted_at", "is", null).where("author_id", "is not", null).where("agent_id", "is", null)
      .where("slack_content", "is", null).where("is_handoff", "=", false).where("is_guest", "=", false)
      .executeTakeFirst();
    if (!message) throw unavailable();
    return message.body;
  }

  async snapshot(user: ChatUser, channelId?: string): Promise<ChatSnapshot> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, user.id, channelId);
      const messages = await selectMessages(transaction)
        .where("messages.channel_id", "=", channel.id).where(visibleMessage("messages")).orderBy("messages.sequence").execute();
      const reactionsByMessage = new Map<string, MessageReaction[]>();
      for (const { message_id, ...reaction } of await selectReactions(transaction, channel.id, user.id).execute()) {
        const existing = reactionsByMessage.get(message_id);
        if (existing) existing.push(reaction);
        else reactionsByMessage.set(message_id, [reaction]);
      }
      const projectedMessages = await projectMessages(transaction, channel.id, messages, !channel.is_direct && !channel.shared_with);
      const attachmentsByMessage = new Map<string, ChatAttachment[]>();
      for (const item of await this.publishedAttachments(transaction, channel.id).execute()) {
        const files = attachmentsByMessage.get(item.message_id);
        if (files) files.push(attachmentOf(item));
        else attachmentsByMessage.set(item.message_id, [attachmentOf(item)]);
      }
      const referencesByMessage = new Map<string, MessageReference[]>();
      for (const row of await this.messageReferences(transaction, channel.id).execute()) {
        const references = referencesByMessage.get(row.message_id);
        if (references) references.push(referenceOf(row));
        else referencesByMessage.set(row.message_id, [referenceOf(row)]);
      }
      const positions = await transaction.selectFrom("read_positions").select(["topic_id", "through_sequence"])
        .where("channel_id", "=", channel.id).where("user_id", "=", user.id).execute();
      const followed = await this.followedThreads(transaction, user.id).where("root.channel_id", "=", channel.id)
        .select("root.id").orderBy("root.sequence").execute();
      return {
        user,
        workspace: workspaceOfChannel(channel),
        channel: channelOf(channel),
        messages: projectedMessages.map((message) => {
          if (message.deleted) return message;
          const reactions = reactionsByMessage.get(message.id);
          return {
            ...withMessageDetails(message, attachmentsByMessage.get(message.id) ?? [], referencesByMessage.get(message.id) ?? []),
            ...(reactions && { reactions }),
          };
        }),
        readPositions: Object.fromEntries(positions.map((row) => [row.topic_id, cursorOf(row.through_sequence)])),
        followedThreadIds: followed.map((row) => row.id),
        cursor: cursorOf(channel.event_sequence),
      };
    });
  }

  private guestMessages(database: Database, channelId: string, joinedSequence: string, includeAgentAvatars: boolean = true) {
    return selectMessages(database, includeAgentAvatars ? "agents" : false).where("messages.channel_id", "=", channelId)
      .where("messages.sequence", ">", joinedSequence).where(visibleMessage("messages"))
      .where((filter) => filter.or([
        filter("messages.thread_id", "is", null),
        filter.exists(filter.selectFrom("messages as root").select("root.id")
          .whereRef("root.id", "=", "messages.thread_id").whereRef("root.channel_id", "=", "messages.channel_id")
          .where("root.thread_id", "is", null).where("root.sequence", ">", joinedSequence)),
      ]));
  }

  private async guestMessageDetails(database: Database, channelId: string, joinedSequence: string, rows: AttributedMessage[]) {
    const visible = new Set(rows.filter((message) => message.deleted_at === null).map(({ id }) => id));
    const attachments = new Map<string, ChatAttachment[]>();
    if (visible.size) {
      const files = await this.publishedAttachments(database, channelId)
        .where(sql<boolean>`message_id = any(${[...visible]}::uuid[])`).execute();
      for (const file of files) {
        const current = attachments.get(file.message_id) ?? [];
        current.push(attachmentOf(file));
        attachments.set(file.message_id, current);
      }
    }
    return rows.map((row) => {
      // Guest snapshots omit handoff metadata and cross-channel message and role references.
      const message = messageOf(row, savedAuthor(row));
      const result = { ...message, sequence: message.sequence - cursorOf(joinedSequence) };
      return withMessageDetails(result, attachments.get(row.id) ?? [], []);
    });
  }

  async guestSnapshot(userId: string) {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const { id, name, description, joined_sequence, read_through, archived_at } = await this.guestGrant(transaction, userId);
      const rows = await this.guestMessages(transaction, id, joined_sequence).orderBy("messages.sequence").execute();
      const messages = await this.guestMessageDetails(transaction, id, joined_sequence, rows);
      const through = cursorOf(read_through) - cursorOf(joined_sequence);
      return { channel: { id, name, description, ...(archived_at && { archived: true }) }, messages, readThrough: through,
        activity: messages.filter(({ author, sequence, deleted }) => sequence > through && author.id !== userId && !deleted)
          .slice(-50).reverse() };
    });
  }

  async searchGuestMessages(userId: string, term: string) {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const grant = await this.guestGrant(transaction, userId);
      const query = sql`plainto_tsquery('simple', ${term})`;
      const rows = await this.guestMessages(transaction, grant.id, grant.joined_sequence)
        .where("messages.deleted_at", "is", null)
        .where((filter) => filter.or([
          sql<boolean>`to_tsvector('simple', messages.body) @@ ${query}`,
          filter.exists(filter.selectFrom("message_attachments as file").select("file.id")
            .whereRef("file.message_id", "=", "messages.id").whereRef("file.channel_id", "=", "messages.channel_id")
            .where(sql<boolean>`to_tsvector('simple', regexp_replace(file.file_name, '[^[:alnum:]]+', ' ', 'g'))
              @@ plainto_tsquery('simple', regexp_replace(${term}, '[^[:alnum:]]+', ' ', 'g'))`)),
        ])).orderBy("messages.sequence", "desc").limit(SEARCH_RESULT_LIMIT).execute();
      return { messages: await this.guestMessageDetails(transaction, grant.id, grant.joined_sequence, rows) };
    });
  }

  async postGuestMessage(user: ChatUser, input: Pick<SendMessageInput, "idempotencyKey" | "threadId" | "body">): Promise<ChatMessage> {
    return this.db.transaction().execute(async (transaction) => {
      const grant = await this.guestGrant(transaction, user.id, true);
      requireWritableChannel(grant);
      const existing = await transaction.selectFrom("messages").selectAll()
        .where("channel_id", "=", grant.id).where("author_id", "=", user.id)
        .where("idempotency_key", "=", input.idempotencyKey).executeTakeFirst();
      const project = (message: MessageRecord) => {
        const projected = messageOf(message, chatPerson(user.id, user.name));
        return { ...projected, sequence: projected.sequence - cursorOf(grant.joined_sequence) };
      };
      if (existing) {
        if (cursorOf(existing.sequence) <= cursorOf(grant.joined_sequence) || existing.deleted_at
          || existing.body !== input.body || existing.thread_id !== input.threadId) {
          throw new RequestError(409, "This send ID is already associated with another message.");
        }
        return project(existing);
      }
      if (input.threadId !== null) {
        const thread = await this.guestMessages(transaction, grant.id, grant.joined_sequence)
          .where("messages.id", "=", input.threadId).where("messages.thread_id", "is", null).executeTakeFirst();
        if (!thread) throw unavailable();
      }
      const sequence = await this.nextSequence(transaction, grant.id);
      const message = await transaction.insertInto("messages").values({ channel_id: grant.id, author_id: user.id,
        body: input.body, idempotency_key: input.idempotencyKey, thread_id: input.threadId, sequence, is_guest: true,
      }).returningAll().executeTakeFirstOrThrow();
      const threadRecipients = this.pushEnabled && input.threadId
        ? await this.threadPushRecipients(transaction, grant.workspace_id, grant.id, input.threadId, user.id) : [];
      await this.recordPost(transaction, grant.id, sequence, message.id, { authorId: user.id, threadRecipients: threadRecipients.map(({ user_id }) => user_id) });
      return project(message);
    });
  }

  async markGuestRead(userId: string, through: number): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const grant = await this.guestGrant(transaction, userId, true);
      const latest = await this.guestMessages(transaction, grant.id, grant.joined_sequence)
        .orderBy("messages.sequence", "desc").executeTakeFirst();
      const baseline = cursorOf(grant.joined_sequence);
      const maximum = latest ? cursorOf(latest.sequence) : baseline;
      const next = Math.max(cursorOf(grant.read_through), baseline + Math.min(through, maximum - baseline));
      await transaction.updateTable("guest_channel_access").set({ read_through: String(next) })
        .where("user_id", "=", userId).where("channel_id", "=", grant.id).where("revoked_at", "is", null).execute();
    });
  }

  async guestAttachment(userId: string, attachmentId: string): Promise<{ attachment: ChatAttachment; key: string }> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const grant = await this.guestGrant(transaction, userId);
      const visible = this.guestMessages(transaction, grant.id, grant.joined_sequence).clearSelect()
        .where("messages.deleted_at", "is", null).select("messages.id");
      const row = await transaction.selectFrom("message_attachments").select(["id", "file_name", "size", "content_type", "object_key"])
        .where("channel_id", "=", grant.id).where("id", "=", attachmentId).where("message_id", "in", visible).executeTakeFirst();
      if (!row) throw unavailable();
      return { attachment: attachmentOf(row), key: row.object_key };
    });
  }

  private async lockChannel(database: Database, channelId: string): Promise<{ archived_at: Date | null }> {
    const channel = await database.selectFrom("channels").select("archived_at").where("id", "=", channelId).forUpdate().executeTakeFirst();
    if (!channel) throw unavailable();
    return channel;
  }

  private async lockMemberChannel(database: Database, userId: string, channelId?: string, { allowArchived = false, roomOnly = false } = {}) {
    const channel = await this.memberChannel(database, userId, channelId);
    if (roomOnly && channel.is_direct) throw unavailable();
    const locked = await this.lockChannel(database, channel.id);
    const membership = await database.selectFrom("channel_members").select(["channel_id", "role"])
      .where("channel_id", "=", channel.id).where("user_id", "=", userId).forShare().executeTakeFirst();
    if (!membership) throw channelId === undefined ? new RequestError(403, "You do not have access to this channel.") : unavailable();
    if (!allowArchived) requireWritableChannel(locked);
    return { ...membership, role: channel.is_direct ? "member" as const : membership.role,
      directPeerId: channel.direct_peer_id, directGroupIds: channel.direct_group_ids, workspaceId: channel.workspace_id };
  }

  private requireOwner(role: "owner" | "member"): void {
    if (role !== "owner") throw new RequestError(403, "Only the channel owner can manage webhooks.");
  }

  private async nextSequence(database: Database, channelId: string): Promise<string> {
    // The channel lock is held until commit, so replay order also follows commit order.
    const row = await database.updateTable("channels").set("event_sequence", sql`event_sequence + 1`)
      .where("id", "=", channelId).returning("event_sequence").executeTakeFirstOrThrow();
    return row.event_sequence;
  }

  private async checkThread(database: Database, channelId: string, threadId: string | null): Promise<void> {
    if (threadId === null) return;
    const thread = await database.selectFrom("messages").select("id")
      .where("id", "=", threadId).where("channel_id", "=", channelId).where("thread_id", "is", null)
      .where(visibleMessage("messages")).executeTakeFirst();
    if (!thread) throw new RequestError(404, "That thread does not exist in this channel.");
  }

  private publishedAttachments(database: Database, channelId: string) {
    return database.selectFrom("message_attachments").select(["id", "file_name", "size", "content_type", "message_id"])
      .where("channel_id", "=", channelId).where("message_id", "is not", null).orderBy("position")
      .$narrowType<{ message_id: string }>();
  }

  private messageReferences(database: Database, channelId: string) {
    return database.selectFrom("message_references").selectAll()
      .where("channel_id", "=", channelId).orderBy("start_offset");
  }

  private async resolveReferences(database: Database, userId: string, channelId: string, body: string, references: MessageReference[],
    previous?: { body: string; rows: MessageReferenceRow[] }): Promise<ResolvedReference[]> {
    const prior = previous?.rows.map((row) => ({ ...referenceOf(row), row })) ?? [];
    const carried = previous ? carryMessageReferences(previous.body, body, prior) : [];
    const retained = new Map<number, typeof prior[number]>();
    const matched = new Set<MessageReferenceRow>();
    for (const moved of carried) {
      if (references.some(({ kind, id, start, end }) => kind === moved.kind && id === moved.id && start === moved.start && end === moved.end)) {
        retained.set(moved.start, moved);
        matched.add(moved.row);
      }
    }
    // The editor may change text on both sides of a reference. Preserve the prior span and its audience when the chip was moved intact.
    for (const reference of references) {
      if (!previous || retained.has(reference.start)) continue;
      const label = body.slice(reference.start, reference.end);
      const match = prior.find((stored) => !matched.has(stored.row) && stored.kind === reference.kind && stored.id === reference.id
        && previous.body.slice(stored.start, stored.end) === label);
      if (match) {
        retained.set(reference.start, match);
        matched.add(match.row);
      }
    }

    const choices = retained.size < references.length
      ? await this.referenceChoices(database, userId, await this.memberChannel(database, userId, channelId)) : undefined;
    const users = new Map(choices?.users.map(({ id, name }) => [id, `@${name}`]));
    const channels = new Map(choices?.channels.map(({ id, name }) => [id, `#${name}`]));
    const agents = new Map(choices?.agents.map(({ id, name }) => [id, `@${name}`]));
    return references.map((reference) => {
      const stored = retained.get(reference.start);
      if (stored) return { ...reference, ...(stored.row.role_recipient_ids && { roleRecipients: stored.row.role_recipient_ids }) };
      const role = reference.kind === "role" ? choices?.roleAudiences.get(reference.id) : undefined;
      const label = reference.kind === "user" ? users.get(reference.id) : reference.kind === "channel" ? channels.get(reference.id)
        : reference.kind === "agent" ? agents.get(reference.id) : role && `@${role.handle}`;
      if (label !== body.slice(reference.start, reference.end)) {
        throw new RequestError(422, "One or more message references are unavailable. Choose them again.");
      }
      return { ...reference, ...(role && { roleRecipients: role.recipients }) };
    });
  }

  private async saveReferences(database: Database, channelId: string, messageId: string, references: ResolvedReference[]) {
    if (!references.length) return;
    await database.insertInto("message_references").values(references.map((reference) => ({
      channel_id: channelId,
      message_id: messageId,
      start_offset: reference.start,
      end_offset: reference.end,
      user_id: reference.kind === "user" ? reference.id : null,
      target_channel_id: reference.kind === "channel" ? reference.id : null,
      role_id: reference.kind === "role" ? reference.id : null,
      role_recipient_ids: reference.roleRecipients ?? null,
      agent_id: reference.kind === "agent" ? reference.id : null,
    }))).execute();
  }

  private async syncMentionRecipients(database: Database, channelId: string, messageId: string, references: ResolvedReference[], edit = false) {
    const current = new Set(references.flatMap(({ kind, id, roleRecipients }) => kind === "user" ? [id] : roleRecipients ?? []));
    const previous = await database.selectFrom("message_mention_recipients").select(["user_id", "first_mentioned_at", "active"])
      .where("channel_id", "=", channelId).where("message_id", "=", messageId).execute();
    const known = new Set(previous.filter(({ first_mentioned_at }) => first_mentioned_at).map(({ user_id }) => user_id));
    const removed = previous.filter(({ active, user_id }) => active && !current.has(user_id)).map(({ user_id }) => user_id);
    const restored = previous.filter(({ active, first_mentioned_at, user_id }) => !active && first_mentioned_at && current.has(user_id))
      .map(({ user_id }) => user_id);
    const added = [...current].filter((id) => !known.has(id));
    if (removed.length) await database.updateTable("message_mention_recipients").set({ active: false, unread_edit: false })
      .where("channel_id", "=", channelId).where("message_id", "=", messageId).where("user_id", "in", removed).execute();
    if (restored.length) await database.updateTable("message_mention_recipients").set({ active: true })
      .where("channel_id", "=", channelId).where("message_id", "=", messageId).where("user_id", "in", restored).execute();
    if (added.length) {
      const now = sql<Date>`clock_timestamp()`;
      await database.insertInto("message_mention_recipients").values(added.map((user_id) => ({
        channel_id: channelId, message_id: messageId, user_id, active: true, unread_edit: edit, first_mentioned_at: now,
      }))).onConflict((conflict) => conflict.columns(["channel_id", "message_id", "user_id"])
        .doUpdateSet({ active: true, unread_edit: edit, activity_read: false, first_mentioned_at: now })).execute();
    }
    return added;
  }

  private async threadPushRecipients(database: Database, workspaceId: string, channelId: string, threadId: string, authorId: string) {
    return database.selectFrom("channel_members as member")
      .innerJoin("workspace_members as workspace_member", (join) => join.onRef("workspace_member.user_id", "=", "member.user_id")
        .on("workspace_member.workspace_id", "=", workspaceId))
      .where("member.channel_id", "=", channelId).where("member.user_id", "!=", authorId)
      .where("member.push_mode", "in", ["default", "all"])
      .where("workspace_member.revoked_at", "is", null).where("workspace_member.followed_thread_push", "=", true)
      .where((filter) => filter.exists(this.followedThreads(database, filter.ref("member.user_id")).select("root.id")
        .where("root.channel_id", "=", channelId).where("root.id", "=", threadId)))
      .select("member.user_id").execute();
  }

  private async queuePush(database: Database, channelId: string, messageId: string,
    { recipients = [], threadRecipients = [] }: TargetedPush, authorId?: string | null) {
    const userIds = [...new Set([...recipients, ...threadRecipients])];
    if (!userIds.length && authorId === undefined) return;
    // Only new posts can produce an ordinary channel notification. An edit can add mentions.
    const channelMessage = authorId === undefined ? sql<boolean>`false`
      : sql<boolean>`(${isRoomChannel} and member.push_mode = 'all' and member.user_id is distinct from ${authorId})`;
    const devices = await database.selectFrom("push_subscriptions as device")
      .innerJoin("channel_members as member", (join) => join.onRef("member.user_id", "=", "device.user_id").on("member.channel_id", "=", channelId))
      .innerJoin("channels as channel", "channel.id", "member.channel_id")
      .innerJoin("workspace_members as workspace_member", (join) => join.onRef("workspace_member.user_id", "=", "member.user_id")
        .onRef("workspace_member.workspace_id", "=", "channel.workspace_id"))
      .select(["device.id as subscription_id", "device.binding_id", "device.user_id", channelMessage.as("channel_message_eligible")])
      .where("workspace_member.revoked_at", "is", null)
      .where((filter) => filter.or([isDirectChannel, filter("member.push_mode", "!=", "muted")]))
      .where((filter) => userIds.length ? filter.or([channelMessage, filter("device.user_id", "in", userIds)]) : channelMessage)
      .where(({ not, exists, selectFrom, ref }) => not(exists(selectFrom("message_mention_recipients")
        .select("user_id").where("channel_id", "=", channelId).where("message_id", "=", messageId)
        .where("user_id", "=", ref("device.user_id")).where("push_queued", "=", true))))
      .forKeyShare("device").execute();
    if (!devices.length) return;
    const followers = new Set(threadRecipients);
    await database.insertInto("mention_push_jobs").values(devices.map(({ user_id, ...device }) => ({
      ...device, channel_id: channelId, message_id: messageId, followed_thread_eligible: followers.has(user_id),
    }))).onConflict((conflict) => conflict.columns(["subscription_id", "message_id"]).doNothing()).execute();
    await database.insertInto("message_mention_recipients").values([...new Set(devices.map(({ user_id }) => user_id))].map((user_id) => ({
      channel_id: channelId, message_id: messageId, user_id, push_queued: true,
    }))).onConflict((conflict) => conflict.columns(["channel_id", "message_id", "user_id"])
      .doUpdateSet({ push_queued: true })).execute();
  }

  private async uploadChannel(database: Database, userId: string, channelId: string) {
    const channel = await this.memberChannel(database, userId, channelId);
    requireWritableChannel(channel);
    if (channel.shared_with !== null) {
      throw new RequestError(409, "Attachments are unavailable in shared channels.");
    }
    return channel;
  }

  async checkAttachmentUpload(userId: string, channelId: string): Promise<void> {
    await this.uploadChannel(this.db, userId, channelId);
  }

  async uploadAttachment(
    userId: string, channelId: string, input: AttachmentInput, writeObject: (key: string) => Promise<void>,
  ): Promise<ChatAttachment> {
    await this.db.transaction().execute(async (transaction) => {
      await this.lockMemberChannel(transaction, userId, channelId);
      const channel = await this.uploadChannel(transaction, userId, channelId);
      // Serialize space reservations without holding the quota or channel lock during object storage I/O.
      await sql`select pg_advisory_xact_lock(45081, 2)`.execute(transaction);
      const previous = await transaction.selectFrom("message_attachments")
        .select(["uploader_id", "file_name", "size", "digest"])
        .where("channel_id", "=", channelId).where("id", "=", input.id).executeTakeFirst();
      if (previous) {
        if (previous.uploader_id !== userId) throw unavailable();
        if (previous.file_name !== input.file_name || previous.size !== input.size || previous.digest !== input.digest) {
          throw new RequestError(409, "This upload ID is already associated with another file.");
        }
        return;
      }
      const usage = await transaction.selectFrom("message_attachments as attachment")
        .innerJoin("channels as room", "room.id", "attachment.channel_id")
        .select([
          sql<string>`coalesce(sum(attachment.size), 0)`.as("bytes"),
          sql<string>`count(*) filter (
            where attachment.uploader_id = ${userId} and attachment.message_id is null
          )`.as("drafts"),
        ]).where("room.workspace_id", "=", channel.workspace_id).executeTakeFirstOrThrow();
      if (BigInt(usage.bytes) + BigInt(input.size) > BigInt(this.attachmentQuota)) {
        throw new RequestError(413, "This workspace has reached its attachment storage limit.");
      }
      if (Number(usage.drafts) >= PENDING_ATTACHMENTS_PER_USER) {
        throw new RequestError(409, "Too many pending attachments. Send or remove some first.");
      }
      await transaction.insertInto("message_attachments").values({
        ...input, channel_id: channelId, uploader_id: userId, uploaded_at: null, message_id: null, position: null,
      }).execute();
    });

    return this.db.transaction().execute(async (transaction) => {
      const row = await transaction.selectFrom("message_attachments")
        .select(["id", "object_key", "uploader_id", "file_name", "size", "content_type", "digest", "uploaded_at"])
        .where("channel_id", "=", channelId).where("id", "=", input.id)
        .where((filter) => filter.or([filter("expires_at", "is", null), filter("expires_at", ">", sql<Date>`clock_timestamp()`)]))
        .forUpdate().executeTakeFirst();
      if (!row || row.uploader_id !== userId || row.digest !== input.digest
        || row.file_name !== input.file_name || row.size !== input.size) throw unavailable();
      await this.uploadChannel(transaction, userId, channelId);
      if (row.uploaded_at === null) {
        await writeObject(row.object_key);
        await transaction.updateTable("message_attachments").set({ uploaded_at: sql<Date>`clock_timestamp()` })
          .where("channel_id", "=", channelId).where("id", "=", input.id).execute();
      }
      return attachmentOf(row);
    });
  }

  async discardAttachment(userId: string, channelId: string, id: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      await this.memberChannel(transaction, userId, channelId);
      const row = await transaction.selectFrom("message_attachments").select(["uploader_id", "message_id"])
        .where("channel_id", "=", channelId).where("id", "=", id).forUpdate().executeTakeFirst();
      if (!row) return;
      if (row.uploader_id !== userId) throw unavailable();
      if (row.message_id !== null) throw new RequestError(409, "This attachment has already been sent.");
      await transaction.updateTable("message_attachments")
        .set({ expires_at: sql<Date>`clock_timestamp()`, cleanup_after: sql<Date>`clock_timestamp()` })
        .where("channel_id", "=", channelId).where("id", "=", id).execute();
    });
  }

  async publishedAttachment(userId: string, channelId: string, id: string): Promise<{ attachment: ChatAttachment; key: string }> {
    const visible = this.visibleChannels(this.db, userId).clearSelect().select("channel.id");
    const row = await this.db.selectFrom("message_attachments")
      .select(["id", "object_key", "file_name", "size", "content_type"])
      .where("channel_id", "=", channelId).where("id", "=", id).where("message_id", "is not", null)
      .where("channel_id", "in", visible).executeTakeFirst();
    if (!row) throw unavailable();
    return { attachment: attachmentOf(row), key: row.object_key };
  }

  async pruneAttachment(removeObject: (key: string) => Promise<void>): Promise<"removed" | "deferred" | "none"> {
    return this.db.transaction().execute(async (transaction) => {
      const orphan = await transaction.selectFrom("attachment_removals").select("object_key")
        .where("cleanup_after", "<=", sql<Date>`clock_timestamp()`)
        .orderBy("cleanup_after").limit(1).forUpdate().skipLocked().executeTakeFirst();
      if (orphan) {
        try {
          await removeObject(orphan.object_key);
        } catch {
          await transaction.updateTable("attachment_removals")
            .set({ cleanup_after: sql<Date>`clock_timestamp() + interval '5 minutes'` })
            .where("object_key", "=", orphan.object_key).execute();
          return "deferred";
        }
        await transaction.deleteFrom("attachment_removals").where("object_key", "=", orphan.object_key).execute();
        return "removed";
      }
      const row = await transaction.selectFrom("message_attachments").select(["channel_id", "id", "object_key"])
        .where("message_id", "is", null).where("cleanup_after", "<=", sql<Date>`clock_timestamp()`)
        .orderBy("cleanup_after").limit(1).forUpdate().skipLocked().executeTakeFirst();
      if (!row) return "none";
      try {
        await removeObject(row.object_key);
      } catch {
        await transaction.updateTable("message_attachments").set({
          cleanup_after: sql<Date>`clock_timestamp() + interval '5 minutes'`,
        }).where("channel_id", "=", row.channel_id).where("id", "=", row.id).execute();
        return "deferred";
      }
      await transaction.deleteFrom("message_attachments")
        .where("channel_id", "=", row.channel_id).where("id", "=", row.id).execute();
      return "removed";
    });
  }

  async post(user: ChatUser, input: SendMessageInput, selectedChannelId?: string): Promise<ChatMessage> {
    const attachmentIds = input.attachmentIds ?? [];
    if (!input.body && attachmentIds.length === 0) throw new RequestError(400, "Enter a message or add an attachment.");
    const references = checkedReferenceRanges(input.body, input.references ?? []);
    const referenceDigest = references.length ? createHash("sha256").update(JSON.stringify(references)).digest("hex") : null;
    return this.db.transaction().execute(async (transaction) => {
      const { channel_id: channelId, directPeerId, directGroupIds, workspaceId } = await this.lockMemberChannel(transaction, user.id, selectedChannelId);
      const existing = await transaction.selectFrom("messages").selectAll().select(steeredAgent)
        .where("channel_id", "=", channelId).where("author_id", "=", user.id)
        .where("idempotency_key", "=", input.idempotencyKey).executeTakeFirst();

      if (existing) {
        if (existing.deleted_at) throw new RequestError(409, "This message was deleted.");
        const attachments = (await this.publishedAttachments(transaction, channelId)
          .where("message_id", "=", existing.id).execute()).map(attachmentOf);
        const sameBody = existing.original_body_digest === null
          ? existing.body === input.body
          : existing.original_body_digest === digestMessageBody(input.body);
        if (!sameBody || existing.thread_id !== input.threadId || existing.original_reference_digest !== referenceDigest
          || !isDeepStrictEqual(attachments.map(({ id }) => id), attachmentIds)) {
          throw new RequestError(409, "This send ID is already associated with another message.");
        }
        const saved = (await this.messageReferences(transaction, channelId)
          .where("message_id", "=", existing.id).execute()).map(referenceOf);
        return withMessageDetails(messageOf(existing, chatPerson(user.id, user.name, user.avatarId)), attachments, saved);
      }

      if (directPeerId && !await this.activeWorkspaceMembers(transaction, workspaceId)
        .select("person.id").where("person.id", "=", directPeerId).executeTakeFirst()) {
        throw new RequestError(409, "This teammate is no longer in the workspace.");
      }
      await this.checkThread(transaction, channelId, input.threadId);
      const resolvedReferences = await this.resolveReferences(transaction, user.id, channelId, input.body, references);
      const attachments: ChatAttachment[] = [];
      if (attachmentIds.length > 0) {
        await this.uploadChannel(transaction, user.id, channelId);
        const staged = await transaction.selectFrom("message_attachments")
          .select(["id", "file_name", "size", "content_type", "uploaded_at"])
          .where("channel_id", "=", channelId).where("uploader_id", "=", user.id).where("id", "in", attachmentIds)
          .where("message_id", "is", null).where("expires_at", ">", sql<Date>`clock_timestamp()`)
          .orderBy("id").forUpdate().skipLocked().execute();
        if (staged.length !== attachmentIds.length) throw unavailable();
        if (staged.some(({ uploaded_at }) => uploaded_at === null)) throw new RequestError(422, "Finish uploading the attachments first.");
        const names = new Map(staged.map((row) => [row.id, attachmentOf(row)]));
        for (const id of attachmentIds) attachments.push(names.get(id)!);
      }
      const sequence = await this.nextSequence(transaction, channelId);
      const message = await transaction.insertInto("messages").values({
        channel_id: channelId,
        author_id: user.id,
        body: input.body,
        original_reference_digest: referenceDigest,
        idempotency_key: input.idempotencyKey,
        thread_id: input.threadId,
        sequence,
      }).returningAll().executeTakeFirstOrThrow();
      for (const [position, attachment] of attachments.entries()) {
        await transaction.updateTable("message_attachments").set({
          message_id: message.id, position, expires_at: null, cleanup_after: null,
        }).where("channel_id", "=", channelId).where("id", "=", attachment.id).execute();
      }
      await this.saveReferences(transaction, channelId, message.id, resolvedReferences);
      const agentIds = [...new Set(resolvedReferences.filter(({ kind }) => kind === "agent").map(({ id }) => id))];
      const steered = agentIds.length > 0 && await this.enqueueOrSteerBuiltInAgents(transaction, user.id, channelId, message, agentIds);
      const mentionRecipients = resolvedReferences.length
        ? await this.syncMentionRecipients(transaction, channelId, message.id, resolvedReferences) : [];
      let push: TargetedPush = {};
      if (this.pushEnabled) {
        let recipients = mentionRecipients;
        if (directPeerId) recipients = [directPeerId];
        else if (directGroupIds) {
          const active = await this.activeWorkspaceMembers(transaction, workspaceId)
            .select("person.id").where("person.id", "in", directGroupIds).where("person.id", "!=", user.id).execute();
          recipients = active.map(({ id }) => id);
        }
        const threadRecipients = !directPeerId && !directGroupIds && input.threadId
          ? await this.threadPushRecipients(transaction, workspaceId, channelId, input.threadId, user.id)
          : [];
        push = { recipients, threadRecipients: threadRecipients.map(({ user_id }) => user_id) };
      }
      await this.recordPost(transaction, channelId, sequence, message.id, { ...push, authorId: user.id });
      return withMessageDetails(messageOf({ ...message, steered_agent: steered }, chatPerson(user.id, user.name, user.avatarId)), attachments, references);
    });
  }

  async editMessage(user: ChatUser, selectedChannelId: string, messageId: string, input: EditMessageInput): Promise<ChatMessage> {
    return this.db.transaction().execute(async (transaction) => {
      const { channel_id: channelId } = await this.lockMemberChannel(transaction, user.id, selectedChannelId);
      let message = await transaction.selectFrom("messages").selectAll().select(steeredAgent)
        .where("channel_id", "=", channelId).where("id", "=", messageId).where("author_id", "=", user.id)
        .where("deleted_at", "is", null)
        .executeTakeFirst();
      if (!message) throw unavailable();

      const previousBody = message.body;
      const previousRows = await this.messageReferences(transaction, channelId).where("message_id", "=", messageId).execute();
      const previousReferences = previousRows.map(referenceOf);
      const references = input.references === undefined ? carryMessageReferences(previousBody, input.body, previousReferences)
        : checkedReferenceRanges(input.body, input.references);
      const referencesChanged = !isDeepStrictEqual(previousReferences, references)
        || references.some(({ start, end }) => previousBody.slice(start, end) !== input.body.slice(start, end));
      const changed = message.body !== input.body || referencesChanged;
      if (changed && message.edit_version !== input.expectedVersion) {
        throw new RequestError(409, "This message has changed. Reopen it to edit the latest version.");
      }
      const attachments = (await this.publishedAttachments(transaction, channelId)
        .where("message_id", "=", messageId).execute()).map(attachmentOf);
      if (!input.body && attachments.length === 0) throw new RequestError(400, "Enter a message or add an attachment.");

      if (changed) {
        const resolved = referencesChanged ? await this.resolveReferences(transaction, user.id, channelId, input.body, references,
          { body: message.body, rows: previousRows }) : undefined;
        const edited = await transaction.updateTable("messages").set({
          body: input.body,
          edited_at: sql<Date>`clock_timestamp()`,
          edit_version: message.edit_version + 1,
          // Retries of the original send must still match its original body.
          original_body_digest: message.original_body_digest ?? digestMessageBody(message.body),
        }).where("channel_id", "=", channelId).where("id", "=", messageId).returningAll().executeTakeFirstOrThrow();
        message = { ...edited, steered_agent: message.steered_agent };
        await this.updateBuiltInAgentSteering(transaction, channelId, messageId);
        if (resolved) {
          await transaction.deleteFrom("message_references").where("channel_id", "=", channelId).where("message_id", "=", messageId).execute();
          await this.saveReferences(transaction, channelId, messageId, resolved);
          const added = await this.syncMentionRecipients(transaction, channelId, messageId, resolved, true);
          if (this.pushEnabled && added.length) {
            await this.queuePush(transaction, channelId, messageId, { recipients: added });
          }
        }
        const sequence = await this.nextSequence(transaction, channelId);
        await transaction.insertInto("channel_events").values({
          channel_id: channelId, sequence, kind: "message.updated", subject_id: messageId, viewer_id: null,
        }).execute();
      }

      const reactions = (await selectReactions(transaction, channelId, user.id)
        .where("message_id", "=", messageId).execute()).map(({ emoji, count, reacted }) => ({ emoji, count, reacted }));
      return {
        ...withMessageDetails(messageOf(message, chatPerson(user.id, user.name, user.avatarId)), attachments, references),
        ...(reactions.length > 0 && { reactions }),
      };
    });
  }

  async deleteMessage(userId: string, selectedChannelId: string, messageId: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const { channel_id: channelId } = await this.lockMemberChannel(transaction, userId, selectedChannelId);
      const message = await transaction.selectFrom("messages").select("deleted_at")
        .where("channel_id", "=", channelId).where("id", "=", messageId).where("author_id", "=", userId)
        .executeTakeFirst();
      if (!message) throw unavailable();
      if (message.deleted_at) return;

      await transaction.updateTable("messages").set({
        body: "", slack_content: null, deleted_at: sql<Date>`clock_timestamp()`, pinned_at: null,
        edited_at: null, edit_version: 0, original_body_digest: null, original_reference_digest: null,
      }).where("channel_id", "=", channelId).where("id", "=", messageId).execute();
      await transaction.deleteFrom("message_references").where("channel_id", "=", channelId).where("message_id", "=", messageId).execute();
      await this.updateBuiltInAgentSteering(transaction, channelId, messageId);
      await transaction.deleteFrom("message_mention_recipients").where("channel_id", "=", channelId).where("message_id", "=", messageId).execute();
      await transaction.deleteFrom("message_reactions").where("channel_id", "=", channelId).where("message_id", "=", messageId).execute();
      await transaction.deleteFrom("saved_messages").where("channel_id", "=", channelId).where("message_id", "=", messageId).execute();
      await transaction.deleteFrom("mention_push_jobs").where("channel_id", "=", channelId).where("message_id", "=", messageId).execute();
      // Unpublish immediately and let attachment cleanup retry physical removal as needed.
      await transaction.updateTable("message_attachments").set({
        message_id: null, position: null, expires_at: sql<Date>`'-infinity'::timestamptz`, cleanup_after: sql<Date>`clock_timestamp()`,
      }).where("channel_id", "=", channelId).where("message_id", "=", messageId).execute();
      const sequence = await this.nextSequence(transaction, channelId);
      await transaction.insertInto("channel_events").values({
        channel_id: channelId, sequence, kind: "message.updated", subject_id: messageId, viewer_id: null,
      }).execute();
    });
  }

  private async recordPost(database: Database, channelId: string, sequence: string, messageId: string,
    { authorId = null, ...push }: TargetedPush & { authorId?: string | null } = {}): Promise<void> {
    if (this.pushEnabled) await this.queuePush(database, channelId, messageId, push, authorId);
    await database.insertInto("channel_events").values({
      channel_id: channelId, sequence, kind: "message.created", subject_id: messageId, viewer_id: null,
    }).execute();
  }

  private async requireChannelMember(database: Database, userId: string, channelId: string, lock = false): Promise<void> {
    const query = database.selectFrom("channel_members as membership")
      .innerJoin("channels as channel", "channel.id", "membership.channel_id")
      .select("membership.user_id").where("membership.channel_id", "=", channelId).where("membership.user_id", "=", userId)
      .where(isRoomChannel);
    const member = await (lock ? query.forShare("membership") : query).executeTakeFirst();
    if (!member) throw unavailable();
  }

  private unsharedChannel(channelId: Expression<string>) {
    return sql<boolean>`not exists (
      select 1 from channel_shares where channel_id = ${channelId}
        and revoked_at is null and peer_id is not null
    )`;
  }

  private builtInAgentChannel(database: Database, channelId: string) {
    return database.selectFrom("built_in_agent_settings as settings")
      .innerJoin("agents as agent", "agent.id", "settings.agent_id")
      .innerJoin("agent_channel_grants as grant", "grant.agent_id", "agent.id")
      .innerJoin("channels as channel", (join) => join.onRef("channel.id", "=", "grant.channel_id")
        .onRef("channel.workspace_id", "=", "settings.workspace_id"))
      .where("channel.id", "=", channelId).where("settings.enabled", "=", true)
      .where("channel.archived_at", "is", null).where("grant.revoked_at", "is", null)
      .where(this.unsharedChannel(sql<string>`channel.id`));
  }

  private async availableBuiltInAgents(database: Database, channelId: string) {
    return this.builtInAgentChannel(database, channelId).select(["agent.id", "agent.name"]).orderBy("agent.name").execute();
  }

  private builtInAgentDetails(database: Database, workspaceId: string) {
    return database.selectFrom("built_in_agent_settings as settings")
      .innerJoin("agents as agent", "agent.id", "settings.agent_id")
      .leftJoin("built_in_agent_avatars as avatar", "avatar.agent_id", "settings.agent_id")
      .where("settings.workspace_id", "=", workspaceId).selectAll("settings").select(["agent.name", "avatar.id as avatar_id"])
      .select(sql<string[]>`array(select grant_row.channel_id from agent_channel_grants as grant_row
        where grant_row.agent_id = settings.agent_id
          and (grant_row.revoked_at is null or grant_row.channel_id = settings.channel_id)
        order by (grant_row.channel_id = settings.channel_id) desc, grant_row.channel_id)`.as("channel_ids"));
  }

  private ownedBuiltInAgentRooms(database: Database, workspaceId: string, userId: string) {
    return this.visibleChannels(database, userId).clearSelect().where("channel.workspace_id", "=", workspaceId)
      .where("membership.role", "=", "owner").where(isRoomChannel);
  }

  private manageableBuiltInAgents(database: Database, workspaceId: string, userId: string) {
    const owned = this.ownedBuiltInAgentRooms(database, workspaceId, userId).select("channel.id");
    return this.builtInAgentDetails(database, workspaceId).where("settings.channel_id", "in", owned)
      .where((eb) => eb.not(eb.exists(eb.selectFrom("agent_channel_grants as assigned").select("assigned.channel_id")
        .whereRef("assigned.agent_id", "=", "settings.agent_id").where("assigned.revoked_at", "is", null)
        .where("assigned.channel_id", "not in", owned))));
  }

  private async managedBuiltInAgent(database: Database, workspaceId: string, userId: string, agentId: string) {
    const settings = await this.manageableBuiltInAgents(database, workspaceId, userId)
      .where("settings.agent_id", "=", agentId).executeTakeFirst();
    if (!settings) throw unavailable();
    return settings;
  }

  private builtInAgentConnectors(database: Database) {
    return database.selectFrom("built_in_agent_connectors").selectAll().orderBy("position");
  }

  async builtInAgentAvatar(viewerId: string, avatarId: string, guest: boolean): Promise<AvatarImage> {
    const base = this.db.selectFrom("built_in_agent_avatars as avatar").select(["avatar.content_type", "avatar.bytes"])
      .where("avatar.id", "=", avatarId);
    let avatar;
    if (guest) {
      avatar = await this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
        const grant = await this.guestGrant(transaction, viewerId);
        const visible = this.guestMessages(transaction, grant.id, grant.joined_sequence, false)
          .clearSelect().select("messages.id").where("messages.agent_id", "=", sql.ref<string>("avatar.agent_id"));
        return transaction.selectFrom("built_in_agent_avatars as avatar").select(["avatar.content_type", "avatar.bytes"])
          .where("avatar.id", "=", avatarId).where((filter) => filter.exists(visible)).executeTakeFirst();
      });
    } else {
      avatar = await base.where((filter) => filter.exists(filter.selectFrom("agent_channel_grants as grant")
        .innerJoin("channel_members as membership", "membership.channel_id", "grant.channel_id")
        .innerJoin("channels as channel", "channel.id", "grant.channel_id")
        .innerJoin("workspace_members as viewer", (join) => join.onRef("viewer.workspace_id", "=", "channel.workspace_id")
          .onRef("viewer.user_id", "=", "membership.user_id"))
        .whereRef("grant.agent_id", "=", "avatar.agent_id").where("membership.user_id", "=", viewerId)
        .where("viewer.revoked_at", "is", null)
        .where((eb) => eb.or([eb("grant.revoked_at", "is", null), eb.exists(eb.selectFrom("messages")
          .whereRef("messages.agent_id", "=", "grant.agent_id").whereRef("messages.channel_id", "=", "grant.channel_id")
          .where("messages.is_handoff", "=", false).where(visibleMessage("messages")).select("messages.id"))]))
        .select("grant.agent_id"))).executeTakeFirst();
    }
    if (!avatar) throw unavailable();
    return { contentType: avatar.content_type, bytes: avatar.bytes };
  }

  async setBuiltInAgentAvatar(userId: string, agentId: string, avatar: AvatarImage | null): Promise<{ avatarId?: string }> {
    return this.db.transaction().execute(async (transaction) => {
      const { id: workspaceId } = await this.workspaceForRole(transaction, userId, "admin", { lock: true });
      await this.managedBuiltInAgent(transaction, workspaceId, userId, agentId);
      const existing = await transaction.selectFrom("built_in_agent_avatars").select(["id", "bytes", "content_type"])
        .where("agent_id", "=", agentId).executeTakeFirst();
      if (!avatar && !existing) return {};
      if (avatar && existing?.content_type === avatar.contentType && existing.bytes.equals(avatar.bytes)) {
        return { avatarId: existing.id };
      }
      const avatarId = avatar ? randomUUID() : undefined;
      if (avatar && avatarId) {
        const image = { id: avatarId, content_type: avatar.contentType, bytes: avatar.bytes };
        await transaction.insertInto("built_in_agent_avatars").values({ agent_id: agentId, ...image })
          .onConflict((conflict) => conflict.column("agent_id").doUpdateSet(image)).execute();
      } else {
        await transaction.deleteFrom("built_in_agent_avatars").where("agent_id", "=", agentId).execute();
      }
      await transaction.updateTable("workspaces").set({ profile_version: sql<string>`profile_version + 1` })
        .where("id", "=", workspaceId).execute();
      return { ...(avatarId && { avatarId }) };
    });
  }

  async getBuiltInAgentSettings(userId: string): Promise<StoredBuiltInAgentSettings> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const workspace = await this.workspaceForRole(transaction, userId, "admin");
      const ownedRooms = this.ownedBuiltInAgentRooms(transaction, workspace.id, userId);
      const channels = await ownedRooms.select(["channel.id", "channel.name"]).where("channel.archived_at", "is", null)
        .where(this.unsharedChannel(sql<string>`channel.id`)).orderBy("channel.name").execute();
      const settings = await this.manageableBuiltInAgents(transaction, workspace.id, userId).orderBy("agent.name").execute();
      const connectors = settings.length ? await this.builtInAgentConnectors(transaction)
        .where("agent_id", "in", settings.map(({ agent_id }) => agent_id)).execute() : [];
      const byAgent = new Map<string, BuiltInAgentConnectorRecord[]>();
      for (const connector of connectors) {
        const group = byAgent.get(connector.agent_id);
        if (group) group.push(connector);
        else byAgent.set(connector.agent_id, [connector]);
      }
      return { channels, agents: settings.map((row) => builtInAgentConfig(row, byAgent.get(row.agent_id) ?? [])) };
    });
  }

  async requireAiProviderAdmin(userId: string): Promise<void> {
    await this.workspaceForRole(this.db, userId, "admin");
  }

  private async authorizeBuiltInAgentConnector(database: Database, userId: string, channelId: string, agentId?: string) {
    const { id: workspaceId } = await this.workspaceForRole(database, userId, "admin");
    const channel = await this.memberChannel(database, userId, channelId);
    if (!ownsRoom(channel) || channel.workspace_id !== workspaceId) {
      throw new RequestError(403, "Choose a channel you manage.");
    }
    if (agentId) await this.managedBuiltInAgent(database, workspaceId, userId, agentId);
    return channel;
  }

  async requireBuiltInAgentConnectorAccess(userId: string, channelId: string, agentId?: string) {
    const channel = await this.authorizeBuiltInAgentConnector(this.db, userId, channelId, agentId);
    if (channel.archived_at || channel.shared_with) throw new RequestError(409, "Choose an active, unshared channel.");
  }

  async builtInAgentConnectorCredentials(userId: string, channelId: string, url: string, agentId?: string) {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      await this.authorizeBuiltInAgentConnector(transaction, userId, channelId, agentId);
      if (!agentId) return undefined;
      return this.builtInAgentConnectors(transaction).where("agent_id", "=", agentId).where("url", "=", url).executeTakeFirst();
    });
  }

  private oauthFlow(database: Database, userId: string) {
    return database.selectFrom("built_in_agent_oauth_flows").selectAll()
      .where("user_id", "=", userId).where("expires_at", ">", sql<Date>`clock_timestamp()`);
  }

  private boundOAuthFlow(database: Database, binding: BuiltInAgentOAuthDraft) {
    return this.boundSavedAgentOAuthFlow(database, binding, [binding.channelId]);
  }

  private boundSavedAgentOAuthFlow(database: Database, binding: Omit<BuiltInAgentOAuthDraft, "channelId">, channelIds: string[]) {
    const flow = this.oauthFlow(database, binding.userId).where("id", "=", binding.flowId)
      .where("channel_id", "in", channelIds).where("url", "=", binding.url).where("status", "=", "connected");
    return binding.agentId ? flow.where("agent_id", "=", binding.agentId) : flow.where("agent_id", "is", null);
  }

  async builtInAgentConnectorPreviewChannel(userId: string, channelIds: string[], agentId: string | undefined,
    connection: { url: string; oauthFlowId?: string }): Promise<string> {
    if (connection.oauthFlowId) {
      const flow = await this.boundSavedAgentOAuthFlow(this.db,
        { flowId: connection.oauthFlowId, userId, agentId, url: connection.url }, channelIds).executeTakeFirst();
      if (!flow) throw new RequestError(422, "Connect this MCP server with OAuth before saving it.");
      return flow.channel_id;
    }
    const { id: workspaceId } = await this.workspaceForRole(this.db, userId, "admin");
    const eligible = await this.ownedBuiltInAgentRooms(this.db, workspaceId, userId).select("channel.id")
      .where("channel.id", "in", channelIds).where("channel.archived_at", "is", null)
      .where(this.unsharedChannel(sql<string>`channel.id`)).execute();
    const channelId = channelIds.find((id) => eligible.some((channel) => channel.id === id));
    if (!channelId) throw new RequestError(409, "Choose an active, unshared channel.");
    return channelId;
  }

  async createBuiltInAgentOAuthFlow(input: Omit<BuiltInAgentOAuthFlow, "id" | "status" | "expires_at">) {
    return this.db.transaction().execute(async (transaction) => {
      await this.authorizeBuiltInAgentConnector(transaction, input.user_id, input.channel_id, input.agent_id ?? undefined);
      await transaction.deleteFrom("built_in_agent_oauth_flows").where("expires_at", "<=", sql<Date>`clock_timestamp()`).execute();
      const row = await transaction.insertInto("built_in_agent_oauth_flows").values({
        ...input, status: "pending", expires_at: sql<Date>`clock_timestamp() + interval '15 minutes'`,
      }).returning("id").executeTakeFirstOrThrow();
      return row.id;
    });
  }

  async claimBuiltInAgentOAuthFlow(userId: string, stateDigest: string) {
    return this.db.transaction().execute(async (transaction) => {
      const flow = await this.oauthFlow(transaction, userId).where("state_digest", "=", stateDigest)
        .where("status", "=", "pending").forUpdate().executeTakeFirst();
      if (!flow?.secret) throw unavailable();
      await this.authorizeBuiltInAgentConnector(transaction, userId, flow.channel_id, flow.agent_id ?? undefined);
      await transaction.updateTable("built_in_agent_oauth_flows").set({ status: "exchanging" }).where("id", "=", flow.id).execute();
      return { ...flow, secret: flow.secret };
    });
  }

  async finishBuiltInAgentOAuthFlow(flowId: string, secret: string | null) {
    const updated = await this.db.updateTable("built_in_agent_oauth_flows")
      .set({ status: secret ? "connected" : "failed", secret }).where("id", "=", flowId)
      .where("status", "=", "exchanging").where("expires_at", ">", sql<Date>`clock_timestamp()`).returning("id").executeTakeFirst();
    return Boolean(updated);
  }

  async builtInAgentOAuthStatus(userId: string, flowId: string) {
    const flow = await this.oauthFlow(this.db, userId).where("id", "=", flowId).executeTakeFirst();
    if (!flow) throw unavailable();
    await this.requireBuiltInAgentConnectorAccess(userId, flow.channel_id, flow.agent_id ?? undefined);
    return flow.status === "exchanging" ? "pending" : flow.status;
  }

  async withBuiltInAgentOAuth<T>(binding: BuiltInAgentOAuthBinding,
    change: (secret: string | null, reconnect: boolean) => Promise<OAuthChange<T>>) {
    return this.db.transaction().execute(async (transaction) => {
      // Token refresh can rotate the credential. Serialize it with other refreshes and editor saves.
      await sql`set local lock_timeout = '4s'`.execute(transaction);
      if ("flowId" in binding) {
        const flow = await this.boundOAuthFlow(transaction, binding).forUpdate().executeTakeFirst();
        if (!flow?.secret) throw unavailable();
        const result = await change(flow.secret, false);
        if (result.secret || result.reconnect) await transaction.updateTable("built_in_agent_oauth_flows")
          .set(result.reconnect ? { status: "failed", secret: null } : { secret: result.secret })
          .where("id", "=", flow.id).execute();
        return result.value;
      }
      const connector = await this.builtInAgentConnectors(transaction).where("agent_id", "=", binding.agentId)
        .where("url", "=", binding.url).forUpdate().executeTakeFirst();
      const result = await change(connector?.oauth_state ?? null, connector?.oauth_needs_reconnect ?? false);
      if (connector?.oauth_state && (result.secret || result.reconnect)) {
        await transaction.updateTable("built_in_agent_connectors")
          .set({ ...(result.secret && { oauth_state: result.secret }), oauth_needs_reconnect: Boolean(result.reconnect) })
          .where("agent_id", "=", binding.agentId).where("url", "=", binding.url).execute();
      }
      return result.value;
    });
  }

  async setBuiltInAgent(userId: string, input: BuiltInAgentConfigInput & { channelIds: string[] }, updateId?: string): Promise<BuiltInAgentConfig> {
    return this.db.transaction().execute(async (transaction) => {
      const { id: workspaceId } = await this.workspaceForRole(transaction, userId, "admin", { lock: true });
      const previous = updateId ? await this.managedBuiltInAgent(transaction, workspaceId, userId, updateId) : undefined;
      const [primary, ...additional] = input.channelIds;
      const channelIds = [primary, ...additional.sort()];
      const affected = [...new Set([...channelIds, ...previous?.channel_ids ?? []])];
      await transaction.selectFrom("channels").select("id").where("id", "in", affected).orderBy("id").forUpdate().execute();
      const selected = await this.ownedBuiltInAgentRooms(transaction, workspaceId, userId)
        .where("channel.id", "in", channelIds).select(["channel.id", "channel.archived_at",
          this.unsharedChannel(sql<string>`channel.id`).as("unshared")]).execute();
      if (selected.length !== channelIds.length) throw new RequestError(403, "Choose channels you manage.");
      for (const channel of selected) {
        if (!input.enabled && previous?.channel_ids.includes(channel.id)) continue;
        requireWritableChannel(channel);
        if (!channel.unshared) throw new RequestError(409, "Choose channels that are not shared with another workspace.");
      }
      const duplicate = await this.builtInAgentDetails(transaction, workspaceId).where("agent.name", "=", input.name).executeTakeFirst();
      if (duplicate && duplicate.agent_id !== updateId) throw new RequestError(409, "That agent name is already in use.");

      const agentId = previous?.agent_id ?? (await transaction.insertInto("agents").values({
        name: input.name, owner_id: userId, secret_digest: null, revoked_at: new Date(), built_in: true, scopes: [],
      }).returning("id").executeTakeFirstOrThrow()).id;
      const savedConnectors = previous ? await this.builtInAgentConnectors(transaction)
        .where("agent_id", "=", agentId).forUpdate().execute() : [];
      const savedByUrl = new Map(savedConnectors.map((connector) => [connector.url, connector]));
      const connectors: BuiltInAgentConnectorRecord[] = [];
      for (const [position, { url, tools, token, auth, oauthFlowId }] of input.connectors.entries()) {
        const saved = savedByUrl.get(url);
        let oauthState = auth === "oauth" || (auth === undefined && !token) ? saved?.oauth_state ?? null : null;
        let needsReconnect = Boolean(oauthState && saved?.oauth_needs_reconnect);
        if (oauthFlowId) {
          const flow = await this.boundSavedAgentOAuthFlow(transaction, { flowId: oauthFlowId, url, userId, agentId: updateId },
            channelIds).forUpdate().executeTakeFirst();
          if (!flow?.secret) throw new RequestError(422, "Connect this MCP server with OAuth before saving it.");
          oauthState = flow.secret;
          needsReconnect = false;
          await transaction.deleteFrom("built_in_agent_oauth_flows").where("id", "=", flow.id).execute();
        }
        if (auth === "oauth" && !oauthState) throw new RequestError(422, "Connect this MCP server with OAuth before saving it.");
        const bearer = auth === "none" || oauthState ? null : token ?? saved?.token ?? null;
        if (auth === "bearer" && !bearer) throw new RequestError(422, "Enter a bearer token for this MCP server.");
        connectors.push({ agent_id: agentId, url, position, tools, token: bearer,
          oauth_state: oauthState, oauth_needs_reconnect: needsReconnect });
      }
      if (previous?.name === input.name && isDeepStrictEqual(previous.channel_ids, channelIds) && previous.enabled === input.enabled
        && previous.instructions === input.instructions && previous.web === input.web
        && previous.provider_kind === input.provider.kind && previous.provider_model === input.provider.model
        && isDeepStrictEqual(savedConnectors, connectors)) {
        return builtInAgentConfig(previous, savedConnectors);
      }
      if (previous && previous.name !== input.name) {
        await transaction.updateTable("agents").set({ name: input.name }).where("id", "=", agentId).execute();
      }
      const removed = previous?.channel_ids.filter((channelId) => !channelIds.includes(channelId)) ?? [];
      if (removed.length) {
        await transaction.updateTable("agent_channel_grants").set({ revoked_at: new Date() })
          .where("agent_id", "=", agentId).where("channel_id", "in", removed).execute();
      }
      await transaction.insertInto("agent_channel_grants").values(channelIds.map((channel_id) => ({ agent_id: agentId, channel_id })))
        .onConflict((conflict) => conflict.columns(["channel_id", "agent_id"]).doUpdateSet({ revoked_at: null })).execute();
      const settings: BuiltInAgentRecord = {
        workspace_id: workspaceId, agent_id: agentId, channel_id: primary, revision: randomUUID(),
        enabled: input.enabled, instructions: input.instructions, web: input.web,
        provider_kind: input.provider.kind, provider_model: input.provider.model,
      };
      await transaction.insertInto("built_in_agent_settings").values(settings)
        .onConflict((conflict) => conflict.column("agent_id").doUpdateSet(settings)).execute();
      if (!isDeepStrictEqual(savedConnectors, connectors)) {
        await transaction.deleteFrom("built_in_agent_connectors").where("agent_id", "=", agentId).execute();
        if (connectors.length) await transaction.insertInto("built_in_agent_connectors").values(connectors).execute();
      }
      const cancelled = await transaction.updateTable("built_in_agent_runs").set({
        status: "cancelled", error: "The agent settings changed.", claim_id: null, claim_until: null,
      }).where("agent_id", "=", agentId).where("status", "in", ["queued", "running", "waiting_approval"]).returning("id").execute();
      await this.closeBuiltInAgentApprovals(transaction, cancelled.map(({ id }) => id));
      return builtInAgentConfig({ ...settings, channel_ids: channelIds, name: input.name, avatar_id: previous?.avatar_id ?? null }, connectors);
    });
  }

  private activeBuiltInAgentConversation(database: Database, userId: string, channelId: string, threadId: string) {
    return database.selectFrom("built_in_agent_runs as run")
      .innerJoin("messages as trigger", (join) => join.onRef("trigger.channel_id", "=", "run.channel_id")
        .onRef("trigger.id", "=", "run.trigger_message_id"))
      .where("run.channel_id", "=", channelId).where("run.thread_id", "=", threadId).where("run.requester_id", "=", userId)
      .where("run.status", "in", ["queued", "running"]).where("trigger.deleted_at", "is", null)
      .where((eb) => eb.exists(eb.selectFrom("message_references as mention").select("mention.agent_id")
        .whereRef("mention.channel_id", "=", "run.channel_id").whereRef("mention.message_id", "=", "run.trigger_message_id")
        .whereRef("mention.agent_id", "=", "run.agent_id")));
  }

  private async enqueueOrSteerBuiltInAgents(database: Database, userId: string, channelId: string,
    message: { id: string; thread_id: string | null }, agentIds: string[]) {
    const agents = await this.builtInAgentChannel(database, channelId).where("agent.id", "in", agentIds)
      .select(["agent.id", "settings.revision"]).execute();
    if (!agents.length) return false;
    const active = message.thread_id ? await this.activeBuiltInAgentConversation(database, userId, channelId, message.thread_id)
      .where("run.agent_id", "in", agentIds).select(["run.id", "run.agent_id", "run.revision"])
      .orderBy("run.created_at").orderBy("run.id").execute() : [];
    const activeByAgent = new Map(active.map((run) => [run.agent_id, run]));
    const steer: string[] = [];
    const start: typeof agents = [];
    for (const agent of agents) {
      const run = activeByAgent.get(agent.id);
      if (run?.revision === agent.revision) steer.push(run.id);
      else start.push(agent);
    }
    if (steer.length) {
      await database.insertInto("built_in_agent_steering").values(steer.map((runId) => ({
        channel_id: channelId, message_id: message.id, run_id: runId,
      }))).execute();
      await this.updateBuiltInAgentSteering(database, channelId, message.id);
    }
    if (start.length) {
      if (message.thread_id) {
        const superseded = await database.updateTable("built_in_agent_runs").set({ status: "cancelled", error: changedApproval })
          .where("channel_id", "=", channelId).where("thread_id", "=", message.thread_id)
          .where("requester_id", "=", userId).where("agent_id", "in", start.map(({ id }) => id))
          .where("status", "=", "waiting_approval").returning("id").execute();
        await this.closeBuiltInAgentApprovals(database, superseded.map(({ id }) => id));
      }
      await database.insertInto("built_in_agent_runs").values(start.map((agent) => ({
        agent_id: agent.id, channel_id: channelId, thread_id: message.thread_id ?? message.id,
        trigger_message_id: message.id, requester_id: userId, revision: agent.revision,
        error: null, claim_id: null, claim_until: null, reply_message_id: null,
      }))).execute();
    }
    return steer.length > 0;
  }

  private async updateBuiltInAgentSteering(database: Database, channelId: string, messageId: string) {
    const matches = (query: ExpressionBuilder<Tables, "built_in_agent_runs">) => query.or([
      query("trigger_message_id", "=", messageId), query("id", "in", database.selectFrom("built_in_agent_steering")
        .where("channel_id", "=", channelId).where("message_id", "=", messageId).select("run_id")),
    ]);
    await database.updateTable("built_in_agent_runs").set((eb) => ({ steering_version: eb("steering_version", "+", 1) }))
      .where("channel_id", "=", channelId).where("status", "in", ["queued", "running"]).where(matches).execute();
    const cancelled = await database.updateTable("built_in_agent_runs").set({ status: "cancelled", error: changedApproval })
      .where("channel_id", "=", channelId).where("status", "=", "waiting_approval").where(matches).returning("id").execute();
    await this.closeBuiltInAgentApprovals(database, cancelled.map(({ id }) => id));
  }

  private builtInAgentRuns(database: Database) {
    return database.selectFrom("built_in_agent_runs as run").innerJoin("agents as agent", "agent.id", "run.agent_id")
      .selectAll("run").select("agent.name");
  }

  private builtInAgentApprovals(database: Database, runId: string) {
    return database.selectFrom("agent_tool_approvals").selectAll()
      .where("built_in_run_id", "=", runId).orderBy("ordinal", "desc");
  }

  private async closeBuiltInAgentApprovals(database: Database, ids: string[]) {
    if (!ids.length) return;
    await database.updateTable("agent_tool_approvals").set({ decision: "closed", action: null, checkpoint: null, draft_edits: null })
      .where("built_in_run_id", "in", ids).where("decision", "in", ["pending", "approved", "declined"]).execute();
  }

  private async hasStartedBuiltInAgentAction(database: Database, runId: string) {
    return Boolean(await database.selectFrom("agent_tool_approvals").select("id")
      .where("built_in_run_id", "=", runId).where("decision", "=", "started").executeTakeFirst());
  }

  async listBuiltInAgentRuns(userId: string, channelId: string, threadId: string): Promise<BuiltInAgentRun[]> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      await this.memberChannel(transaction, userId, channelId);
      await this.checkThread(transaction, channelId, threadId);
      const runs = await this.builtInAgentRuns(transaction).where("run.channel_id", "=", channelId)
        .where("run.thread_id", "=", threadId).orderBy("run.created_at", "desc").limit(50).execute();
      return await Promise.all(runs.map(async (run) => {
        const action = run.status === "waiting_approval" && run.requester_id === userId
          && await this.authorizedBuiltInAgentRun(transaction, run)
          && await this.builtInAgentApprovals(transaction, run.id).where("decision", "=", "pending")
            .where("expires_at", ">", sql<Date>`clock_timestamp()`).executeTakeFirst();
        return builtInAgentRunOf(run, userId, action ? approvalSummary(action) : undefined);
      }));
    });
  }

  async changeBuiltInAgentRun(userId: string, channelId: string, threadId: string, runId: string, action: "cancel" | "retry") {
    return this.db.transaction().execute(async (transaction) => {
      await this.lockMemberChannel(transaction, userId, channelId, { allowArchived: action === "cancel" });
      const run = await this.builtInAgentRuns(transaction).where("run.id", "=", runId).where("run.channel_id", "=", channelId)
        .where("run.thread_id", "=", threadId).where("run.requester_id", "=", userId).forUpdate("run").executeTakeFirst();
      if (!run) throw unavailable();
      const cancellable = run.status === "queued" || run.status === "running" || run.status === "waiting_approval";
      if (action === "cancel" ? !cancellable : run.status !== "failed" || !run.retryable) {
        throw new RequestError(409, "This agent run has already changed.");
      }
      if (action === "retry") {
        if (await this.hasStartedBuiltInAgentAction(transaction, run.id)) throw new RequestError(409, uncertainAction);
        if (!await this.authorizedBuiltInAgentRun(transaction, run)) {
          throw new RequestError(409, "This agent or its original mention is no longer available.");
        }
        const active = await this.activeBuiltInAgentConversation(transaction, userId, channelId, threadId)
          .where("run.agent_id", "=", run.agent_id).where("run.revision", "=", run.revision).select("run.id").executeTakeFirst();
        if (active) throw new RequestError(409, "This agent already has an active run in this thread. Mention it again to steer it.");
      }
      const updated = await transaction.updateTable("built_in_agent_runs").where("id", "=", run.id).set({
        status: action === "cancel" ? "cancelled" : "queued", error: null, retryable: false, claim_id: null, claim_until: null,
      }).returningAll().executeTakeFirstOrThrow();
      if (action === "cancel") await this.closeBuiltInAgentApprovals(transaction, [run.id]);
      return builtInAgentRunOf({ ...updated, name: run.name }, userId);
    });
  }

  async claimBuiltInAgentRun(): Promise<BuiltInAgentJob | undefined> {
    return this.db.transaction().execute(async (transaction) => {
      const expires = await transaction.updateTable("built_in_agent_runs")
        .set({ status: "failed", error: expiredApproval })
        .where("status", "=", "waiting_approval").where("id", "in", transaction.selectFrom("agent_tool_approvals")
          .select("built_in_run_id").where("decision", "=", "pending").where("expires_at", "<=", sql<Date>`clock_timestamp()`))
        .returning("id").execute();
      await this.closeBuiltInAgentApprovals(transaction, expires.map(({ id }) => id));
      const candidate = await transaction.selectFrom("built_in_agent_runs").select("id")
        .where((eb) => eb.or([eb("status", "=", "queued"),
          eb.and([eb("status", "=", "running"), eb("claim_until", "<", sql<Date>`clock_timestamp()`)])]))
        .orderBy("created_at").orderBy("id").limit(1).forUpdate().skipLocked().executeTakeFirst();
      if (!candidate) return undefined;
      const claim_id = randomUUID();
      const run = await transaction.updateTable("built_in_agent_runs").where("id", "=", candidate.id)
        .set({ status: "running", claim_id, claim_until: sql<Date>`clock_timestamp() + interval '150 seconds'` })
        .returning(["id", "channel_id", "thread_id", "requester_id"]).executeTakeFirstOrThrow();
      return { ...run, claim_id };
    });
  }

  private async authorizedBuiltInAgentRun(database: Database, run: BuiltInAgentRunRecord) {
    return this.builtInAgentChannel(database, run.channel_id)
      .innerJoin("workspace_members as requester", (join) => join
        .onRef("requester.workspace_id", "=", "settings.workspace_id").on("requester.user_id", "=", run.requester_id))
      .innerJoin("channel_members as membership", (join) => join
        .onRef("membership.channel_id", "=", "channel.id").onRef("membership.user_id", "=", "requester.user_id"))
      .innerJoin("messages as trigger", (join) => join.onRef("trigger.channel_id", "=", "channel.id").on("trigger.id", "=", run.trigger_message_id))
      .innerJoin("messages as root", (join) => join.onRef("root.channel_id", "=", "channel.id").on("root.id", "=", run.thread_id))
      .where("agent.id", "=", run.agent_id).where("settings.revision", "=", run.revision)
      .where("trigger.deleted_at", "is", null).where("root.deleted_at", "is", null)
      .where("requester.revoked_at", "is", null)
      .where((eb) => eb.exists(eb.selectFrom("message_references").select("agent_id")
        .where("message_id", "=", run.trigger_message_id).where("agent_id", "=", run.agent_id)))
      .selectAll("settings").select(["agent.name", "trigger.sequence as trigger_sequence", "channel.name as channel_name", "channel.visibility"])
      .executeTakeFirst();
  }

  private async currentBuiltInAgentJob(database: Database, job: BuiltInAgentJob, lock = false) {
    const query = database.selectFrom("built_in_agent_runs").selectAll().where("id", "=", job.id)
      .where("claim_id", "=", job.claim_id).where("status", "=", "running")
      .where("claim_until", ">", sql<Date>`clock_timestamp()`);
    return (lock ? query.forUpdate() : query).executeTakeFirst();
  }

  async pauseBuiltInAgentForApproval(job: BuiltInAgentJob, { action, checkpoint }: ApprovalCheckpoint,
    steeringVersion: number): Promise<boolean> {
    return this.db.transaction().execute(async (transaction) => {
      await this.lockChannel(transaction, job.channel_id);
      const run = await this.currentBuiltInAgentJob(transaction, job, true);
      if (!run || run.steering_version !== steeringVersion || !await this.authorizedBuiltInAgentRun(transaction, run)) return false;
      await this.closeBuiltInAgentApprovals(transaction, [run.id]);
      await transaction.insertInto("agent_tool_approvals").values({
        built_in_run_id: run.id, personal_run_id: null, action, checkpoint,
        steering_version: steeringVersion, connector_revision: null,
      }).execute();
      await transaction.updateTable("built_in_agent_runs").set({
        status: "waiting_approval", claim_id: null, claim_until: null,
      }).where("id", "=", run.id).execute();
      return true;
    });
  }

  async builtInAgentApprovalForJob(job: BuiltInAgentJob) {
    const run = await this.currentBuiltInAgentJob(this.db, job);
    if (!run) throw unavailable();
    const row = await this.builtInAgentApprovals(this.db, job.id).executeTakeFirst();
    if (!row || row.decision === "closed") return;
    if (row.decision === "started") throw new RequestError(409, uncertainAction);
    if (row.steering_version !== run.steering_version) throw new RequestError(409, changedApproval);
    if (row.expires_at.getTime() <= Date.now()) throw new RequestError(409, expiredApproval);
    const checkpoint = decidedCheckpoint(row);
    if (!checkpoint) throw new RequestError(409, changedApproval);
    return checkpoint;
  }

  private async requirePendingBuiltInAgentApproval(database: Database, userId: string, channelId: string,
    threadId: string, runId: string, approvalId: string) {
    await this.lockMemberChannel(database, userId, channelId);
    const run = await this.builtInAgentRuns(database).where("run.id", "=", runId).where("run.channel_id", "=", channelId)
      .where("run.thread_id", "=", threadId).where("run.requester_id", "=", userId).forUpdate("run").executeTakeFirst();
    if (!run) throw unavailable();
    if (run.status !== "waiting_approval") throw new RequestError(409, changedApproval);
    const agent = await this.authorizedBuiltInAgentRun(database, run);
    if (!agent) throw new RequestError(409, changedApproval);
    const latest = await this.builtInAgentApprovals(database, run.id)
      .select(sql<boolean>`expires_at > clock_timestamp()`.as("unexpired")).executeTakeFirst();
    if (latest?.id !== approvalId || !latest.action || latest.decision !== "pending"
      || latest.steering_version !== run.steering_version) throw new RequestError(409, changedApproval);
    if (!latest.unexpired) throw new RequestError(409, expiredApproval);
    return { run, agent, action: latest.action };
  }

  async builtInAgentApprovalDraft(userId: string, channelId: string, threadId: string, runId: string, approvalId: string) {
    return this.db.transaction().execute(async (transaction) => {
      const { action, agent } = await this.requirePendingBuiltInAgentApproval(transaction, userId, channelId, threadId, runId, approvalId);
      if (!action.draft) throw new RequestError(409, missingApprovalDraft);
      return { action, providerKind: agent.provider_kind, providerModel: agent.provider_model };
    });
  }

  async decideBuiltInAgentApproval(userId: string, channelId: string, threadId: string, runId: string,
    approvalId: string, decision: ApprovalDecision, edits?: AgentApprovalDraftEdits) {
    return this.db.transaction().execute(async (transaction) => {
      const { run, action } = await this.requirePendingBuiltInAgentApproval(transaction, userId, channelId, threadId, runId, approvalId);
      if (!approvalDraftEditsAreValid(action, decision, edits)) throw new RequestError(422, invalidApprovalDraft);
      const decided = await transaction.updateTable("agent_tool_approvals")
        .set({ decision: decision === "approve" ? "approved" : "declined", draft_edits: edits ?? null }).where("id", "=", approvalId)
        .where("decision", "=", "pending").where("expires_at", ">", sql<Date>`clock_timestamp()`).returning("id").executeTakeFirst();
      if (!decided) throw new RequestError(409, expiredApproval);
      const updated = await transaction.updateTable("built_in_agent_runs").set({ status: "queued" })
        .where("id", "=", runId).returningAll().executeTakeFirstOrThrow();
      return builtInAgentRunOf({ ...updated, name: run.name }, userId);
    });
  }

  async consumeBuiltInAgentApproval(job: BuiltInAgentJob, approvalId: string, action: McpApprovalAction): Promise<AgentApprovalDraftEdits | null> {
    return this.db.transaction().execute(async (transaction) => {
      await this.lockChannel(transaction, job.channel_id);
      const run = await this.currentBuiltInAgentJob(transaction, job, true);
      if (!run || !await this.authorizedBuiltInAgentRun(transaction, run)) return null;
      const latest = await this.builtInAgentApprovals(transaction, job.id).executeTakeFirst();
      if (latest?.id !== approvalId || latest.steering_version !== run.steering_version
        || !isDeepStrictEqual(latest.action, action)) return null;
      const started = await transaction.updateTable("agent_tool_approvals")
        .set({ decision: "started", checkpoint: null, action: null, draft_edits: null }).where("id", "=", approvalId)
        .where("decision", "=", "approved").where("expires_at", ">", sql<Date>`clock_timestamp()`).returning("id").executeTakeFirst();
      return started ? latest.draft_edits ?? {} : null;
    });
  }

  async mayRunBuiltInAgent(job: BuiltInAgentJob): Promise<boolean> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const run = await this.currentBuiltInAgentJob(transaction, job);
      return Boolean(run && await this.authorizedBuiltInAgentRun(transaction, run));
    });
  }

  async readBuiltInAgentJob(job: BuiltInAgentJob) {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const run = await this.currentBuiltInAgentJob(transaction, job);
      const agent = run && await this.authorizedBuiltInAgentRun(transaction, run);
      if (!run || !agent) return undefined;
      const recentReplies = transaction.selectFrom("messages").select("id").where("channel_id", "=", run.channel_id)
        .where("thread_id", "=", run.thread_id).where("sequence", "<", agent.trigger_sequence)
        .where("deleted_at", "is", null).orderBy("sequence", "desc").limit(channelAgentHistoryLimit);
      const messages = await selectMessages(transaction, false).where("messages.channel_id", "=", run.channel_id)
        .where((eb) => eb.or([
          eb("messages.id", "in", [run.thread_id, run.trigger_message_id]), eb("messages.id", "in", recentReplies),
        ])).orderBy("messages.sequence").execute();
      const trigger = messages.find(({ id }) => id === run.trigger_message_id);
      const root = messages.find(({ id }) => id === run.thread_id);
      if (!trigger || !root) return undefined;
      const thread = root.id === trigger.id ? undefined : builtInAgentMessageOf(root, 4_000);
      const precedingReplies = recentAgentMessages(messages.filter(({ id }) => id !== root.id && id !== trigger.id)
        .map((reply) => builtInAgentMessageOf(reply)), channelAgentHistoryLimit);
      const request = builtInAgentMessageOf(trigger, 8_000);
      const connectors = await this.builtInAgentConnectors(transaction).where("agent_id", "=", run.agent_id).execute();
      return { agent, thread, precedingReplies, request, connectors, steeringVersion: run.steering_version };
    });
  }

  async readBuiltInAgentSteering(job: BuiltInAgentJob) {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const run = await this.currentBuiltInAgentJob(transaction, job);
      if (!run) throw unavailable();
      const requests = run.steering_version === 0 ? [] : await selectMessages(transaction, false)
        .innerJoin("built_in_agent_steering as steering", (join) => join.onRef("messages.channel_id", "=", "steering.channel_id")
          .onRef("messages.id", "=", "steering.message_id"))
        .where("steering.run_id", "=", run.id).where("steering.channel_id", "=", run.channel_id)
        .where("messages.thread_id", "=", run.thread_id).where("messages.author_id", "=", run.requester_id)
        .where("messages.deleted_at", "is", null)
        .where((eb) => eb.exists(eb.selectFrom("message_references as mention").select("mention.agent_id")
          .whereRef("mention.channel_id", "=", "messages.channel_id").whereRef("mention.message_id", "=", "messages.id")
          .where("mention.agent_id", "=", run.agent_id)))
        .orderBy("messages.sequence", "desc").limit(20).execute();
      const input: BuiltInAgentMessage[] = [];
      let remaining = 40_000;
      for (const request of requests) {
        if (request.body.length > remaining) break;
        input.push(builtInAgentMessageOf(request, remaining));
        remaining -= request.body.length;
      }
      return { version: run.steering_version, requests: input.reverse() };
    });
  }

  async finishBuiltInAgentRun(job: BuiltInAgentJob, output: { body: string } | { error: string; retryable: boolean } | "requeue",
    steeringVersion?: number) {
    await this.db.transaction().execute(async (transaction) => {
      // Use the same channel lock as posts and channel access changes. The claim is
      // checked again under a row lock immediately before the reply is written.
      const channel = await transaction.selectFrom("channels").select("id").where("id", "=", job.channel_id).forUpdate().executeTakeFirst();
      if (!channel) return;
      const candidate = await this.currentBuiltInAgentJob(transaction, job);
      if (!candidate) return;
      if (output !== "requeue" && "body" in output) {
        const settings = await transaction.selectFrom("built_in_agent_settings").select("agent_id")
          .where("agent_id", "=", candidate.agent_id).forShare().executeTakeFirst();
        if (settings) {
          await transaction.selectFrom("workspace_members").select("user_id")
            .where("user_id", "=", job.requester_id).forShare().execute();
        }
      }
      const run = await transaction.selectFrom("built_in_agent_runs").selectAll().where("id", "=", job.id)
        .where("claim_id", "=", job.claim_id).where("claim_until", ">", sql<Date>`clock_timestamp()`).forUpdate().executeTakeFirst();
      if (!run) return;
      const agent = await this.authorizedBuiltInAgentRun(transaction, run);
      const result = transaction.updateTable("built_in_agent_runs").where("id", "=", run.id);
      const release = { claim_id: null, claim_until: null } as const;
      // A follow-up can commit during the final model call. Keep the same run queued with that input.
      const steeringChanged = steeringVersion !== undefined && steeringVersion !== run.steering_version;
      const requeue = output === "requeue" || steeringChanged;
      if (!agent || requeue || "error" in output) {
        const started = await this.hasStartedBuiltInAgentAction(transaction, run.id);
        const update = !agent ? { status: "cancelled", error: "The agent or conversation is no longer available." } as const
          : started ? { status: "failed", error: uncertainAction, retryable: false } as const
          : !requeue && "error" in output ? { status: "failed", ...output } as const
          : { status: "queued", error: null } as const;
        await result.set({ ...release, ...update }).execute();
        if (update.status !== "queued" || steeringChanged) await this.closeBuiltInAgentApprovals(transaction, [run.id]);
        return;
      }
      const sequence = await this.nextSequence(transaction, run.channel_id);
      const message = await transaction.insertInto("messages").values({
        channel_id: run.channel_id, agent_id: run.agent_id, thread_id: run.thread_id,
        idempotency_key: run.id, body: output.body, sequence,
      }).returning("id").executeTakeFirstOrThrow();
      await this.recordPost(transaction, run.channel_id, sequence, message.id);
      await result.set({ ...release, status: "succeeded", reply_message_id: message.id }).execute();
      await this.closeBuiltInAgentApprovals(transaction, [run.id]);
    });
  }

  async listAgentConnections(ownerId: string, channelId: string): Promise<AgentConnection[]> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      await this.requireChannelMember(transaction, ownerId, channelId);
      const agents = await transaction.selectFrom("agents")
        .innerJoin("agent_channel_grants as grant", "grant.agent_id", "agents.id")
        .select(["agents.id", "agents.name", "agents.created_at", "agents.revoked_at"])
        .where("agents.built_in", "=", false)
        .where("grant.channel_id", "=", channelId).where("grant.revoked_at", "is", null).where("agents.owner_id", "=", ownerId)
        .orderBy("agents.created_at").orderBy("agents.id").execute();
      return agents.map((agent) => ({ ...agentDetails(agent), channelId }));
    });
  }

  private managedAgents(database: Database, ownerId: string) {
    return database.selectFrom("agents").select(["id", "name", "created_at", "revoked_at"])
      .select(sql<string[]>`array(select g.channel_id from agent_channel_grants as g
        where g.agent_id = agents.id and g.revoked_at is null order by g.channel_id)`.as("channel_ids"))
      .where("owner_id", "=", ownerId).where("built_in", "=", false);
  }

  async listManagedAgents(ownerId: string): Promise<ManagedAgentConnection[]> {
    const rows = await this.managedAgents(this.db, ownerId).orderBy("created_at").orderBy("id").execute();
    return rows.map(managedAgentOf);
  }

  // All grant mutations acquire locks in channel, workspace membership, agent order.
  // After channel locks are acquired, recheck visibility against a fresh snapshot.
  private async lockAgentChannels(database: Database, ownerId: string, channelIds: string[]) {
    if (channelIds.length) {
      await database.selectFrom("channels").select("id").where("id", "in", channelIds).orderBy("id").forUpdate().execute();
    }
    const workspaces = await database.selectFrom("workspace_members").select("workspace_id")
      .where("user_id", "=", ownerId).where("revoked_at", "is", null).orderBy("workspace_id").forShare().execute();
    if (!workspaces.length) throw unavailable();
    if (!channelIds.length) return [];
    const channels = await database.selectFrom("channels as channel")
      .innerJoin("channel_members as member", "member.channel_id", "channel.id")
      .select(["channel.id", "channel.archived_at"]).where("member.user_id", "=", ownerId)
      .where("channel.workspace_id", "in", workspaces.map(({ workspace_id }) => workspace_id))
      .where("channel.id", "in", channelIds).where(isRoomChannel).execute();
    if (channels.length !== channelIds.length) throw unavailable();
    return channels;
  }

  async createManagedAgent(ownerId: string, name: string, channelIds: string[]): Promise<IssuedAgent> {
    return this.db.transaction().execute(async (transaction) => {
      const channels = await this.lockAgentChannels(transaction, ownerId, channelIds);
      for (const channel of channels) requireWritableChannel(channel);
      const token = newAgentToken();
      const row = await transaction.insertInto("agents").values({ owner_id: ownerId, name, secret_digest: digestSecret(token) })
        .returning(["id", "name", "created_at", "revoked_at"]).executeTakeFirstOrThrow();
      await transaction.insertInto("agent_channel_grants").values(channelIds.map((channel_id) => ({ channel_id, agent_id: row.id }))).execute();
      return { agent: { ...agentDetails(row), channelIds }, token };
    });
  }

  private async lockOwnedAgent(database: Database, ownerId: string, agentId: string) {
    const agent = await database.selectFrom("agents").select("id").where("id", "=", agentId)
      .where("owner_id", "=", ownerId).where("built_in", "=", false).forUpdate().executeTakeFirst();
    if (!agent) throw unavailable();
    // Read the grants after locking; a concurrent edit may just have committed.
    return this.managedAgents(database, ownerId).where("id", "=", agentId).executeTakeFirstOrThrow();
  }

  async setAgentChannels(ownerId: string, agentId: string, channelIds: string[]): Promise<ManagedAgentConnection> {
    return this.db.transaction().execute(async (transaction) => {
      const channels = await this.lockAgentChannels(transaction, ownerId, channelIds);
      const agent = await this.lockOwnedAgent(transaction, ownerId, agentId);
      const added = channels.filter(({ id }) => !agent.channel_ids.includes(id));
      for (const channel of added) requireWritableChannel(channel);
      const removed = agent.channel_ids.filter((id) => !channelIds.includes(id));
      if (removed.length) {
        await transaction.updateTable("agent_channel_grants").set({ revoked_at: sql<Date>`clock_timestamp()` })
          .where("agent_id", "=", agentId).where("channel_id", "in", removed).execute();
      }
      if (added.length) {
        await transaction.insertInto("agent_channel_grants").values(added.map(({ id }) => ({ channel_id: id, agent_id: agentId })))
          .onConflict((conflict) => conflict.columns(["channel_id", "agent_id"]).doUpdateSet({ revoked_at: null })).execute();
      }
      return { ...agentDetails(agent), channelIds };
    });
  }

  private async lockAgentCredential(database: Database, ownerId: string, agentId: string, channelId?: string) {
    const channels = await this.lockAgentChannels(database, ownerId, channelId ? [channelId] : []);
    const agent = await this.lockOwnedAgent(database, ownerId, agentId);
    if (channelId) {
      if (!agent.channel_ids.includes(channelId)) throw unavailable();
      requireWritableChannel(channels[0]!);
      if (agent.channel_ids.length > 1) throw new RequestError(409, "Manage this multi-channel agent in Preferences.");
    }
    return agent;
  }

  async rotateManagedAgent(ownerId: string, agentId: string, channelId?: string): Promise<IssuedAgent> {
    return this.db.transaction().execute(async (transaction) => {
      const agent = await this.lockAgentCredential(transaction, ownerId, agentId, channelId);
      const token = newAgentToken();
      await transaction.updateTable("agents").set({ secret_digest: digestSecret(token), revoked_at: null })
        .where("id", "=", agentId).execute();
      return { agent: managedAgentOf({ ...agent, revoked_at: null }), token };
    });
  }

  async revokeManagedAgent(ownerId: string, agentId: string, channelId?: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      await this.lockAgentCredential(transaction, ownerId, agentId, channelId);
      await transaction.updateTable("agents").set({ secret_digest: null, revoked_at: sql<Date>`coalesce(revoked_at, now())` })
        .where("id", "=", agentId).execute();
    });
  }

  async authenticateAgent(token: string): Promise<AgentPrincipal> {
    if (!agentTokenPattern.test(token)) throw new RequestError(401, "Invalid agent credential.");
    const credentialDigest = digestSecret(token);
    const agent = await this.db.selectFrom("agents").select(["id", "owner_id", "scopes"])
      .where("secret_digest", "=", credentialDigest).where("revoked_at", "is", null).executeTakeFirst();
    if (!agent) throw new RequestError(401, "Invalid agent credential.");
    return { id: agent.id, ownerId: agent.owner_id, scopes: agent.scopes, credentialDigest };
  }

  private async authorizeAgent(
    database: Database, agent: AgentPrincipal, channelId: string, scope: AgentScope, writing = false,
  ): Promise<ChatAuthor> {
    const query = database.selectFrom("agents")
      .innerJoin("agent_channel_grants as grant", "grant.agent_id", "agents.id")
      .innerJoin("channel_members as membership", (join) => join
        .onRef("membership.channel_id", "=", "grant.channel_id").onRef("membership.user_id", "=", "agents.owner_id"))
      .innerJoin("channels as channel", "channel.id", "grant.channel_id")
      .innerJoin("user as owner", "owner.id", "agents.owner_id")
      .select(["agents.id", "agents.name", "agents.scopes", "owner.id as owner_id", "owner.name as owner_name"])
      .where("agents.id", "=", agent.id).where("agents.owner_id", "=", agent.ownerId)
      .where("agents.secret_digest", "=", agent.credentialDigest).where("agents.revoked_at", "is", null)
      .where("grant.channel_id", "=", channelId).where("grant.revoked_at", "is", null).where(isRoomChannel);
    const locked = writing ? await this.lockChannel(database, channelId) : undefined;
    // Serialize writes by this agent across channels for its per-agent idempotency keys.
    if (writing) {
      await database.selectFrom("agents").select("id").where("id", "=", agent.id).forUpdate().executeTakeFirst();
    }
    // A grant may have been removed while waiting for the agent lock.
    const access = await query.executeTakeFirst();
    if (!access) throw unavailable();
    requireAgentScope(access, scope);
    if (locked) requireWritableChannel(locked);
    return agentAuthor(access.id, access.name, access.owner_id, access.owner_name);
  }

  private async agentThread(
    database: Database, agent: AgentPrincipal, threadId: string, scope: AgentScope, writing = false,
  ): Promise<{ channelId: string; author: ChatAuthor }> {
    requireAgentScope(agent, scope);
    const root = await database.selectFrom("messages")
      .innerJoin("agent_channel_grants as grant", "grant.channel_id", "messages.channel_id")
      .select("messages.channel_id").where("messages.id", "=", threadId)
      .where("messages.thread_id", "is", null).where("grant.agent_id", "=", agent.id).where("grant.revoked_at", "is", null)
      .where(visibleMessage("messages")).executeTakeFirst();
    if (!root) throw unavailable();
    const author = await this.authorizeAgent(database, agent, root.channel_id, scope, writing);
    if (writing) await this.checkThread(database, root.channel_id, threadId);
    return { channelId: root.channel_id, author };
  }

  async readAgentThread(agent: AgentPrincipal, threadId: string, after = 0): Promise<AgentThread> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const { channelId } = await this.agentThread(transaction, agent, threadId, "threads:read");
      const root = await selectMessages(transaction, false).where("messages.id", "=", threadId).executeTakeFirstOrThrow();
      const rows = await selectMessages(transaction, false).where("messages.channel_id", "=", channelId)
        .where("messages.thread_id", "=", threadId).where("messages.sequence", ">", String(after))
        .where("messages.deleted_at", "is", null)
        .orderBy("messages.sequence").limit(AGENT_PAGE_SIZE + 1).execute();
      const replies = await projectMessages(transaction, channelId, rows.slice(0, AGENT_PAGE_SIZE));
      return { root: messageOf(root, savedAuthor(root)), replies, nextCursor: rows.length > AGENT_PAGE_SIZE ? replies.at(-1)!.sequence : null };
    });
  }

  async listAgentThreadParticipants(agent: AgentPrincipal, threadId: string, after?: string): Promise<ThreadParticipants> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const { channelId } = await this.agentThread(transaction, agent, threadId, "threads:read");
      let query = transaction.selectFrom("channel_members as membership").innerJoin("user", "user.id", "membership.user_id")
        .select(["user.id", "user.name"]).where("membership.channel_id", "=", channelId);
      if (after !== undefined) query = query.where("user.id", ">", after);
      const rows = await query.orderBy("user.id").limit(AGENT_PAGE_SIZE + 1).execute();
      const participants = rows.slice(0, AGENT_PAGE_SIZE);
      return { participants, nextCursor: rows.length > AGENT_PAGE_SIZE ? participants.at(-1)!.id : null };
    });
  }

  async createAgentHandoff(agent: AgentPrincipal, input: HandoffInput): Promise<ChatHandoff> {
    return this.db.transaction().execute(async (transaction) => {
      const { channelId } = await this.agentThread(transaction, agent, input.threadId, "handoffs:send", true);
      const previous = await selectHandoffs(transaction).where("handoff.source_agent_id", "=", agent.id)
        .where("handoff.idempotency_key", "=", input.idempotencyKey).executeTakeFirst();
      if (previous) {
        if (previous.thread_id !== input.threadId || previous.recipient_id !== input.recipientId
            || previous.summary !== input.summary || previous.request !== input.request
            || !isDeepStrictEqual(previous.refs, input.references)) {
          throw new RequestError(409, "This send ID is already associated with another handoff.");
        }
        return pendingHandoff(previous);
      }

      await this.requireChannelMember(transaction, input.recipientId, channelId, true);
      const sequence = await this.nextSequence(transaction, channelId);
      const message = await transaction.insertInto("messages").values({
        channel_id: channelId, agent_id: agent.id, body: input.request, thread_id: input.threadId,
        idempotency_key: randomUUID(), is_handoff: true, sequence,
      }).returning("id").executeTakeFirstOrThrow();
      const handoff = await transaction.insertInto("agent_handoffs").values({
        channel_id: channelId, message_id: message.id, thread_id: input.threadId, source_agent_id: agent.id,
        recipient_id: input.recipientId, summary: input.summary, request: input.request, refs: input.references,
        idempotency_key: input.idempotencyKey,
      }).returning("id").executeTakeFirstOrThrow();
      await this.recordPost(transaction, channelId, sequence, message.id);
      return pendingHandoff(await selectHandoffs(transaction).where("handoff.id", "=", handoff.id).executeTakeFirstOrThrow());
    });
  }

  async pickUpAgentHandoff(agent: AgentPrincipal, handoffId: string): Promise<ChatHandoff> {
    requireAgentScope(agent, "handoffs:pick_up");
    return this.db.transaction().execute(async (transaction) => {
      const candidate = await transaction.selectFrom("agent_handoffs")
        .innerJoin("agent_channel_grants as grant", "grant.channel_id", "agent_handoffs.channel_id")
        .select("agent_handoffs.channel_id").where("agent_handoffs.id", "=", handoffId)
        .where("agent_handoffs.recipient_id", "=", agent.ownerId).where("grant.agent_id", "=", agent.id).where("grant.revoked_at", "is", null).executeTakeFirst();
      if (!candidate) throw unavailable();
      await this.authorizeAgent(transaction, agent, candidate.channel_id, "handoffs:pick_up", true);
      const handoff = await selectHandoffs(transaction).where("handoff.id", "=", handoffId)
        .where("handoff.channel_id", "=", candidate.channel_id).where("handoff.recipient_id", "=", agent.ownerId).executeTakeFirst();
      if (!handoff) throw unavailable();
      if (handoff.picked_up_agent_id === agent.id) return handoffOf(handoff);
      if (handoff.picked_up_agent_id) throw new RequestError(409, "Another agent has picked up this handoff.");

      await transaction.updateTable("agent_handoffs").set({ picked_up_agent_id: agent.id, picked_up_at: new Date() })
        .where("id", "=", handoffId).executeTakeFirst();
      await this.recordHandoffUpdate(transaction, candidate.channel_id, handoffId);
      return handoffOf(await selectHandoffs(transaction).where("handoff.id", "=", handoffId).executeTakeFirstOrThrow());
    });
  }

  async replyAsAgent(agent: AgentPrincipal, input: AgentReplyInput): Promise<ChatMessage> {
    return this.db.transaction().execute(async (transaction) => {
      const { channelId, author } = await this.agentThread(transaction, agent, input.threadId, "threads:reply", true);
      const linkedHandoff = input.handoffId ?? null;
      const previous = await transaction.selectFrom("messages")
        .leftJoin("agent_handoffs as completion", "completion.reply_message_id", "messages.id")
        .selectAll("messages").select("completion.id as completed_handoff")
        .where("messages.agent_id", "=", agent.id).where("messages.is_handoff", "=", false)
        .where("messages.idempotency_key", "=", input.idempotencyKey).executeTakeFirst();
      if (previous) {
        if (previous.thread_id !== input.threadId || previous.body !== input.body || previous.completed_handoff !== linkedHandoff) {
          throw new RequestError(409, "This send ID is already associated with another reply.");
        }
        return messageOf(previous, author);
      }

      if (linkedHandoff) {
        const handoff = await transaction.selectFrom("agent_handoffs").select("reply_message_id")
          .where("id", "=", linkedHandoff).where("channel_id", "=", channelId).where("thread_id", "=", input.threadId)
          .where("picked_up_agent_id", "=", agent.id).executeTakeFirst();
        if (!handoff) throw unavailable();
        if (handoff.reply_message_id) throw new RequestError(409, "This handoff already has a reply.");
      }

      const sequence = await this.nextSequence(transaction, channelId);
      const message = await transaction.insertInto("messages").values({
        channel_id: channelId, agent_id: agent.id, body: input.body, thread_id: input.threadId,
        idempotency_key: input.idempotencyKey, sequence,
      }).returningAll().executeTakeFirstOrThrow();
      await this.recordPost(transaction, channelId, sequence, message.id);
      if (linkedHandoff) {
        await transaction.updateTable("agent_handoffs").set({ reply_message_id: message.id })
          .where("id", "=", linkedHandoff).executeTakeFirst();
        await this.recordHandoffUpdate(transaction, channelId, linkedHandoff);
      }
      return messageOf(message, author);
    });
  }

  private async recordHandoffUpdate(database: Database, channelId: string, handoffId: string): Promise<void> {
    const sequence = await this.nextSequence(database, channelId);
    await database.insertInto("channel_events").values({
      channel_id: channelId, sequence, kind: "handoff.updated", subject_id: handoffId, viewer_id: null,
    }).execute();
  }

  async listWebhooks(userId: string, channelId?: string): Promise<ChannelWebhook[]> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, userId, channelId);
      this.requireOwner(channel.is_direct ? "member" : channel.role);
      const rows = await transaction.selectFrom("channel_webhooks")
        .select(["id", "name", "created_at", "rotated_at"]).where("channel_id", "=", channel.id)
        .where("deleted_at", "is", null)
        .orderBy("created_at").orderBy("id").execute();
      return rows.map(webhookOf);
    });
  }

  async createWebhook(userId: string, name: string, channelId?: string): Promise<{ webhook: ChannelWebhook; secret: string }> {
    return this.db.transaction().execute(async (transaction) => {
      const membership = await this.lockMemberChannel(transaction, userId, channelId);
      this.requireOwner(membership.role);
      const secret = randomBytes(32).toString("base64url");
      const row = await transaction.insertInto("channel_webhooks")
        .values({ channel_id: membership.channel_id, name, secret_digest: digestSecret(secret) })
        .returning(["id", "name", "created_at", "rotated_at"]).executeTakeFirstOrThrow();
      return { webhook: webhookOf(row), secret };
    });
  }

  async rotateWebhook(userId: string, webhookId: string, channelId?: string): Promise<{ webhook: ChannelWebhook; secret: string }> {
    return this.db.transaction().execute(async (transaction) => {
      const membership = await this.lockMemberChannel(transaction, userId, channelId);
      this.requireOwner(membership.role);
      const secret = randomBytes(32).toString("base64url");
      const row = await transaction.updateTable("channel_webhooks")
        .set({ secret_digest: digestSecret(secret), rotated_at: new Date() })
        .where("id", "=", webhookId).where("channel_id", "=", membership.channel_id)
        .where("deleted_at", "is", null)
        .returning(["id", "name", "created_at", "rotated_at"]).executeTakeFirst();
      if (!row) throw new RequestError(404, "Webhook not found.");
      return { webhook: webhookOf(row), secret };
    });
  }

  async deleteWebhook(userId: string, webhookId: string, channelId?: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const membership = await this.lockMemberChannel(transaction, userId, channelId);
      this.requireOwner(membership.role);
      // Existing posts still reference this sender. Remove the credential and retain its attribution.
      const row = await transaction.updateTable("channel_webhooks")
        .set({ secret_digest: null, deleted_at: sql<Date>`coalesce(deleted_at, now())` })
        .where("id", "=", webhookId).where("channel_id", "=", membership.channel_id)
        .returning("id").executeTakeFirst();
      if (!row) throw new RequestError(404, "Webhook not found.");
    });
  }

  async postWebhook(webhookId: string, secret: string, input: WebhookPost): Promise<string> {
    const digest = digestSecret(secret);
    return this.db.transaction().execute(async (transaction) => {
      const webhook = await transaction.selectFrom("channel_webhooks").select(["channel_id", "secret_digest"])
        .where("id", "=", webhookId).where("deleted_at", "is", null).executeTakeFirst();
      if (!webhook?.secret_digest || !timingSafeEqual(Buffer.from(webhook.secret_digest, "hex"), Buffer.from(digest, "hex"))) {
        throw new RequestError(403, "invalid_token");
      }

      // Credential changes and delivery share the channel lock. Recheck authorization after acquiring it.
      const channel = await this.lockChannel(transaction, webhook.channel_id).catch((error: unknown) => {
        if (error instanceof RequestError && error.statusCode === 404) throw new RequestError(403, "invalid_token");
        throw error;
      });
      const current = await transaction.selectFrom("channel_webhooks").select("id")
        .where("id", "=", webhookId).where("secret_digest", "=", digest).where("deleted_at", "is", null).executeTakeFirst();
      if (!current) throw new RequestError(403, "invalid_token");
      if (channel.archived_at) throw new RequestError(409, "channel_archived");

      if (input.deliveryKey !== null) {
        const previous = await transaction.selectFrom("messages").select(["id", "body", "slack_content"])
          .where("webhook_id", "=", webhookId).where("webhook_delivery_key", "=", input.deliveryKey).executeTakeFirst();
        if (previous) {
          if (previous.body !== input.body || !isDeepStrictEqual(previous.slack_content, input.content)) {
            throw new RequestError(409, "idempotency_conflict");
          }
          return previous.id;
        }
      }

      const sequence = await this.nextSequence(transaction, webhook.channel_id);
      const message = await transaction.insertInto("messages").values({
        channel_id: webhook.channel_id, webhook_id: webhookId, author_id: null, body: input.body,
        slack_content: input.content, webhook_delivery_key: input.deliveryKey, idempotency_key: randomUUID(), thread_id: null, sequence,
      }).returning("id").executeTakeFirstOrThrow();
      await this.recordPost(transaction, webhook.channel_id, sequence, message.id);
      return message.id;
    });
  }

  async listReactionPeople(userId: string, channelId: string, messageId: string): Promise<MessageReactionPeople[]> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, userId, channelId);
      const message = await transaction.selectFrom("messages").select("id")
        .where("channel_id", "=", channelId).where("id", "=", messageId).where("deleted_at", "is", null).executeTakeFirst();
      if (!message) throw unavailable();

      const rows = await transaction.selectFrom("message_reactions as reaction")
        .innerJoin("user as person", "person.id", "reaction.user_id")
        .leftJoin("workspace_members as membership", (join) => join.onRef("membership.user_id", "=", "person.id")
          .on("membership.workspace_id", "=", channel.workspace_id).on("membership.revoked_at", "is", null))
        .leftJoin("user_avatars as avatar", "avatar.user_id", "membership.user_id")
        .where("reaction.channel_id", "=", channelId).where("reaction.message_id", "=", messageId)
        .select(["reaction.emoji", "person.id", "person.name", "avatar.id as avatar_id"])
        .orderBy("reaction.emoji").orderBy("person.name").orderBy("person.id").execute();

      const groups = new Map<MessageReactionEmoji, MessageReactionPeople>();
      for (const { emoji, id, name, avatar_id } of rows) {
        const person = chatPerson(id, name, avatar_id);
        const group = groups.get(emoji);
        if (group) group.people.push(person);
        else groups.set(emoji, { emoji, people: [person] });
      }
      return [...groups.values()];
    });
  }

  async setReaction(userId: string, selectedChannelId: string, messageId: string, input: SetReactionInput): Promise<MessageReaction[]> {
    return this.db.transaction().execute(async (transaction) => {
      const { channel_id: channelId } = await this.lockMemberChannel(transaction, userId, selectedChannelId);
      const message = await transaction.selectFrom("messages").select("id")
        .where("channel_id", "=", channelId).where("id", "=", messageId).where("deleted_at", "is", null).executeTakeFirst();
      if (!message) throw unavailable();

      const changed = input.reacted
        ? await transaction.insertInto("message_reactions")
          .values({ channel_id: channelId, message_id: messageId, user_id: userId, emoji: input.emoji })
          .onConflict((conflict) => conflict.columns(["channel_id", "message_id", "emoji", "user_id"]).doNothing())
          .returning("message_id").executeTakeFirst()
        : await transaction.deleteFrom("message_reactions").where("channel_id", "=", channelId)
          .where("message_id", "=", messageId).where("user_id", "=", userId).where("emoji", "=", input.emoji)
          .returning("message_id").executeTakeFirst();
      if (changed) {
        const sequence = await this.nextSequence(transaction, channelId);
        await transaction.insertInto("channel_events").values({
          channel_id: channelId, sequence, kind: "reaction.updated", subject_id: messageId, viewer_id: null,
        }).execute();
      }

      const reactions = await selectReactions(transaction, channelId, userId).where("message_id", "=", messageId).execute();
      return reactions.map(({ emoji, count, reacted }) => ({ emoji, count, reacted }));
    });
  }

  async setMessagePin(userId: string, selectedChannelId: string, messageId: string, pinned: boolean): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const { channel_id: channelId } = await this.lockMemberChannel(transaction, userId, selectedChannelId, { roomOnly: true });
      const shared = await transaction.selectFrom("channel_shares").select("id")
        .where("channel_id", "=", channelId).where("revoked_at", "is", null).where("peer_id", "is not", null).executeTakeFirst();
      if (shared) throw new RequestError(409, "Pins are unavailable while this channel is shared.");
      const message = await transaction.selectFrom("messages").select("pinned_at")
        .where("channel_id", "=", channelId).where("id", "=", messageId).where("deleted_at", "is", null).executeTakeFirst();
      if (!message) throw unavailable();
      if (Boolean(message.pinned_at) === pinned) return;

      await transaction.updateTable("messages").set({ pinned_at: pinned ? sql<Date>`clock_timestamp()` : null })
        .where("channel_id", "=", channelId).where("id", "=", messageId).execute();
      const sequence = await this.nextSequence(transaction, channelId);
      await transaction.insertInto("channel_events").values({
        channel_id: channelId, sequence, kind: "message.updated", subject_id: messageId, viewer_id: null,
      }).execute();
    });
  }

  private selectSavedMessages(database: Database, userId: string) {
    const visible = this.visibleChannelLabels(database, userId);
    return selectMessages(database)
      .innerJoin("saved_messages as saved", (join) => join.onRef("saved.channel_id", "=", "messages.channel_id")
        .onRef("saved.message_id", "=", "messages.id").on("saved.user_id", "=", userId))
      .innerJoin(visible.as("saved_channel"), "saved_channel.id", "messages.channel_id")
      .select(["saved.saved_at", "saved_channel.name as channel_name", "saved_channel.is_direct"])
      .where("messages.deleted_at", "is", null);
  }

  async listSavedMessages(userId: string): Promise<SavedMessage[]> {
    const rows = await this.selectSavedMessages(this.db, userId)
      .orderBy("saved.saved_at", "desc").orderBy("messages.id", "desc").execute();
    return rows.map(savedMessageOf);
  }

  async setMessageSaved(userId: string, channelId: string, messageId: string, saved: boolean): Promise<SavedMessage | null> {
    if (!saved) {
      await this.db.deleteFrom("saved_messages").where("user_id", "=", userId)
        .where("channel_id", "=", channelId).where("message_id", "=", messageId).execute();
      return null;
    }
    return this.db.transaction().execute(async (transaction) => {
      await this.lockMemberChannel(transaction, userId, channelId, { allowArchived: true });
      const message = await transaction.selectFrom("messages").select("id")
        .where("channel_id", "=", channelId).where("id", "=", messageId).where("deleted_at", "is", null).executeTakeFirst();
      if (!message) throw unavailable();

      // Preserve the original save time and hold the row until its preview has been read.
      await transaction.insertInto("saved_messages").values({ user_id: userId, channel_id: channelId, message_id: messageId })
        .onConflict((conflict) => conflict.columns(["user_id", "channel_id", "message_id"])
          .doUpdateSet((update) => ({ saved_at: update.ref("saved_messages.saved_at") }))).execute();
      const row = await this.selectSavedMessages(transaction, userId)
        .where("messages.channel_id", "=", channelId).where("messages.id", "=", messageId).executeTakeFirst();
      if (!row) throw unavailable();
      return savedMessageOf(row);
    });
  }

  private async readPosition(database: Database, channelId: string, userId: string, topicId: string): Promise<number> {
    const position = await database.selectFrom("read_positions").select("through_sequence")
      .where("channel_id", "=", channelId).where("user_id", "=", userId).where("topic_id", "=", topicId).executeTakeFirst();
    return position ? cursorOf(position.through_sequence) : 0;
  }

  private async writeReadPosition(database: Database, channelId: string, userId: string, topicId: string, through: number): Promise<void> {
    if (through === 0) {
      await database.deleteFrom("read_positions")
        .where("channel_id", "=", channelId).where("user_id", "=", userId).where("topic_id", "=", topicId).execute();
    } else {
      await database.insertInto("read_positions").values({
        channel_id: channelId, user_id: userId, topic_id: topicId, through_sequence: through,
      }).onConflict((conflict) => conflict.columns(["channel_id", "user_id", "topic_id"])
        .doUpdateSet({ through_sequence: through })).execute();
    }
    const sequence = await this.nextSequence(database, channelId);
    await database.insertInto("channel_events").values({
      channel_id: channelId, sequence, kind: "read.updated", subject_id: topicId, viewer_id: userId,
    }).execute();
  }

  async markUnread(userId: string, selectedChannelId: string, messageId: string): Promise<{ scopeId: string; through: number }> {
    return this.db.transaction().execute(async (transaction) => {
      const { channel_id: channelId } = await this.lockMemberChannel(transaction, userId, selectedChannelId, { allowArchived: true });
      const message = await transaction.selectFrom("messages").select(["thread_id", "sequence"])
        .where("channel_id", "=", channelId).where("id", "=", messageId).where("deleted_at", "is", null).executeTakeFirst();
      if (!message) throw unavailable();
      const scopeId = message.thread_id ?? channelId;
      const targets = transaction.selectFrom("messages").select("id")
        .where("channel_id", "=", channelId).where("sequence", ">=", message.sequence).where("deleted_at", "is", null)
        .where("thread_id", message.thread_id === null ? "is" : "=", message.thread_id);
      await transaction.updateTable("message_mention_recipients").set({ activity_read: false })
        .where("channel_id", "=", channelId).where("user_id", "=", userId).where("activity_read", "=", true)
        .where("message_id", "in", targets).execute();
      if (message.thread_id) {
        await transaction.updateTable("agent_handoffs").set({ activity_read: false })
          .where("channel_id", "=", channelId).where("recipient_id", "=", userId).where("activity_read", "=", true)
          .where("message_id", "in", targets).execute();
      }
      const current = await this.readPosition(transaction, channelId, userId, scopeId);
      if (cursorOf(message.sequence) > current) return { scopeId, through: current };

      const previous = await transaction.selectFrom("messages").select("sequence")
        .where("channel_id", "=", channelId).where("sequence", "<", message.sequence)
        .where("deleted_at", "is", null)
        .where("thread_id", message.thread_id === null ? "is" : "=", message.thread_id)
        .orderBy("sequence", "desc").executeTakeFirst();
      const through = previous ? cursorOf(previous.sequence) : 0;
      await this.writeReadPosition(transaction, channelId, userId, scopeId, through);
      return { scopeId, through };
    });
  }

  async markRead(user: ChatUser, input: MarkReadInput, selectedChannelId?: string): Promise<number> {
    return this.db.transaction().execute(async (transaction) => {
      const { channel_id: channelId } = await this.lockMemberChannel(transaction, user.id, selectedChannelId, { allowArchived: true });
      await this.checkThread(transaction, channelId, input.threadId);
      const topicId = input.threadId ?? channelId;
      const current = await this.readPosition(transaction, channelId, user.id, topicId);
      const messages = transaction.selectFrom("messages").select("id").where("channel_id", "=", channelId)
        .where("thread_id", input.threadId === null ? "is" : "=", input.threadId);
      if (input.through > current) {
        const message = await messages.where("sequence", "=", String(input.through)).executeTakeFirst();
        if (!message) throw new RequestError(400, "That read position is outside this conversation.");
        await this.writeReadPosition(transaction, channelId, user.id, topicId, input.through);
      }
      await transaction.updateTable("message_mention_recipients").set({ unread_edit: false })
        .where("channel_id", "=", channelId).where("user_id", "=", user.id).where("unread_edit", "=", true)
        .where("message_id", "in", messages.where("sequence", "<=", String(input.through))).execute();
      return Math.max(input.through, current);
    });
  }

  async eventCursor(userId: string, after: number, channelId?: string): Promise<{ scanned: number; change: number | null }> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, userId, channelId);
      const current = cursorOf(channel.event_sequence);
      if (after === current) return { scanned: current, change: null };
      if (after > current || current - after > REPLAY_LIMIT) return { scanned: current, change: current };

      const events = await transaction.selectFrom("channel_events").select("sequence")
        .where("channel_id", "=", channel.id).where("sequence", ">", String(after))
        .where((filter) => filter.or([filter("viewer_id", "is", null), filter("viewer_id", "=", userId)]))
        .orderBy("sequence", "desc").limit(1).executeTakeFirst();
      // The browser refreshes its authorized snapshot, so one hint can cover a batch.
      return { scanned: current, change: events ? cursorOf(events.sequence) : null };
    });
  }
}
