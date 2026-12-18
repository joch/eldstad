import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { agentOAuthScopes, agentScopes, builtInAgentListenEvents, carryMessageReferences, forumChannelTagLimit, maxDirectMessageRecipients } from "@eldstad/protocol";
import type {
  AgentApprovalDraftEdits, AgentChannelSelection, AgentConnection, AgentOAuthGrant, AgentToolApproval, ManagedAgentConnection, ManagedAgentCredentials, AgentScope, ChannelCreationPolicy, ChannelMemberChoice, ChannelPeople, ChannelPushMode, ChannelVisibility, ChannelWebhook, ChatAttachment, ChatAuthor, ChatChannel, ChatChannelDirectory, ChatChannelDirectoryState, ChatPushPreferences, ChatPushSubscription, ChatWorkspaceUpdate,
  BuiltInAgentConfig, BuiltInAgentConfigInput, BuiltInAgentProviderInput, BuiltInAgentRun, BuiltInAgentSettings,
  ChannelAgentSchedule,
  ChannelAgentWorkflowField, ChannelAgentWorkflowInput, ChannelAgentWorkflowRun, ChannelAgentWorkflowSnapshot, StartChannelAgentWorkflowInput,
  ChannelKind, ChannelPostingPolicy, ChannelSettingsInput, ForumPostPage, ForumTag, UpdateForumPostInput,
  ChannelSupportCase, ChannelSupportCaseImpact, ChannelSupportWorkflow, ChannelSupportWorkflowInput, ChannelSupportWorkflowSnapshot,
  CreateChannelSupportCaseInput,
  ChatChannelDelta, ChatHandoff, ChatHistory, ChatHistoryChanges, ChatMessage, ChatPerson, ChatSearchResponse, ChatSnapshot, ChatThreadHistory, ChatUser, ComposerDraftContent, CreateChannelInput, FederationShare, MarkReadInput, MessageReaction, MessageReactionEmoji,
  MessageReactionPeople,
  EditMessageInput, HandoffActivityEntry, MentionActivityEntry, MessageReference, MessageReferenceChoices, SavedMessage, SendMessageInput, SetReactionInput, SlackMessageContent, SyncedComposerDraft,
  CustomWorkspaceRole, MemberProfile, ProfileDetails, ReorderChannelGroupsInput, ThreadActivityEntry, WorkspaceChannelGroup, WorkspaceInvite, WorkspaceInviteLink, WorkspaceMember, WorkspaceRole,
  WorkspaceEmoji, WorkspaceSettings, WorkspaceSignupMode, WorkspaceSummary,
  CommunityPolicyKind, WorkspaceCommunityJoinSettings,
  ModerationReportInput, ModerationReportStatus, ModerationResolutionInput,
  ChatActivitySummary, ChatNativePushSubscription, UpdateChatPushPreferences, UpdateWorkspaceSettingsInput,
} from "@eldstad/protocol";
import { type Expression, type ExpressionBuilder, Kysely, type NotNull, PostgresDialect, type Selectable, sql } from "kysely";
import { DatabaseError, Pool } from "pg";
import { channelAgentHistoryLimit, includeSelectedAgentMessage, recentAgentMessages } from "./agent-conversation.js";
import { readAgentEventBatch, type AgentMessageEventRow } from "./agent-event-batch.js";
import { channelAgentClaimDeadline, channelAgentRunLimits, type ChannelAgentRunLimits } from "./built-in-agent-run-limits.js";
import { createChannelBatches } from "./channel-batches.js";
import type { ChannelDeltaReader, ChannelDeltaResult } from "./channel-delta-batches.js";
import type { BuiltInAgentMessage } from "./built-in-agent-runtime.js";
import type {
  AttachmentRow, BuiltInAgentConnectorRecord, BuiltInAgentOAuthFlow, BuiltInAgentRecord, BuiltInAgentRunRecord,
  ChannelAgentListenTrigger, ChannelWorkflowAgentInput, CompanyOidcRecord, Database, MessageReferenceRow, PasswordResetSource, Tables,
} from "./database-schema.js";
import type { McpApprovalAction } from "./mcp-agent-approval.js";
import { approvalDraftEditsAreValid, approvalSummary, changedApproval, decidedCheckpoint, expiredApproval, invalidApprovalDraft, missingApprovalDraft, uncertainAction,
  type ApprovalCheckpoint, type ApprovalDecision } from "./mcp-agent-approval-store.js";
import type { RasterImage } from "./raster-image.js";
import { ManagedFederationError, requireFederationPeerOrigin, type FederationPeerIdentity } from "./managed-federation-transport.js";
import { decisionView, type DecisionSpec, type DecisionRecord } from "./decisions.js";
import { RequestError, unavailable } from "./request-error.js";
import type { SignInCapabilities, SignInMethod, SignInMethods } from "./sign-in-methods.js";
import { guestMembership, workspaceForRole, type WorkspaceRecord } from "./store-access.js";
import { agentOAuthGrantOf, effectiveAgentOAuthScopes, liveAgentCredential, type AgentOAuthGrantInput, type VerifiedAgentOAuthAccess } from "./store-agent-oauth.js";
import { conversationName, isDirectChannel, isRoomChannel, unreadConversation, unreadRoom } from "./store-channel-queries.js";
import * as channelAgentSchedules from "./store-channel-agent-schedules.js";
import { selectHistoryPage, type HistoryBounds } from "./store-chat-history.js";
import { checkCommunityMessage, consumeCommunityPost, restrictsCommunityMember } from "./store-community.js";
import * as communityJoinStore from "./store-community-join.js";
import { assignForumTags, forumPostCursor, forumPostPageSize, normalizeForumPostTitle, normalizeForumTagIds, resolveForumTags, selectForumPosts, selectForumTags, tagsForPosts,
  type ForumPostFilters } from "./store-forum-posts.js";
import { setJoinAnnouncementChannel } from "./store-join-announcements.js";
import {
  activityPreview, agentAuthor, attachmentOf, builtInAgentMessageOf, chatPerson, cursorOf, federatedAuthor, followedThreads,
  handoffOf, handoffState, messageOf, pendingHandoff, personalAgentContextLimit, personalAgentMessageOf, projectMessages,
  nextChannelSequence, reactionEmojiOf, reactionOf, recordMessageCreated, referenceOf, savedAuthor, savedMessageOf,
  searchPreview, selectHandoffs, selectMessages, selectReactionCounts, selectReactions, steeredAgent,
  visibleMessage, withMessageDetails, type AttributedMessage, type MessageRecord, type PersonalAgentChannelContext,
  type PersonalAgentContextMessage,
} from "./store-messages.js";
import { ThreadSummaryReader } from "./store-thread-summaries.js";
import * as moderationStore from "./store-moderation.js";
import * as pushStore from "./store-push.js";
import type { AuthorizedPush, PushJob, PushOutcome, TargetedPush } from "./store-push.js";
import * as signInStore from "./store-sign-in.js";
import { digestSecret, signInState, type CompanyOidcInput } from "./store-sign-in.js";
import * as signupStore from "./store-signup.js";
import {
  activeGuestInvitation, activeGuestInvites, createWorkspaceAccount, ensureSignupMethod, guestInvitePattern, guestVerificationPattern,
  invitationUnavailable, workspaceInviteOf, workspaceInvitePattern, type ExternalWorkspaceAccount, type WorkspaceAccount,
  type WorkspaceIdentity,
} from "./store-signup.js";

const unreadActivityMention = sql<boolean>`not mention.activity_read and (mention.unread_edit or messages.sequence > coalesce(position.through_sequence, 0))`;
const unreadActivityHandoff = sql<boolean>`not handoff.activity_read and messages.sequence > coalesce(position.through_sequence, 0)`;

export type { CompanyOidcRecord } from "./database-schema.js";
export { migrate } from "./migrations.js";
export { RequestError } from "./request-error.js";
export { activityPreview, personalAgentContextLimit, personalAgentMessageLimit } from "./store-messages.js";
export type { PersonalAgentChannelContext, PersonalAgentContextMessage } from "./store-messages.js";
export type { PushJob, PushOutcome } from "./store-push.js";
export { guestInvitePattern, guestVerificationPattern, SignupDomainError } from "./store-signup.js";

type ComposerDraftScope = { kind: "local" | "shared"; channelId: string; threadId: string | null };
type ResolvedReference = MessageReference & { roleRecipients?: string[] };
type RoleAudience = { id: string; name: string; handle: string; recipients: string[] };
type StoredBuiltInAgentSettings = Omit<BuiltInAgentSettings, "providers">;
export type BuiltInAgentOAuthDraft = { flowId: string; userId: string; channelId: string; agentId?: string; url: string };
export type BuiltInAgentOAuthBinding = BuiltInAgentOAuthDraft | { agentId: string; url: string };
type OAuthChange<T> = { value: T; secret?: string; reconnect?: true };
type BuiltInAgentDetails = BuiltInAgentRecord & { name: string; avatar_id: string | null; channel_ids: string[] };

function builtInAgentConfig(settings: BuiltInAgentDetails, connectors: BuiltInAgentConnectorRecord[], schedules: ChannelAgentSchedule[] = []): BuiltInAgentConfig {
  const { agent_id, name, channel_id, channel_ids, listen_subscriptions,
    enabled, instructions, web, provider_kind, provider_model, avatar_id, max_run_turns, run_timeout_seconds } = settings;
  return {
    id: agent_id, name, channelId: channel_id, channelIds: channel_ids, enabled, instructions, web,
    listenSubscriptions: channel_ids.flatMap((channelId) => {
      const events = listen_subscriptions[channelId];
      return events?.length ? [{ channelId, events }] : [];
    }),
    provider: { kind: provider_kind, model: provider_model },
    ...((max_run_turns !== null || run_timeout_seconds !== null) && {
      runLimits: { maxTurns: max_run_turns, timeoutSeconds: run_timeout_seconds },
    }),
    ...(schedules.length && { schedules }),
    ...(avatar_id && { avatarId: avatar_id }),
    connectors: connectors.map(({ url, tools, token, oauth_state, oauth_needs_reconnect }) => ({
      url, tools, hasToken: Boolean(token),
      ...(oauth_state && { oauthStatus: oauth_needs_reconnect ? "reconnect" : "connected" }),
    })),
  };
}
export type BuiltInAgentJob = Pick<BuiltInAgentRunRecord, "id" | "channel_id" | "thread_id" | "requester_id">
  & { claim_id: string; limits: ChannelAgentRunLimits };
export type BuiltInAgentOutput = { body: string | null; reaction?: string } | { error: string; retryable: boolean } | "skip";

type CustomRoleInput = Pick<CustomWorkspaceRole, "name" | "handle">;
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
type AgentPostInput = { threadId: null; channelId: string; body: string; idempotencyKey: string; title?: string };
type AgentReplyInput = { threadId: string; body: string; idempotencyKey: string; handoffId?: string };
type AgentThread = { root: ChatMessage; replies: ChatMessage[]; nextCursor: number | null };
type AgentChannelHistory = { messages: ChatMessage[]; nextCursor: number | null };
type ThreadParticipants = { participants: { id: string; name: string }[]; nextCursor: string | null };
type WorkspaceMemberRecord = Pick<WorkspaceMember, "id" | "name" | "email" | "role"> & {
  joined_at: Date; revoked_at: Date | null;
};
type ProfileChange = { name: string } | { avatar: RasterImage | null };
type ChannelRecord = {
  id: string; name: string; description: string; visibility: ChannelVisibility; role: "owner" | "member";
  kind: ChannelKind;
  posting_policy: ChannelPostingPolicy;
  workspace_role: WorkspaceRole; community_mode: boolean; archived_at?: Date | null;
  shared_with?: string | null; is_direct?: boolean; direct_peer_id?: string | null; direct_peer_avatar_id?: string | null; direct_unread?: boolean;
  room_unread?: boolean; direct_sidebar_closed?: boolean; managed_federation?: boolean;
  direct_group_participants?: ChatPerson[] | null;
  direct_latest_body?: string | null; direct_latest_created_at?: Date | null;
};
type ChannelWorkflowRoom = ChannelRecord & { workspace_id: string; demo: boolean };
type SupportWorkflowRow = Selectable<Tables["channel_support_workflows"]> & { agent_name: string };
type SupportCaseRow = Selectable<Tables["channel_support_cases"]> & {
  requester_name: string; assignee_name: string | null; originating_agent_id: string | null;
};
type SupportWorkflowTarget = { kind: "create" } | { kind: "edit"; id: string };

function submittedWorkflowFields(fields: readonly ChannelAgentWorkflowField[], values: Record<string, string>) {
  const known = new Set(fields.map(({ id }) => id));
  if (Object.keys(values).some((id) => !known.has(id))) throw new RequestError(400, "The submitted form contains an unknown field.");
  return fields.flatMap(({ id, label, kind, required, options }) => {
    const value = values[id];
    if (!value) {
      if (required) throw new RequestError(400, `Fill in ${label}.`);
      return [];
    }
    if (kind === "short_text" && (Array.from(value).length > 200 || /[\n\t]/u.test(value))) {
      throw new RequestError(400, `${label} needs a single line of up to 200 characters.`);
    }
    if (kind === "choice" && !options?.includes(value)) throw new RequestError(400, `Choose an available option for ${label}.`);
    return [{ id, label, value }];
  });
}

const supportImpactLabels: Record<ChannelSupportCaseImpact, string> = {
  individual: "One person affected",
  team: "Team blocked",
  service: "Service unavailable",
};
export type ChannelLinkKind = "threads" | "messages" | "handoffs";
type ChannelShareRecord = { id: string; expires_at: Date; peer_name: string | null };
type ShareClaim = { token: string; peerId: string; peerName: string; accessToken: string };
type GrantParticipant = { id: string; author: { id: string; name: string } };
type ManagedReader = { peer: FederationPeerIdentity; grantId: string };
type SharedGrant = {
  id: string; channel_id: string; peer_id: string; peer_name: string; start_sequence: string;
  name: string; description: string; workspace_id: string; workspace_name: string; installation_id: string;
  posting_policy: ChannelPostingPolicy;
  participant?: GrantParticipant;
};
type FederatedPost = SendMessageInput & { author: { id: string; name: string } };
type AttachmentInput = Pick<AttachmentRow, "id" | "file_name" | "size" | "content_type" | "digest">;

// Live batches share the projected messages across readers. Add private fields only to a viewer's copy.
function forChatViewer(message: ChatMessage, row: AttributedMessage | undefined, userId: string, reactions?: MessageReaction[]) {
  const ownSend = row?.id === message.id && row.author_id === userId && !row.is_guest && !message.deleted;
  if (!ownSend && !reactions) return message;
  return { ...message, ...(ownSend && { clientSendId: row.idempotency_key }), ...(reactions && { reactions }) };
}

function groupMessageRows<Row extends { message_id: string }>(rows: Row[]) {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const group = groups.get(row.message_id);
    if (group) group.push(row);
    else groups.set(row.message_id, [row]);
  }
  return groups;
}

export type AgentPrincipal = {
  id: string;
  ownerId: string;
  scopes: readonly AgentScope[];
} & ({ credentialDigest: string; oauth?: never } | { credentialDigest?: never; oauth: Pick<VerifiedAgentOAuthAccess, "grantId" | "clientId" | "expiresAt"> });

const REPLAY_LIMIT = 256;
// Bound the shared scan even if a subscriber reconnects from a very old cursor.
const LIVE_SCAN_LIMIT = 8192;
type ChannelEvent = Pick<Tables["channel_events"], "kind" | "subject_id">;
type ReadReceipt = MarkReadInput & { userId: string; defaultChannel: boolean };
type ReadReceiptScope = { userId: string; threadId: string | null; position: number; requestedThrough: number; changed: boolean };
const DEFAULT_ATTACHMENT_QUOTA_BYTES = 1024 ** 3;
const PENDING_ATTACHMENTS_PER_USER = 25;
const AGENT_PAGE_SIZE = 50;
const SEARCH_RESULT_LIMIT = 30;
const ACTIVE_WORKSPACE_EMOJI_LIMIT = 100;
const WORKSPACE_EMOJI_LIMIT = 500;
const agentTokenPattern = /^eld_agent_[A-Za-z0-9_-]{43}$/;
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

function canPostToChannel({ posting_policy, role, workspace_role }: Pick<ChannelRecord, "posting_policy" | "role" | "workspace_role">): boolean {
  return posting_policy === "everyone" || role === "owner" || workspace_role === "owner" || workspace_role === "admin";
}

const channelPostingRestricted = "Only channel owners and workspace admins or owners can post to this channel.";

function requireChannelPosting(canPost: boolean): void {
  if (!canPost) throw new RequestError(403, channelPostingRestricted);
}

function canManageForum({ kind, role, workspace_role }: Pick<ChannelRecord, "kind" | "role" | "workspace_role">): boolean {
  return kind === "forum" && (role === "owner" || workspace_role === "owner" || workspace_role === "admin");
}

function supportsWorkflows(channel: ChannelWorkflowRoom): boolean {
  return channel.kind === "chat" && !channel.demo && !channel.community_mode && !channel.is_direct
    && !channel.archived_at && !channel.shared_with && !channel.managed_federation;
}

function supportWorkflowOf(row: SupportWorkflowRow, canManage: boolean, canStart: boolean): ChannelSupportWorkflow {
  return {
    id: row.id, canManage, canStart, agentId: row.agent_id, agentName: row.agent_name, label: row.label, placement: row.placement,
    audience: row.audience, askImpact: row.ask_impact, enabled: row.enabled,
  };
}

function supportCaseOf(row: SupportCaseRow, canManage: boolean): ChannelSupportCase {
  return {
    threadId: row.thread_id, number: row.number, subject: row.subject, description: row.description, status: row.status,
    requester: { id: row.requester_id, name: row.requester_name }, createdAt: row.created_at.toISOString(), canManage,
    ...(row.workflow_id && { workflowId: row.workflow_id }),
    ...(row.workflow_label && { workflowLabel: row.workflow_label }),
    ...(row.impact && { impact: row.impact }),
    ...(row.assignee_id && row.assignee_name !== null && { assignee: { id: row.assignee_id, name: row.assignee_name } }),
  };
}

function requireWritableChannel({ archived_at }: { archived_at: Date | null }): void {
  if (archived_at) throw new RequestError(409, "This channel is archived and read-only.");
}

function channelOf(channel: ChannelRecord): ChatChannel {
  const { id, name, description, visibility, kind, posting_policy, role, workspace_role, community_mode, archived_at, shared_with, managed_federation,
    is_direct, direct_peer_id, direct_peer_avatar_id, direct_group_participants, direct_unread, room_unread,
    direct_sidebar_closed, direct_latest_body, direct_latest_created_at } = channel;
  const isOwner = ownsRoom({ role, is_direct });
  const sidebar = {
    unread: direct_unread ?? false, ...(direct_sidebar_closed && { sidebarClosed: true }),
    ...(direct_latest_body != null && direct_latest_created_at && {
      latestMessage: { body: activityPreview(direct_latest_body, 240), createdAt: direct_latest_created_at.toISOString() },
    }),
  };
  const direct = direct_peer_id ? { peerId: direct_peer_id, ...sidebar, ...(direct_peer_avatar_id && { avatarId: direct_peer_avatar_id }) }
    : direct_group_participants ? { participants: direct_group_participants, ...sidebar } : undefined;
  return {
    id, name, description, visibility, kind,
    postingPolicy: posting_policy,
    canPost: !archived_at && canPostToChannel(channel),
    canManageSettings: isOwner,
    ...(kind === "forum" && { canManageForum: !archived_at && canManageForum(channel) }),
    canManageWebhooks: isOwner && kind === "chat" && !archived_at && !community_mode,
    canManageMembers: isOwner && !archived_at && visibility === "private" && !managed_federation,
    canShare: kind === "chat" && !community_mode && !is_direct && !archived_at
      && (workspace_role === "owner" || (workspace_role === "admin" && visibility === "private")),
    ...(archived_at && { archivedAt: archived_at.toISOString() }),
    ...(shared_with && { sharedWith: shared_with }),
    ...(room_unread !== undefined && !archived_at && { unread: room_unread }),
    ...(direct && { direct }),
  };
}

type WorkspaceSummaryRecord = Pick<WorkspaceRecord, "id" | "name" | "demo" | "role" | "community_mode" | "community_channel_agents_enabled">;

function workspaceSummary({ id, name, demo, role, community_mode, community_channel_agents_enabled }: WorkspaceSummaryRecord,
  logoId?: string | null): WorkspaceSummary {
  return { id, name, role, ...(logoId && { logoId }), ...(community_mode && { communityMode: true as const }),
    ...(community_mode && community_channel_agents_enabled && { communityChannelAgentsEnabled: true as const }),
    canManageMembers: !demo && (role === "owner" || role === "admin"), canManageSettings: !demo && role === "owner" };
}

function handleGroupNameConflict(error: unknown): never {
  if (error instanceof DatabaseError && error.code === "23505" && error.constraint === "channel_group_name") {
    throw new RequestError(409, "That group name is already in use.");
  }
  throw error;
}

function canCreateChannel(role: WorkspaceRole, policy: ChannelCreationPolicy, communityMode: boolean): boolean {
  if (restrictsCommunityMember(communityMode, role)) return false;
  return role === "owner" || policy === "everyone" || (role === "admin" && policy === "admins");
}

function canUseChannelAgentConnectors(agent: { community_mode: boolean; requester_role: WorkspaceRole }): boolean {
  return !restrictsCommunityMember(agent.community_mode, agent.requester_role);
}

function workspaceOfChannel(channel: { workspace_id: string; workspace_name: string; workspace_logo_id: string | null;
  demo: boolean; workspace_role: WorkspaceRole; community_mode: boolean; community_channel_agents_enabled: boolean }): WorkspaceSummary {
  return workspaceSummary({ id: channel.workspace_id, name: channel.workspace_name, demo: channel.demo, role: channel.workspace_role,
    community_mode: channel.community_mode, community_channel_agents_enabled: channel.community_channel_agents_enabled },
    channel.workspace_logo_id);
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

function matchesForumTitle(message: { forum_title: string | null; original_forum_title_digest: string | null }, title: string | null) {
  return message.original_forum_title_digest === null ? message.forum_title === title
    : title !== null && message.original_forum_title_digest === digestMessageText(title);
}

function digestMessageText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function newAgentToken(): string {
  return `eld_agent_${randomBytes(32).toString("base64url")}`;
}

export function agentOperationScope(agent: AgentPrincipal, scope: AgentScope): AgentScope {
  // Legacy credentials can still reply, but only a combined write grant can start a thread.
  return scope === "threads:reply" && agent.scopes.includes("channels:write") ? "channels:write" : scope;
}

function requireAgentScope(agent: { scopes: readonly AgentScope[] }, scope: AgentScope): void {
  if (!agent.scopes.includes(scope)) throw new RequestError(403, "This agent credential does not allow that operation.");
}

type AgentRecord = { id: string; name: string; created_at: Date; revoked_at: Date | null };
function agentDetails(row: AgentRecord) {
  return { id: row.id, name: row.name, createdAt: row.created_at.toISOString(), revokedAt: row.revoked_at?.toISOString() ?? null };
}

function managedAgentOf(row: AgentRecord & { channel_ids: string[]; public_channel_workspace_id: string | null }): ManagedAgentConnection {
  return { ...agentDetails(row), channelIds: row.channel_ids, ...(row.public_channel_workspace_id && { allPublicChannels: true }) };
}

export function connect(connectionString: string, attachmentQuota?: number, pushEnabled = false, nativePushEnabled = false):
  { pool: Pool; store: ChatStore; database: Database } {
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5_000, max: 12 });
  const database = new Kysely<Tables>({ dialect: new PostgresDialect({ pool }) });
  return { pool, store: new ChatStore(database, attachmentQuota, pushEnabled, nativePushEnabled), database };
}

export class ChatStore {
  private readonly threadSummaries = new ThreadSummaryReader();
  private readonly readReceipts = createChannelBatches(
    (channelId, receipts: ReadReceipt[]) => this.writeReadReceipts(channelId, receipts), 35, { maxBatchSize: 384, maxPending: 768 },
  );

  constructor(
    private readonly db: Database,
    private readonly attachmentQuota = DEFAULT_ATTACHMENT_QUOTA_BYTES,
    private readonly pushEnabled = false,
    private readonly nativePushEnabled = false,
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
        .values({ workspace_id: workspace.id, name: "general" })
        .onConflict((conflict) => conflict.columns(["workspace_id", "name"]).doNothing())
        .returning("id").executeTakeFirst()
        ?? await transaction.selectFrom("channels").select("id")
          .where("workspace_id", "=", workspace.id).where("name", "=", "general").executeTakeFirstOrThrow();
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

  async workspaceSignInPolicy(userId: string, capabilities: SignInCapabilities) {
    return signInStore.workspaceSignInPolicy(this.db, userId, capabilities);
  }

  async updateWorkspaceSignInPolicy(userId: string, allowed: SignInMethods, capabilities: SignInCapabilities) {
    return signInStore.updateWorkspaceSignInPolicy(this.db, userId, allowed, capabilities);
  }

  async publicSignInMethods(capabilities: SignInCapabilities) {
    return signInStore.publicSignInMethods(this.db, capabilities);
  }

  async allowsSignInMethod(method: SignInMethod): Promise<boolean> {
    return signInStore.allowsSignInMethod(this.db, method);
  }

  async isBrowserSessionAllowed(userId: string, oidcId?: string | null, method?: SignInMethod): Promise<boolean> {
    return signInStore.isBrowserSessionAllowed(this.db, userId, oidcId, method);
  }

  private async guestGrant(database: Database, userId: string, lock = false) {
    const initial = await guestMembership(database, userId);
    if (!initial) throw unavailable();
    if (!lock) return initial;
    await this.lockChannel(database, initial.id);
    const grant = await guestMembership(database, userId);
    if (!grant || grant.id !== initial.id) throw unavailable();
    return grant;
  }

  async guestProfile(userId: string): Promise<ChatUser | null> {
    if (!await guestMembership(this.db, userId)) return null;
    const user = await this.db.selectFrom("user").select(["id", "email", "name"]).where("id", "=", userId).executeTakeFirst();
    return user ? { ...user, guest: true } : null;
  }

  companyOidc() {
    return signInStore.companyOidc(this.db);
  }

  async ownerCompanyOidc(userId: string) {
    return signInStore.ownerCompanyOidc(this.db, userId);
  }

  async companyOidcSettings(userId: string, passkeys: boolean) {
    return signInStore.companyOidcSettings(this.db, userId, passkeys);
  }

  async saveCompanyOidc(userId: string, input: CompanyOidcInput, revision: string | undefined, capabilities: SignInCapabilities): Promise<void> {
    return signInStore.saveCompanyOidc(this.db, userId, input, revision, capabilities);
  }

  async removeCompanyOidc(userId: string, capabilities: SignInCapabilities): Promise<void> {
    return signInStore.removeCompanyOidc(this.db, userId, capabilities);
  }

  async setCompanyOidcRequired(userId: string, required: boolean, passkeys: boolean, emergencyId?: string): Promise<void> {
    return signInStore.setCompanyOidcRequired(this.db, userId, required, passkeys, emergencyId);
  }

  async hasCompanyOidcAccount(userId: string, providerId: string): Promise<boolean> {
    return signInStore.hasCompanyOidcAccount(this.db, userId, providerId);
  }

  async findCompanyOidcUser(providerId: string, subject: string): Promise<string | undefined> {
    return signInStore.findCompanyOidcUser(this.db, providerId, subject);
  }

  async linkCompanyOidc(userId: string, sessionId: string, provider: CompanyOidcRecord, identity: { email: string; subject: string }, test: boolean) {
    return signInStore.linkCompanyOidc(this.db, userId, sessionId, provider, identity, test);
  }

  async saveCompanyOidcState(state: string, value: string): Promise<void> {
    return signInStore.saveCompanyOidcState(this.db, state, value);
  }

  async takeCompanyOidcState(state: string): Promise<string | undefined> {
    return signInStore.takeCompanyOidcState(this.db, state);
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

  async profileAvatar(viewerId: string, avatarId: string): Promise<RasterImage> {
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
    return signInStore.issuePasswordReset(this.db, email, source);
  }

  async cancelPasswordResetEmail(token: string): Promise<void> {
    return signInStore.cancelPasswordResetEmail(this.db, token);
  }

  async consumePasswordReset(token: string, password: string): Promise<boolean> {
    return signInStore.consumePasswordReset(this.db, token, password);
  }

  async passwordTwoFactorStatus(userId: string): Promise<{ available: boolean; enabled: boolean }> {
    return signInStore.passwordTwoFactorStatus(this.db, userId);
  }

  async readPasswordChallenge(identifier: string): Promise<{ userId: string; passwordProof: string } | undefined> {
    return signInStore.readPasswordChallenge(this.db, identifier);
  }

  async confirmPasswordSession(userId: string, token: string, proof: string, secondFactor = false): Promise<boolean> {
    return signInStore.confirmPasswordSession(this.db, userId, token, proof, secondFactor);
  }

  async listBrowserSessions(userId: string, currentId: string) {
    return signInStore.listBrowserSessions(this.db, userId, currentId);
  }

  async revokeBrowserSessions(userId: string, currentId: string, targetId?: string): Promise<void> {
    return signInStore.revokeBrowserSessions(this.db, userId, currentId, targetId);
  }

  async confirmPasskeySession(userId: string, sessionId: string, credentialId: string): Promise<boolean> {
    return signInStore.confirmPasskeySession(this.db, userId, sessionId, credentialId);
  }

  async removeBrowserPasskey(userId: string, id: string, googleEnabled: boolean): Promise<void> {
    return signInStore.removeBrowserPasskey(this.db, userId, id, googleEnabled);
  }

  async setupWorkspace(input: WorkspaceAccount & { workspaceName: string }): Promise<void> {
    return signupStore.setupWorkspace(this.db, input);
  }

  async canAcceptWorkspaceInvite(token: string, email: string): Promise<boolean> {
    return signupStore.canAcceptWorkspaceInvite(this.db, token, email);
  }

  async hasOpenWorkspaceSignup(): Promise<boolean> {
    return signupStore.hasOpenWorkspaceSignup(this.db);
  }

  async requireWorkspaceSignupEmail(email: string, token?: string): Promise<void> {
    return signupStore.requireWorkspaceSignupEmail(this.db, email, token);
  }

  async canUseWorkspaceInviteLink(token: string): Promise<boolean> {
    return signupStore.canUseWorkspaceInviteLink(this.db, token);
  }

  async canJoinWithExternalIdentity(token?: string): Promise<boolean> {
    return signupStore.canJoinWithExternalIdentity(this.db, token);
  }

  async hasGoogleAccount(userId: string): Promise<boolean> {
    return signupStore.hasGoogleAccount(this.db, userId);
  }

  previewExternalSignup(input: ExternalWorkspaceAccount) {
    return signupStore.previewExternalSignup(this.db, input);
  }

  confirmExternalSignup(input: ExternalWorkspaceAccount, workspaceId: string) {
    return signupStore.joinWorkspaceWithExternalIdentity(this.db, input, undefined, workspaceId);
  }

  async saveProviderJoin(key: string, value: string) {
    await this.db.deleteFrom("verification").where("identifier", "like", "provider-join:%")
      .where("expiresAt", "<=", sql<Date>`clock_timestamp()`).execute();
    const id = "provider-join:" + digestSecret(key);
    await this.db.insertInto("verification").values({ id, identifier: id, value,
      expiresAt: sql<Date>`clock_timestamp() + interval '5 minutes'` }).execute();
  }

  async providerJoin(key: string, consume = false) {
    const id = "provider-join:" + digestSecret(key);
    const now = sql<Date>`clock_timestamp()`;
    const row = consume
      ? await this.db.deleteFrom("verification").where("id", "=", id).where("expiresAt", ">", now).returning("value").executeTakeFirst()
      : await this.db.selectFrom("verification").select("value").where("id", "=", id).where("expiresAt", ">", now).executeTakeFirst();
    return row?.value;
  }

  async joinWorkspaceWithExternalIdentity(input: ExternalWorkspaceAccount, token?: string): Promise<string> {
    if (token !== undefined && guestInvitePattern.test(token)) {
      return this.acceptGuestInvitation(token, input, false);
    }
    if (token !== undefined && workspaceInvitePattern.test(token)) {
      return this.acceptWorkspaceInvite({ ...input, token });
    }
    return signupStore.joinWorkspaceWithExternalIdentity(this.db, input, token);
  }

  async issueWorkspaceSignupVerification(email: string, inviteToken?: string): Promise<string | undefined> {
    return signupStore.issueWorkspaceSignupVerification(this.db, email, inviteToken);
  }

  async cancelWorkspaceSignupVerification(token: string): Promise<void> {
    return signupStore.cancelWorkspaceSignupVerification(this.db, token);
  }

  async canFinishWorkspaceSignup(token: string): Promise<boolean> {
    return signupStore.canFinishWorkspaceSignup(this.db, token);
  }

  async finishWorkspaceSignup(input: { token: string; name: string; passwordHash: string }): Promise<{ email: string }> {
    return signupStore.finishWorkspaceSignup(this.db, input);
  }

  async acceptWorkspaceInvite(input: WorkspaceIdentity & { token: string }): Promise<string> {
    return signupStore.acceptWorkspaceInvite(this.db, input);
  }

  private async settingsForWorkspace(database: Database, workspace: WorkspaceRecord): Promise<WorkspaceSettings> {
    const channels = await database.selectFrom("channels as channel").select(["channel.id", "channel.name"])
      .where("channel.workspace_id", "=", workspace.id).where("channel.visibility", "=", "workspace")
      .where("channel.archived_at", "is", null)
      .where(isRoomChannel).orderBy("channel.name").orderBy("channel.id").execute();
    const defaultChannel = channels.find(({ id }) => id === workspace.default_channel_id) ?? channels[0];
    if (!defaultChannel) throw new RequestError(409, "Create a workspace channel first.");
    const logo = await database.selectFrom("workspace_logos").select("id").where("workspace_id", "=", workspace.id).executeTakeFirst();
    return { workspace: workspaceSummary(workspace, logo?.id), defaultChannelId: defaultChannel.id,
      channelCreationPolicy: workspace.channel_creation_policy, channels };
  }

  async getWorkspaceSettings(userId: string): Promise<WorkspaceSettings> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const workspace = await workspaceForRole(transaction, userId, "owner");
      return this.settingsForWorkspace(transaction, workspace);
    });
  }

  communityJoinLinks(userId: string) {
    return communityJoinStore.communityJoinLinks(this.db, userId);
  }

  updateCommunityJoinLinks(userId: string, settings: WorkspaceCommunityJoinSettings) {
    return communityJoinStore.updateCommunityJoinLinks(this.db, userId, settings);
  }

  communityJoinPage(token?: string) {
    return communityJoinStore.communityJoinPage(this.db, token);
  }

  communityPolicyPage(kind: CommunityPolicyKind) {
    return communityJoinStore.communityPolicyPage(this.db, kind);
  }

  async updateWorkspaceSettings(userId: string, input: UpdateWorkspaceSettingsInput): Promise<WorkspaceSettings> {
    return this.db.transaction().execute(async (transaction) => {
      const workspace = await workspaceForRole(transaction, userId, "owner", { lock: true });
      const settings = await this.settingsForWorkspace(transaction, workspace);
      if (!settings.channels.some(({ id }) => id === input.defaultChannelId)) {
        throw new RequestError(400, "Choose a channel visible to everyone in the workspace.");
      }
      const channelCreationPolicy = input.channelCreationPolicy ?? workspace.channel_creation_policy;
      const communityMode = input.communityMode ?? workspace.community_mode;
      const communityChannelAgentsEnabled = communityMode && (input.communityChannelAgentsEnabled ?? workspace.community_channel_agents_enabled);
      const enteringCommunity = communityMode && !workspace.community_mode;
      if (enteringCommunity) {
        const existing = await sql`select 1 where
          exists (select 1 from channel_shares s join channels c on c.id = s.channel_id
            where c.workspace_id = ${workspace.id} and s.revoked_at is null
              and (s.peer_id is not null or s.expires_at > clock_timestamp()))
          or exists (select 1 from joined_channels where workspace_id = ${workspace.id} and revoked_at is null)
          or exists (select 1 from federation_relationships where workspace_id = ${workspace.id}
            and (state in ('active', 'approving') or (state = 'pending' and expires_at > clock_timestamp())))
        `.execute(transaction);
        if (existing.rows.length) throw new RequestError(409, "Disconnect shared channels and cancel federation invitations before turning on Community safeguards.");
      }
      if (enteringCommunity || (communityMode && workspace.community_channel_agents_enabled && !communityChannelAgentsEnabled)) {
        // A run queued against the old settings must stay invalid if channel agents are enabled again.
        const agents = await transaction.updateTable("built_in_agent_settings").set({ revision: randomUUID() })
          .where("workspace_id", "=", workspace.id).returning("agent_id").execute();
        const agentIds = agents.map(({ agent_id }) => agent_id);
        if (agentIds.length) {
          const cancelled = await transaction.updateTable("built_in_agent_runs").set({
            status: "cancelled", error: "The workspace’s channel agent settings changed.", claim_id: null, claim_until: null,
          }).where("agent_id", "in", agentIds).where("status", "in", ["queued", "running", "waiting_approval"]).returning("id").execute();
          await this.closeBuiltInAgentApprovals(transaction, cancelled.map(({ id }) => id));
        }
      }
      if (workspace.name !== input.name || workspace.default_channel_id !== input.defaultChannelId
        || workspace.channel_creation_policy !== channelCreationPolicy || workspace.community_mode !== communityMode
        || workspace.community_channel_agents_enabled !== communityChannelAgentsEnabled) {
        await transaction.updateTable("workspaces")
          .set({ name: input.name, default_channel_id: input.defaultChannelId, channel_creation_policy: channelCreationPolicy,
            community_mode: communityMode, community_channel_agents_enabled: communityChannelAgentsEnabled,
            profile_version: sql<string>`profile_version + 1` })
          .where("id", "=", workspace.id).execute();
      }
      return { ...settings, workspace: workspaceSummary({ ...workspace, name: input.name, community_mode: communityMode,
        community_channel_agents_enabled: communityChannelAgentsEnabled }, settings.workspace.logoId),
        defaultChannelId: input.defaultChannelId, channelCreationPolicy };
    });
  }

  async checkWorkspaceLogoUpload(userId: string): Promise<void> {
    await workspaceForRole(this.db, userId, "owner");
  }

  async setWorkspaceLogo(userId: string, logo: RasterImage | null): Promise<{ logoId: string | null }> {
    return this.db.transaction().execute(async (transaction) => {
      const { id: workspaceId } = await workspaceForRole(transaction, userId, "owner", { lock: true });
      if (!logo) {
        await transaction.deleteFrom("workspace_logos").where("workspace_id", "=", workspaceId).execute();
        return { logoId: null };
      }

      const logoId = randomUUID();
      const image = { id: logoId, content_type: logo.contentType, bytes: logo.bytes };
      await transaction.insertInto("workspace_logos").values({ workspace_id: workspaceId, ...image })
        .onConflict((conflict) => conflict.column("workspace_id").doUpdateSet(image)).execute();
      return { logoId };
    });
  }

  async workspaceLogo(userId: string, logoId: string): Promise<RasterImage> {
    const logo = await this.db.selectFrom("workspace_logos as logo")
      .innerJoin("workspace_members as membership", "membership.workspace_id", "logo.workspace_id")
      .select(["logo.content_type", "logo.bytes"]).where("logo.id", "=", logoId)
      .where("membership.user_id", "=", userId).where("membership.revoked_at", "is", null).executeTakeFirst();
    if (!logo) throw unavailable();
    return { contentType: logo.content_type, bytes: logo.bytes };
  }

  async listWorkspaceEmoji(userId: string): Promise<WorkspaceEmoji[]> {
    const { id } = await workspaceForRole(this.db, userId, "member", { allowDemo: true });
    return this.db.selectFrom("workspace_emojis").select(["id", "name"])
      .where("workspace_id", "=", id).where("retired_at", "is", null).orderBy("name").execute();
  }

  private async workspaceEmojiManager(database: Database, userId: string, lock = false): Promise<WorkspaceRecord> {
    const workspace = await workspaceForRole(database, userId, "member", { lock });
    if (workspace.role === "member") throw new RequestError(403, "Only workspace owners and admins can manage custom emoji.");
    return workspace;
  }

  async checkWorkspaceEmojiUpload(userId: string): Promise<void> {
    await this.workspaceEmojiManager(this.db, userId);
  }

  async addWorkspaceEmoji(userId: string, name: string, image: RasterImage): Promise<WorkspaceEmoji> {
    return this.db.transaction().execute(async (transaction) => {
      const { id: workspaceId } = await this.workspaceEmojiManager(transaction, userId, true);
      const { active, total } = await transaction.selectFrom("workspace_emojis").where("workspace_id", "=", workspaceId)
        .select([sql<number>`(count(*) filter (where retired_at is null))::int`.as("active"),
          sql<number>`count(*)::int`.as("total")]).executeTakeFirstOrThrow();
      if (active >= ACTIVE_WORKSPACE_EMOJI_LIMIT) {
        throw new RequestError(409, `Retire an emoji before adding another. A workspace can have ${ACTIVE_WORKSPACE_EMOJI_LIMIT} active emoji.`);
      }
      if (total >= WORKSPACE_EMOJI_LIMIT) {
        throw new RequestError(409, `This workspace has reached its limit of ${WORKSPACE_EMOJI_LIMIT} custom emoji, including retired images.`);
      }
      const emoji = await transaction.insertInto("workspace_emojis").values({
        id: randomUUID(), workspace_id: workspaceId, name, bytes: image.bytes, content_type: image.contentType, retired_at: null,
      }).onConflict((conflict) => conflict.columns(["workspace_id", "name"]).where("retired_at", "is", null).doNothing())
        .returning(["id", "name"]).executeTakeFirst();
      if (!emoji) throw new RequestError(409, "An active emoji already uses that name.");
      return emoji;
    });
  }

  async retireWorkspaceEmoji(userId: string, emojiId: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const { id: workspaceId } = await this.workspaceEmojiManager(transaction, userId, true);
      const item = transaction.selectFrom("workspace_emojis").where("workspace_id", "=", workspaceId).where("id", "=", emojiId);
      const emoji = await item.select("retired_at").forUpdate().executeTakeFirst();
      if (!emoji) throw unavailable();
      if (emoji.retired_at) return;
      await transaction.updateTable("workspace_emojis").set({ retired_at: sql<Date>`clock_timestamp()` })
        .where("id", "=", emojiId).execute();
    });
  }

  async workspaceEmojiImage(userId: string, emojiId: string): Promise<RasterImage> {
    const emoji = await this.db.selectFrom("workspace_emojis as emoji")
      .innerJoin("workspace_members as membership", "membership.workspace_id", "emoji.workspace_id")
      .select(["emoji.content_type", "emoji.bytes"]).where("emoji.id", "=", emojiId)
      .where("membership.user_id", "=", userId).where("membership.revoked_at", "is", null).executeTakeFirst();
    if (!emoji) throw unavailable();
    return { contentType: emoji.content_type, bytes: emoji.bytes };
  }

  private workspaceMembers(database: Database, workspaceId: string) {
    return database.selectFrom("workspace_members as membership")
      .innerJoin("user as person", "person.id", "membership.user_id")
      .select(["person.id", "person.name", "person.email", "membership.role", "membership.joined_at", "membership.revoked_at"])
      .where("membership.workspace_id", "=", workspaceId);
  }

  async listWorkspaceMembers(userId: string): Promise<{ members: WorkspaceMember[]; invites: WorkspaceInvite[] }> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const { id: workspaceId } = await workspaceForRole(transaction, userId, "admin");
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
      const { id: workspaceId } = await workspaceForRole(transaction, userId, "admin");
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
        const { id: workspaceId } = await workspaceForRole(transaction, userId, "admin", { lock: true });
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
      const { id: workspaceId } = await workspaceForRole(transaction, userId, "admin", { lock: true });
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
      const { id: workspaceId } = await workspaceForRole(transaction, userId, "admin", { lock: true });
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
      const { id: workspaceId } = await workspaceForRole(transaction, userId, "owner", { lock: true });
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

  async workspaceInviteScope(userId: string): Promise<string> {
    return (await workspaceForRole(this.db, userId, "admin")).id;
  }

  async createWorkspaceInvite(userId: string, email: string, reserveSmtp: boolean) {
    return signupStore.createWorkspaceInvite(this.db, userId, email, reserveSmtp);
  }

  async cancelWorkspaceInvite(userId: string, inviteId: string): Promise<void> {
    return signupStore.cancelWorkspaceInvite(this.db, userId, inviteId);
  }

  async getWorkspaceJoining(userId: string) {
    return signupStore.getWorkspaceJoining(this.db, userId);
  }

  async setJoinAnnouncementChannel(userId: string, channelId: string | null): Promise<void> {
    await setJoinAnnouncementChannel(this.db, userId, channelId);
  }

  async updateWorkspaceJoining(userId: string, mode: WorkspaceSignupMode, allowedDomains?: string[]): Promise<void> {
    return signupStore.updateWorkspaceJoining(this.db, userId, mode, allowedDomains);
  }

  async createWorkspaceInviteLink(userId: string, limits: { expiresInDays: number; maxJoins: number }):
    Promise<{ link: WorkspaceInviteLink; token: string }> {
    return signupStore.createWorkspaceInviteLink(this.db, userId, limits);
  }

  async revokeWorkspaceInviteLink(userId: string, linkId: string): Promise<void> {
    return signupStore.revokeWorkspaceInviteLink(this.db, userId, linkId);
  }

  async revokeWorkspaceMember(userId: string, memberId: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const { id: workspaceId, role } = await workspaceForRole(transaction, userId, "admin", { lock: true });
      await this.revokeWorkspaceMemberAccess(transaction, workspaceId, role, userId, memberId);
    });
  }

  private async revokeWorkspaceMemberAccess(
    transaction: Database, workspaceId: string, role: WorkspaceRole, userId: string, memberId: string,
  ): Promise<void> {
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
    await sql`with affected as (
        update federation_participants p set
          state = case when r.side = 'partner' and r.state = 'active' and p.state in ('joining','active')
                       then 'removing' else 'removed' end,
          removed_by = ${userId}, removed_at = clock_timestamp()
        from federation_relationships r
        where r.workspace_id = ${workspaceId} and r.id = p.relationship_id
          and p.user_id = ${memberId} and p.state in ('invited','joining','active')
        returning p.id, p.relationship_id, p.state
      ), stopped as (
        update shared_channel_outbox o set status = 'rejected', error = 'Access ended.'
        from affected a where o.grant_id = a.id and o.status = 'pending'
      ) insert into federation_control_outbox (relationship_id, kind, grant_id)
        select relationship_id, 'remove', id from affected where state = 'removing'`.execute(transaction);
    await transaction.deleteFrom("workspace_custom_role_members").where("workspace_id", "=", workspaceId)
      .where("user_id", "=", memberId).execute();
    await transaction.deleteFrom("channel_members").where("channel_id", "in", workspaceChannels)
      .where("user_id", "=", memberId).execute();
    // An owner can have a live credential with no grants in this installation.
    await transaction.updateTable("agents").set({ secret_digest: null, revoked_at: sql<Date>`clock_timestamp()` })
      .where("owner_id", "=", memberId).where("revoked_at", "is", null).execute();
    await transaction.updateTable("agent_oauth_grants").set({ revoked_at: sql<Date>`clock_timestamp()` })
      .where("agent_id", "in", transaction.selectFrom("agents").select("id").where("owner_id", "=", memberId))
      .where("revoked_at", "is", null).execute();
    await transaction.updateTable("agent_channel_grants").set({ revoked_at: sql<Date>`clock_timestamp()` })
      .where("agent_id", "in", transaction.selectFrom("agents").select("id").where("owner_id", "=", memberId).where("built_in", "=", false))
      .where("channel_id", "in", workspaceChannels).where("revoked_at", "is", null).execute();
    await transaction.deleteFrom("session").where("userId", "=", memberId).execute();
  }

  async createModerationReport(reporter: ChatUser, input: ModerationReportInput) {
    return moderationStore.createReport(this.db, reporter, input, async (transaction, workspaceId, channelId) => {
      const membership = await this.lockMemberChannel(transaction, reporter.id, channelId, { allowArchived: true });
      if (membership.workspaceId !== workspaceId) throw unavailable();
    }, this.pushEnabled ? pushStore.queueModerationPush : undefined);
  }

  async listModerationReports(moderatorId: string, status: ModerationReportStatus, before?: string) {
    return moderationStore.listReports(this.db, moderatorId, status, before);
  }

  async getModerationReportReview(moderatorId: string, reportId: string, before?: string) {
    return moderationStore.getReportReview(this.db, moderatorId, reportId, before, (transaction, workspaceId) =>
      this.visibleChannelMemberships(transaction).where("membership.user_id", "=", moderatorId)
        .where("channel.workspace_id", "=", workspaceId).where(isRoomChannel)
        .select(["channel.id", "channel.name"]).as("review_room"));
  }

  async resolveModerationReport(moderator: ChatUser, reportId: string, input: ModerationResolutionInput) {
    return moderationStore.resolveReport(this.db, moderator, reportId, input, {
      hideMessage: (transaction, workspaceId, channelId, messageId, authorId) =>
        this.hideReportedMessage(transaction, workspaceId, channelId, messageId, authorId),
      revokeMember: (transaction, workspaceId, role, memberId) =>
        this.revokeWorkspaceMemberAccess(transaction, workspaceId, role, moderator.id, memberId),
    });
  }

  private visibleChannelMemberships(database: Database) {
    return database.selectFrom("channel_members as membership")
      .innerJoin("channels as channel", "channel.id", "membership.channel_id")
      .innerJoin("workspaces as workspace", "workspace.id", "channel.workspace_id")
      .innerJoin("workspace_members as workspace_membership", (join) => join
        .onRef("workspace_membership.workspace_id", "=", "workspace.id").onRef("workspace_membership.user_id", "=", "membership.user_id"))
      .where("workspace_membership.revoked_at", "is", null)
      .where((filter) => filter.or([filter("channel.direct_user_low", "is", null),
        filter("channel.direct_user_low", "=", filter.ref("membership.user_id")),
        filter("channel.direct_user_high", "=", filter.ref("membership.user_id"))]))
      .where(sql<boolean>`(channel.direct_group_ids is null or membership.user_id = any(channel.direct_group_ids))`);
  }

  private visibleChannels(database: Database, userId: string) {
    return this.visibleChannelMemberships(database).where("membership.user_id", "=", userId)
      .leftJoin("workspace_logos as workspace_logo", "workspace_logo.workspace_id", "workspace.id")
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
      .select(["channel.id", "channel.description", "channel.visibility", "channel.kind", "channel.posting_policy", "channel.event_sequence", "channel.archived_at", "direct_peer.id as direct_peer_id",
        "channel.direct_group_ids", "direct_peer_avatar.id as direct_peer_avatar_id", "direct_group.participants as direct_group_participants",
        "workspace.id as workspace_id", "workspace.name as workspace_name", "workspace.demo", "workspace.default_channel_id",
        "workspace_logo.id as workspace_logo_id",
        "workspace.profile_version", "workspace.channel_creation_policy", "workspace.community_mode", "workspace.community_channel_agents_enabled",
        "workspace_membership.role as workspace_role", "membership.role", "share.peer_name as shared_with"])
      .select([conversationName.as("name"), isDirectChannel.as("is_direct"), sql<boolean>`exists (
        select 1 from federation_relationships r where r.channel_id = channel.id and
          (r.state = 'active' or (r.state = 'pending' and r.expires_at > clock_timestamp()))
      )`.as("managed_federation")]);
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

  async authorizePersonTyping(userId: string, channelId: string, threadId: string | null) {
    const channel = await this.visibleChannelMemberships(this.db)
      .where("membership.user_id", "=", userId).where("channel.id", "=", channelId)
      .select(["channel.archived_at", "channel.posting_policy", "channel.workspace_id", "channel.direct_user_low",
        "channel.direct_user_high", "channel.direct_group_ids", "membership.role", "workspace.community_mode",
        "workspace_membership.role as workspace_role"])
      .executeTakeFirst();
    if (!channel) throw unavailable();
    requireWritableChannel(channel);
    if (threadId === null) requireChannelPosting(canPostToChannel(channel));
    const peer = channel.direct_user_low === userId ? channel.direct_user_high : channel.direct_user_low;
    if ((peer || channel.direct_group_ids) && restrictsCommunityMember(channel.community_mode, channel.workspace_role)
      && !await this.startedCommunityDirectMessage(this.db, channelId)) {
      throw new RequestError(403, "Only staff can start a direct message in this community.");
    }
    if (peer && !await this.activeWorkspaceMembers(this.db, channel.workspace_id)
      .select("person.id").where("person.id", "=", peer).executeTakeFirst()) {
      throw new RequestError(409, "This teammate is no longer in the workspace.");
    }
    await this.checkThread(this.db, channelId, threadId, true);
  }

  private visibleJoinedChannels(database: Database, userId: string) {
    return database.selectFrom("joined_channels as joined")
      .innerJoin("joined_channel_access as access", "access.joined_channel_id", "joined.id")
      .select("joined.id").where("access.user_id", "=", userId);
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
        filter("draft.shared_channel_id", "in", this.visibleJoinedChannels(this.db, userId)),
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
      } else {
        await transaction.selectFrom("joined_channels as joined")
          .innerJoin("workspaces as workspace", "workspace.id", "joined.workspace_id").select("joined.id")
          .where("joined.id", "=", channelId).forShare("workspace").executeTakeFirst();
        if (!await this.visibleJoinedChannels(transaction, userId).where("joined.id", "=", channelId)
          .forShare("joined").executeTakeFirst()) throw unavailable();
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
      const directMessages = await this.listDirectMessageDirectory(transaction, userId);
      const listRoom = (channel: typeof first) => ({ ...channelOf(channel), unreadCursor: cursorOf(channel.event_sequence) });
      return {
        workspace: workspaceOfChannel(first), channels: channels.map(listRoom), defaultChannelId: first.id,
        ...(archivedChannels.length > 0 && { archivedChannels: archivedChannels.map(listRoom) }),
        canCreateChannel: canCreateChannel(first.workspace_role, first.channel_creation_policy, first.community_mode),
        channelGroups: await this.channelGroups(transaction, userId, { id: first.workspace_id, role: first.workspace_role }).execute(),
        directMessages, profileVersion: first.profile_version,
      };
    });
  }

  async listChannelDirectoryState(userId: string): Promise<ChatChannelDirectoryState> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const rooms = await this.visibleChannelMemberships(transaction)
        .where("membership.user_id", "=", userId).where(isRoomChannel)
        .select(["channel.id", "channel.archived_at", "channel.event_sequence", "workspace.profile_version", "workspace.default_channel_id"])
        .select(unreadRoom(userId).as("room_unread"))
        .orderBy("channel.name").orderBy("channel.id").execute();
      const first = rooms.find((room) => room.archived_at === null && room.id === room.default_channel_id)
        ?? rooms.find((room) => room.archived_at === null);
      if (!first) throw new RequestError(403, "You do not have access to a channel.");
      return {
        rooms: rooms.map((room) => ({ id: room.id, unread: room.room_unread, archived: room.archived_at !== null,
          unreadCursor: cursorOf(room.event_sequence) })),
        directMessages: await this.listDirectMessageDirectory(transaction, userId),
        defaultChannelId: first.id,
        profileVersion: first.profile_version,
      };
    });
  }

  async workspaceRoomUpdates(scopes: { channelId: string; memberId?: string; directOnly: boolean }[], members: string[]) {
    const { rows } = await sql<{ memberId: string; id: string; direct: boolean; unread: boolean; sequence: string }>`
      select distinct membership.user_id as "memberId", channel.id, ${isDirectChannel} as direct,
        case when ${isRoomChannel} then ${unreadRoom(sql.ref("membership.user_id"))} else false end as unread,
        channel.event_sequence as sequence
      from jsonb_to_recordset(${JSON.stringify(scopes)}::jsonb) as scope("channelId" uuid, "memberId" text, "directOnly" boolean)
      join channels channel on channel.id = scope."channelId"
      join channel_members membership on membership.channel_id = channel.id
        and (scope."memberId" is null or scope."memberId" = membership.user_id)
      join workspace_members member on member.workspace_id = channel.workspace_id and member.user_id = membership.user_id
      where member.revoked_at is null and membership.user_id = any(${members}::text[])
        and (not scope."directOnly" or ${isDirectChannel})
        and (channel.direct_user_low is null or membership.user_id in (channel.direct_user_low, channel.direct_user_high))
        and (channel.direct_group_ids is null or membership.user_id = any(channel.direct_group_ids))`.execute(this.db);
    return rows.map(({ memberId, id, direct, unread, sequence }): { memberId: string; update: ChatWorkspaceUpdate } => ({
      memberId, update: direct ? { directory: "state" } : { rooms: [{ id, unread, cursor: cursorOf(sequence) }] },
    }));
  }

  async workspaceUpdateMembers(scopes: { workspaceId?: string; channelId?: string; threadId?: string;
    messageId?: string; memberId?: string; excludedMemberId?: string; afterSequence?: string; throughSequence?: string;
    directory: boolean; moderation: boolean }[], members: string[]) {
    const { rows } = await sql<{ memberId: string; directory: boolean }>`
      select distinct member.user_id as "memberId", scope.directory
      from jsonb_to_recordset(${JSON.stringify(scopes)}::jsonb)
        as scope("workspaceId" uuid, "channelId" uuid, "threadId" uuid, "messageId" uuid, "memberId" text,
          "excludedMemberId" text, "afterSequence" bigint, "throughSequence" bigint, directory boolean, moderation boolean)
      left join channels channel on channel.id = scope."channelId"
      join workspace_members member on member.workspace_id = coalesce(scope."workspaceId", channel.workspace_id)
        and member.revoked_at is null and member.user_id = any(${members}::text[])
        and (scope."memberId" is null or scope."memberId" = member.user_id)
        and member.user_id is distinct from scope."excludedMemberId"
      left join channel_members membership on membership.channel_id = channel.id and membership.user_id = member.user_id
      left join thread_follows follow on follow.channel_id = channel.id and follow.thread_id = scope."threadId" and follow.user_id = member.user_id
      where (not scope.moderation or member.role in ('owner', 'admin'))
        and (scope."channelId" is null or (membership.user_id is not null
          and (channel.direct_user_low is null or member.user_id in (channel.direct_user_low, channel.direct_user_high))
          and (channel.direct_group_ids is null or member.user_id = any(channel.direct_group_ids))))
        and (
          scope.directory or scope."channelId" is null
          or (scope."threadId" <> channel.id and follow.following is distinct from false and (
            follow.following or exists (
              select 1 from messages own where own.channel_id = channel.id and own.author_id = member.user_id
                and (own.id = scope."threadId" or (own.thread_id = scope."threadId"
                  and (own.deleted_at is null or own.id = scope."messageId")))
            )
          ) and (scope."afterSequence" is null or exists (
            select 1 from messages reply where reply.channel_id = channel.id and reply.thread_id = scope."threadId"
              and reply.sequence > scope."afterSequence" and reply.sequence <= scope."throughSequence"
              and reply.author_id is distinct from member.user_id and reply.deleted_at is null
          )))
          or exists (
            select 1 from message_mention_recipients mention join messages message
              on message.channel_id = mention.channel_id and message.id = mention.message_id
            where mention.channel_id = channel.id and mention.user_id = member.user_id and mention.active
              and (message.id = scope."messageId"
                or (scope."messageId" is null and coalesce(message.thread_id, channel.id) = scope."threadId"))
              and (scope."afterSequence" is null or (not mention.activity_read and not mention.unread_edit
                and message.sequence > scope."afterSequence" and message.sequence <= scope."throughSequence"
                and message.author_id is distinct from member.user_id and message.deleted_at is null))
          )
          or exists (
            select 1 from agent_handoffs handoff join messages message
              on message.channel_id = handoff.channel_id and message.id = handoff.message_id
            where handoff.channel_id = channel.id and handoff.recipient_id = member.user_id
              and (handoff.message_id = scope."messageId" or (scope."messageId" is null and handoff.thread_id = scope."threadId"))
              and (scope."afterSequence" is null or (not handoff.activity_read and message.sequence > scope."afterSequence"
                and message.sequence <= scope."throughSequence" and message.deleted_at is null))
          )
        )`.execute(this.db);
    return rows.map(({ memberId, directory }): { memberId: string; update: ChatWorkspaceUpdate } => ({
      memberId, update: directory ? { directory: "full", activity: true } : { activity: true },
    }));
  }

  private async listDirectMessageDirectory(database: Database, userId: string) {
    const channels = await this.visibleChannels(database, userId).where(isDirectChannel)
      .innerJoinLateral((join) => join.selectFrom("messages as recent").select(["recent.created_at", "recent.id"])
        .whereRef("recent.channel_id", "=", "channel.id").where("recent.deleted_at", "is", null)
        .orderBy("recent.sequence", "desc").limit(1).as("recent"), (join) => join.onTrue())
      .leftJoinLateral((join) => join.selectFrom("messages as root").select(["root.body", "root.created_at"])
        .whereRef("root.channel_id", "=", "channel.id").where("root.thread_id", "is", null).where("root.deleted_at", "is", null)
        .orderBy("root.sequence", "desc").limit(1).as("preview"), (join) => join.onTrue())
      .select(["preview.body as direct_latest_body", "preview.created_at as direct_latest_created_at"])
      .select(unreadConversation(userId).as("direct_unread"))
      .select(sql<boolean>`membership.dm_closed_through is not null and not exists (
        select 1 from messages as incoming where incoming.channel_id = channel.id
          and incoming.sequence > membership.dm_closed_through
      )`.as("direct_sidebar_closed"))
      .orderBy("recent.created_at", "desc").orderBy("recent.id", "desc").execute();
    return channels.map(channelOf);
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
          join joined_channel_access as access on access.joined_channel_id = joined.id and access.user_id = ${userId}
          where joined.group_id = g.id
        ) as rooms order by rooms.name, rooms.key
      )`.as("channels"));
    if (groupId) groups = groups.where("g.id", "=", groupId);
    return groups.orderBy("g.sidebar_position").orderBy("g.id");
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
      const workspace = await workspaceForRole(transaction, userId, "member", { lock: true, allowDemo: true });
      if (!canCreateChannel(workspace.role, workspace.channel_creation_policy, workspace.community_mode)) {
        throw new RequestError(403, "Your workspace role cannot create channel groups.");
      }
      const { position } = await transaction.selectFrom("channel_groups")
        .where("workspace_id", "=", workspace.id)
        .select(sql<number>`coalesce(max(sidebar_position), 0) + 1`.as("position")).executeTakeFirstOrThrow();
      const group = await transaction.insertInto("channel_groups")
        .values({ workspace_id: workspace.id, creator_id: userId, name, sidebar_position: position })
        .returning(["id", "name"]).executeTakeFirstOrThrow();
      return { ...group, canManage: true, channels: [] };
    }).catch(handleGroupNameConflict);
  }

  async reorderChannelGroups(userId: string, input: ReorderChannelGroupsInput): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const workspace = await workspaceForRole(transaction, userId, "admin", { lock: true, allowDemo: true });
      const groups = await transaction.selectFrom("channel_groups").select("id")
        .where("workspace_id", "=", workspace.id).orderBy("sidebar_position").orderBy("id").execute();
      const current = groups.map(({ id }) => id);
      const expected = input.expectedGroupIds.map((id) => id.toLowerCase());
      if (!isDeepStrictEqual(current, expected)) {
        throw new RequestError(409, "The group order changed. Try moving the group again.");
      }
      const next = input.groupIds.map((id) => id.toLowerCase());
      const requested = new Set(next);
      if (next.length !== current.length || requested.size !== current.length || !current.every((id) => requested.has(id))) {
        throw new RequestError(400, "Include each workspace channel group exactly once.");
      }
      if (isDeepStrictEqual(current, next)) return;

      // Update only changed rows; the existing directory trigger refreshes all workspace clients.
      await sql`update channel_groups as g set sidebar_position = ordered.position::integer
        from unnest(${next}::uuid[]) with ordinality as ordered(id, position)
        where g.workspace_id = ${workspace.id} and g.id = ordered.id
          and g.sidebar_position is distinct from ordered.position::integer`.execute(transaction);
    });
  }

  async renameChannelGroup(userId: string, groupId: string, name: string): Promise<WorkspaceChannelGroup> {
    return this.db.transaction().execute(async (transaction) => {
      const workspace = await workspaceForRole(transaction, userId, "member", { lock: true, allowDemo: true });
      await this.requireGroupManager(transaction, userId, workspace, groupId);
      await transaction.updateTable("channel_groups").set({ name }).where("id", "=", groupId).execute();
      return this.channelGroups(transaction, userId, workspace, groupId).executeTakeFirstOrThrow();
    }).catch(handleGroupNameConflict);
  }

  async deleteChannelGroup(userId: string, groupId: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const workspace = await workspaceForRole(transaction, userId, "member", { lock: true, allowDemo: true });
      await this.requireGroupManager(transaction, userId, workspace, groupId);
      await transaction.deleteFrom("channel_groups").where("id", "=", groupId).execute();
    });
  }

  async setChannelGroupAssignment(userId: string, groupId: string, channelKey: string, assigned: boolean): Promise<void> {
    const local = channelKey.startsWith("channel:");
    const id = channelKey.slice(channelKey.indexOf(":") + 1);
    await this.db.transaction().execute(async (transaction) => {
      const workspace = await workspaceForRole(transaction, userId, "member", { lock: true, allowDemo: true });
      await this.requireGroupManager(transaction, userId, workspace, groupId);
      const room = local
        ? await this.visibleChannels(transaction, userId).clearSelect().select("channel.group_id")
          .where("workspace.id", "=", workspace.id).where("channel.id", "=", id)
          .where(isRoomChannel).where("channel.archived_at", "is", null).executeTakeFirst()
        : await this.visibleJoinedChannels(transaction, userId).select("joined.group_id")
          .where("joined.id", "=", id).where("joined.workspace_id", "=", workspace.id).forUpdate("joined").executeTakeFirst();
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
      // Workspace changes and conversation creation share the lock before any channel locks.
      const workspace = await workspaceForRole(transaction, userId, "member", { lock: true, allowDemo: true });
      const workspaceId = workspace.id;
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
      if (restrictsCommunityMember(workspace.community_mode, workspace.role) && !await this.startedCommunityDirectMessage(transaction, channel?.id)) {
        throw new RequestError(403, "Only staff can start a direct message in this community.");
      }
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

  private async startedCommunityDirectMessage(database: Database, channelId: string | undefined) {
    return channelId !== undefined && Boolean(await database.selectFrom("messages").select("id")
      .where("channel_id", "=", channelId).limit(1).executeTakeFirst());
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
    database: Database, userId: string, channel: { id: string; workspace_id: string; community_mode: boolean; workspace_role: WorkspaceRole },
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
    const agents = await this.builtInAgentChannel(database, channel.id).select(["agent.id", "agent.name"])
      .$if(!restrictsCommunityMember(channel.community_mode, channel.workspace_role), (query) => query
        .unionAll(this.externalAgentChannel(database, channel.id).select(["agents.id", "agents.name"])))
      .orderBy("name").orderBy("id").execute();
    return { users, channels, roleAudiences, agents };
  }

  async messageReferenceChoices(userId: string, channelId: string): Promise<MessageReferenceChoices> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, userId, channelId);
      const { users, channels, roleAudiences, agents } = await this.referenceChoices(transaction, userId, channel);
      const restrictMentions = restrictsCommunityMember(channel.community_mode, channel.workspace_role);
      const roles = restrictMentions ? []
        : [...roleAudiences.values()].map(({ id, name, handle, recipients }) => ({ id, name, handle, memberCount: recipients.length }));
      return { users, channels, ...(roles.length && { roles }), ...(agents.length && { agents }) };
    });
  }

  async createChannel(userId: string, { groupId, ...input }: CreateChannelInput & { description: string }): Promise<ChatChannel> {
    return this.db.transaction().execute(async (transaction) => {
      const workspace = await workspaceForRole(transaction, userId, "member", { lock: true, allowDemo: true });
      if (!canCreateChannel(workspace.role, workspace.channel_creation_policy, workspace.community_mode)) {
        throw new RequestError(403, "Your workspace role cannot create channels.");
      }
      if (groupId) await this.requireGroupManager(transaction, userId, workspace, groupId);
      const channel = await transaction.insertInto("channels").values({ workspace_id: workspace.id, ...input, group_id: groupId ?? null })
        .onConflict((conflict) => conflict.columns(["workspace_id", "name"]).doNothing())
        .returning(["id", "name", "description", "visibility", "kind", "posting_policy"]).executeTakeFirst();
      if (!channel) throw new RequestError(409, "That channel name is already in use.");
      await transaction.insertInto("channel_members").values({ channel_id: channel.id, user_id: userId, role: "owner" }).execute();
      if (channel.visibility === "workspace") {
        await transaction.insertInto("channel_members").columns(["channel_id", "user_id"]).expression(
          transaction.selectFrom("workspace_members")
            .select([sql<string>`${channel.id}::uuid`.as("channel_id"), "user_id"])
            .where("workspace_id", "=", workspace.id).where("user_id", "!=", userId).where("revoked_at", "is", null),
        ).execute();
      }
      return channelOf({ ...channel, role: "owner", workspace_role: workspace.role, community_mode: workspace.community_mode });
    });
  }

  async updateChannel(userId: string, channelId: string, { name, description, postingPolicy }: ChannelSettingsInput): Promise<ChatChannel> {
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
        const posting_policy = postingPolicy ?? channel.posting_policy;
        const detailsChanged = channel.name !== name || channel.description !== description;
        if (!detailsChanged && posting_policy === channel.posting_policy) return channelOf(channel);
        if (detailsChanged) {
          const proposed = await transaction.selectFrom("federation_relationships").select("id")
            .where("channel_id", "=", channelId).where("state", "=", "pending")
            .where("expires_at", ">", sql<Date>`clock_timestamp()`).executeTakeFirst();
          if (proposed) throw new RequestError(409, "Withdraw the federation proposal before changing the channel name or description.");
        }

        const changes = { name, description, posting_policy };
        await transaction.updateTable("channels").set(changes).where("id", "=", channelId).execute();
        await this.recordChannelUpdate(transaction, channelId);
        return channelOf({ ...channel, ...changes });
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
        await this.endManagedShares(transaction, channelId, userId);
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

      await this.endManagedShares(transaction, channelId, userId);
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
      // Remove run references to replies before the channel cascades to its messages.
      await transaction.deleteFrom("built_in_agent_runs").where("channel_id", "=", channelId).execute();
      await transaction.deleteFrom("channels").where("id", "=", channelId).execute();
    });
  }

  private async endManagedShares(database: Database, channelId: string, userId: string): Promise<void> {
    await sql`with ended as (
      update federation_relationships set state = 'disconnected', closed_by = ${userId}, closed_at = clock_timestamp()
      where channel_id = ${channelId} and state in ('pending','active') returning id
    ), removed as (
      update federation_participants p set state = 'removed', removed_by = ${userId}, removed_at = clock_timestamp()
      from ended e where p.relationship_id = e.id and p.state in ('invited','active')
    ) insert into federation_control_outbox (relationship_id, kind) select id, 'disconnect' from ended`.execute(database);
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
    if (share || await this.hasManagedShare(database, channelId)) {
      throw new RequestError(409, "Disconnect channel sharing and cancel outstanding share invitations before inviting guests.");
    }
  }

  async createChannelGuestInvitation(userId: string, channelId: string, email: string) {
    return this.db.transaction().execute(async (transaction) => {
      const workspace = await workspaceForRole(transaction, userId, "member", { lock: true });
      if (workspace.community_mode) throw new RequestError(403, "Guest invitations are unavailable in this community.");
      const channel = await this.lockGuestManager(transaction, userId, channelId);
      requireWritableChannel(channel);
      if (channel.kind === "forum") throw new RequestError(422, "Guest invitations are unavailable in forum channels.");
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
      const state = await signInState(transaction, invite.workspace_id);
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

  async requireGuestSignupVerification(token: string) {
    if (!guestVerificationPattern.test(token)) throw invitationUnavailable();
    const invite = await activeGuestInvitation(this.db, token, true);
    if (!invite) throw invitationUnavailable();
    await ensureSignupMethod(this.db, invite.workspace_id);
    return { id: invite.id, email: invite.email };
  }

  async finishGuestSignup(token: string, input: WorkspaceAccount) {
    await this.acceptGuestInvitation(token, input, true);
    return { email: input.email };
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
      await ensureSignupMethod(transaction, invite.workspace_id, "providerId" in identity ? identity : undefined);
      const userId = await createWorkspaceAccount(transaction, identity, true);
      if (!userId) throw invitationUnavailable();
      await transaction.insertInto("guest_channel_access").values({ user_id: userId, channel_id: invite.channelId,
        joined_sequence: invite.event_sequence, read_through: invite.event_sequence }).execute();
      await transaction.updateTable("channel_guest_invites").set({ accepted_by: userId, secret_digest: null, verification_digest: null })
        .where("id", "=", invite.id).execute();
      return userId;
    });
  }

  private hasManagedShare(database: Database, channelId: string) {
    return database.selectFrom("federation_relationships").select("id").where("channel_id", "=", channelId)
      .where(({ or, and, eb }) => or([eb("state", "=", "active"),
        and([eb("state", "=", "pending"), eb("expires_at", ">", sql<Date>`clock_timestamp()`)])])).executeTakeFirst();
  }

  async getChannelShare(userId: string, channelId: string): Promise<FederationShare | null> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, userId, channelId);
      this.requireShareOwner(channel);
      const share = await transaction.selectFrom("channel_shares").select(["id", "expires_at", "peer_name"])
        .where("channel_id", "=", channelId).where("managed", "=", false).where("revoked_at", "is", null)
        .where((filter) => filter.or([filter("peer_id", "is not", null), filter("expires_at", ">", sql<Date>`clock_timestamp()`)]))
        .executeTakeFirst();
      return share ? shareOf(share) : null;
    });
  }

  async createChannelShare(userId: string, channelId: string): Promise<{ share: FederationShare; token: string }> {
    const token = randomBytes(32).toString("base64url");
    return this.db.transaction().execute(async (transaction) => {
      const channel = await this.lockShareOwner(transaction, userId, channelId);
      if (channel.community_mode) throw new RequestError(403, "Federation is unavailable in this community.");
      if (channel.kind === "forum") throw new RequestError(422, "Sharing is unavailable in forum channels.");
      if (await this.hasManagedShare(transaction, channelId)) throw new RequestError(409, "This channel already has a federation proposal or share.");
      if (await transaction.selectFrom("guest_channel_access").select("user_id").where("channel_id", "=", channelId)
        .where("revoked_at", "is", null).executeTakeFirst()
        || await activeGuestInvites(transaction).select("invite.id").where("invite.channel_id", "=", channelId).executeTakeFirst()) {
        throw new RequestError(409, "Remove channel guests and pending guest invitations before sharing.");
      }
      await transaction.updateTable("channel_shares")
        .set({ invite_digest: null, revoked_at: sql<Date>`clock_timestamp()` })
        .where("channel_id", "=", channelId).where("managed", "=", false).where("revoked_at", "is", null).where("peer_id", "is", null)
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
        .where("channel_id", "=", channelId).where("managed", "=", false).where("revoked_at", "is", null)
        .returning(["id", "peer_id"]).executeTakeFirst();
      if (share?.peer_id) await this.recordShareUpdate(transaction, channelId, share.id);
    });
  }

  private requireShareOwner(channel: ChannelRecord): void {
    if (channel.is_direct || channel.workspace_role !== "owner") {
      throw new RequestError(403, "Only workspace owners who belong to this channel can share it.");
    }
  }

  private async lockShareOwner(database: Database, userId: string, channelId: string) {
    const channel = await this.memberChannel(database, userId, channelId);
    this.requireShareOwner(channel);
    await database.selectFrom("workspaces").select("id").where("id", "=", channel.workspace_id).forShare().executeTakeFirstOrThrow();
    const locked = await this.lockChannel(database, channelId);
    // Both workspace demotion and channel removal can change sharing authority while we wait.
    const current = await this.memberChannel(database, userId, channel.id);
    this.requireShareOwner(current);
    requireWritableChannel(locked);
    return current;
  }

  async acceptChannelShare(input: ShareClaim) {
    const inviteDigest = digestSecret(input.token);
    const accessDigest = digestSecret(input.accessToken);
    return this.db.transaction().execute(async (transaction) => {
      // Look up the opaque invitation before trying to acquire any channel lock.
      const invitation = await transaction.selectFrom("channel_shares").select("channel_id")
        .where("managed", "=", false).where("invite_digest", "=", inviteDigest).executeTakeFirst();
      if (!invitation) throw unavailable();
      await this.lockChannel(transaction, invitation.channel_id);
      const grant = await transaction.selectFrom("channel_shares as share")
        .innerJoin("channels as channel", "channel.id", "share.channel_id")
        .innerJoin("workspaces as workspace", "workspace.id", "channel.workspace_id")
        .select(["share.id", "share.peer_id", "share.peer_name", "share.access_digest",
          "channel.id as channel_id", "channel.name", "channel.description", "channel.event_sequence",
          "workspace.name as workspace_name", "workspace.installation_id"])
        .where("share.managed", "=", false).where("share.channel_id", "=", invitation.channel_id).where("share.invite_digest", "=", inviteDigest)
        .where(isRoomChannel)
        .where("share.revoked_at", "is", null).where("share.expires_at", ">", sql<Date>`clock_timestamp()`)
        .where("workspace.community_mode", "=", false)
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

  private shareDetails(database: Database) {
    return database.selectFrom("channel_shares as share")
      .innerJoin("channels as channel", "channel.id", "share.channel_id")
      .innerJoin("workspaces as workspace", "workspace.id", "channel.workspace_id")
      .select(["share.id", "share.channel_id", "share.peer_id", "share.peer_name", "share.start_sequence",
        "channel.name", "channel.description", "channel.posting_policy", "channel.workspace_id", "workspace.name as workspace_name", "workspace.installation_id"])
      .where(isRoomChannel).where("channel.archived_at", "is", null).where("share.revoked_at", "is", null)
      .where("workspace.community_mode", "=", false);
  }

  private async sharedChannel(database: Database, channelId: string, accessDigest: string, lock = false): Promise<SharedGrant> {
    const query = this.shareDetails(database).where("share.managed", "=", false)
      .where("share.channel_id", "=", channelId).where("share.access_digest", "=", accessDigest);
    const grant = await (lock ? query.forShare("share") : query).executeTakeFirst();
    if (!grant || grant.peer_id === null || grant.peer_name === null || grant.start_sequence === null) throw unavailable();
    return { ...grant, peer_id: grant.peer_id, peer_name: grant.peer_name, start_sequence: grant.start_sequence };
  }

  private async managedShare(database: Database, relationshipId: string, reader: ManagedReader, write = false): Promise<SharedGrant & { participant: GrantParticipant }> {
    const ended = () => new ManagedFederationError(404, "The channel is no longer shared.", "federation_share_ended");
    // Approval, disconnect, participant removal and data operations serialize on the host channel.
    const relationship = await database.selectFrom("federation_relationships").select(["channel_id", "peer_origin"])
      .where("id", "=", relationshipId).where("side", "=", "host").where("peer_installation_id", "=", reader.peer.id).executeTakeFirst();
    if (!relationship) throw unavailable();
    requireFederationPeerOrigin(relationship.peer_origin, reader.peer.origin);
    if (!relationship.channel_id) throw ended();
    const channel = database.selectFrom("channels").select("archived_at").where("id", "=", relationship.channel_id);
    const locked = await (write ? channel.forUpdate() : channel.forShare()).executeTakeFirst();
    if (!locked || locked.archived_at) throw ended();
    const grant = await this.shareDetails(database)
      .innerJoin("federation_relationships as relation", "relation.id", "share.id")
      .where("relation.side", "=", "host").where("relation.state", "=", "active")
      .whereRef("relation.channel_id", "=", "share.channel_id").whereRef("relation.workspace_id", "=", "channel.workspace_id")
      .where("relation.peer_installation_id", "=", reader.peer.id).where("share.peer_id", "=", reader.peer.id)
      .where("relation.peer_origin", "=", reader.peer.origin)
      .where("share.managed", "=", true).where("share.id", "=", relationshipId).executeTakeFirst();
    if (!grant || grant.start_sequence === null || grant.peer_name === null) throw ended();
    const participant = await database.selectFrom("federation_participants").select(["id", "subject_id", "name"])
      .where("id", "=", reader.grantId).where("relationship_id", "=", relationshipId)
      .where("side", "=", "partner").where("state", "=", "active").executeTakeFirst();
    if (!participant) throw new ManagedFederationError(404, "Access ended.", "federation_access_ended");
    return { ...grant, peer_id: reader.peer.id, peer_name: grant.peer_name, start_sequence: grant.start_sequence,
      participant: { id: participant.id, author: { id: participant.subject_id, name: participant.name } } };
  }

  private async partnerRoster(database: Database, relationshipId: string, peerId: string, peerName: string) {
    const people = await database.selectFrom("federation_participants").select(["subject_id", "name"])
      .where("relationship_id", "=", relationshipId).where("side", "=", "partner").where("state", "=", "active")
      .orderBy("name").orderBy("subject_id").execute();
    return people.map(({ subject_id, name }) => ({ id: `${peerId}:${subject_id}`, name, workspaceName: peerName, role: "member" as const }));
  }

  async readSharedChannel(id: string, credential: string | ManagedReader) {
    return this.db.transaction().execute(async (transaction) => {
      const grant = typeof credential === "string" ? await this.sharedChannel(transaction, id, digestSecret(credential), true)
        : await this.managedShare(transaction, id, credential);
      const channelId = grant.channel_id;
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
      let people: ChannelPeople["people"] | undefined;
      if (grant.participant) {
        const members = await this.activeChannelMembers(transaction, { id: channelId, workspace_id: grant.workspace_id })
          .select(["person.id", "person.name"]).orderBy("person.name").orderBy("person.id").execute();
        people = [...members.map(({ id, name }) => ({ id: `${grant.installation_id}:${id}`, name, role: "member" as const,
          workspaceName: grant.workspace_name })), ...await this.partnerRoster(transaction, grant.id, grant.peer_id, grant.peer_name)];
      }
      return { channel: { id: channelId, name: grant.name, description: grant.description, canPost: grant.posting_policy === "everyone" }, workspaceName: grant.workspace_name,
        messages, ...(people && { people }) };
    });
  }

  async postSharedMessage(channelId: string, accessToken: string, input: FederatedPost): Promise<ChatMessage> {
    const accessDigest = digestSecret(accessToken);
    return this.db.transaction().execute(async (transaction) => {
      await this.sharedChannel(transaction, channelId, accessDigest);
      await this.lockChannel(transaction, channelId);
      const grant = await this.sharedChannel(transaction, channelId, accessDigest);
      return this.insertSharedMessage(transaction, grant, input);
    });
  }

  async postManagedMessage(relationshipId: string, reader: ManagedReader, input: SendMessageInput): Promise<ChatMessage> {
    return this.db.transaction().execute(async (transaction) => {
      const grant = await this.managedShare(transaction, relationshipId, reader, true);
      return this.insertSharedMessage(transaction, grant, { ...input, author: grant.participant.author });
    });
  }

  private async insertSharedMessage(transaction: Database, grant: SharedGrant, input: FederatedPost): Promise<ChatMessage> {
    const channelId = grant.channel_id;
    const existing = await transaction.selectFrom("messages").selectAll()
      .where("channel_id", "=", channelId).where("channel_share_id", "=", grant.id)
      .where("federation_grant_id", grant.participant ? "=" : "is", grant.participant?.id ?? null)
      .where("federated_author_id", "=", input.author.id).where("idempotency_key", "=", input.idempotencyKey).executeTakeFirst();
    if (existing) {
      if (existing.body !== input.body || existing.thread_id !== input.threadId) {
        throw new RequestError(409, "This send ID is already associated with another message.");
      }
      return messageOf(existing, federatedAuthor(grant.peer_id, grant.peer_name,
        { id: input.author.id, name: existing.federated_author_name ?? input.author.name }));
    }
    if (input.threadId === null && grant.posting_policy === "moderators") {
      throw new ManagedFederationError(403, channelPostingRestricted, "federation_channel_posting_restricted");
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
      channel_id: channelId, channel_share_id: grant.id, federation_grant_id: grant.participant?.id ?? null, federated_author_id: input.author.id, federated_author_name: input.author.name,
      body: input.body, idempotency_key: input.idempotencyKey, thread_id: input.threadId, sequence,
    }).returningAll().executeTakeFirstOrThrow();
    await this.recordPost(transaction, channelId, sequence, message.id);
    return messageOf(message, federatedAuthor(grant.peer_id, grant.peer_name, input.author));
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
      const managed = await transaction.selectFrom("federation_relationships").select(["id", "peer_installation_id", "peer_name"])
        .where("channel_id", "=", channel.id).where("side", "=", "host").where("state", "=", "active").executeTakeFirst();
      const partners = managed ? await this.partnerRoster(transaction, managed.id, managed.peer_installation_id, managed.peer_name) : [];
      return { people: [
        ...members.map(({ id, name, avatar_id, role }) => ({ ...chatPerson(id, name, avatar_id), role })),
        ...partners,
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
      if (await this.hasManagedShare(transaction, channelId)) {
        throw new RequestError(409, "Manage this channel’s participants in Workspace settings → Federation.");
      }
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
      const agentIds = removed.map(({ agent_id }) => agent_id);
      await database.updateTable("built_in_agent_settings")
        .set({ listen_subscriptions: sql<BuiltInAgentRecord["listen_subscriptions"]>`listen_subscriptions - ${channelId}::text` })
        .where("agent_id", "in", agentIds).where(sql<boolean>`listen_subscriptions ? ${channelId}::text`).execute();
      await database.updateTable("agents").set({ secret_digest: null, revoked_at: sql<Date>`clock_timestamp()` })
        .where("id", "in", agentIds).where("revoked_at", "is", null)
        .where("public_channel_workspace_id", "is", null)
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

  private activityThreadRoots(database: Database, userId: string) {
    const visible = this.visibleChannelMemberships(database).where("membership.user_id", "=", userId).select("channel.id");
    const explicit = database.selectFrom("thread_follows").select(["channel_id", "thread_id"])
      .where("user_id", "=", userId).where("following", "=", true).where("channel_id", "in", visible);
    const authored = database.selectFrom("messages as own").select("own.channel_id")
      .select(sql<string>`coalesce(own.thread_id, own.id)`.as("thread_id"))
      .where("own.author_id", "=", userId).where("own.channel_id", "in", visible)
      .where(({ or, eb }) => or([eb("own.thread_id", "is", null), eb("own.deleted_at", "is", null)]));
    // Start from this member's authored messages and explicit follows, then look up candidate roots.
    return database.selectFrom(authored.union(explicit).as("candidate"))
      .innerJoin("messages as root", (join) => join.onRef("root.channel_id", "=", "candidate.channel_id")
        .onRef("root.id", "=", "candidate.thread_id"))
      .leftJoin("thread_follows as follow", (join) => join.onRef("follow.channel_id", "=", "root.channel_id")
        .onRef("follow.thread_id", "=", "root.id").on("follow.user_id", "=", userId))
      .leftJoin("read_positions as position", (join) => join.onRef("position.channel_id", "=", "root.channel_id")
        .onRef("position.topic_id", "=", "root.id").on("position.user_id", "=", userId))
      .where("root.thread_id", "is", null).where("follow.following", "is distinct from", false);
  }

  private unreadActivityReplies(database: Database, userId: string) {
    return database.selectFrom("messages as unread")
      .where("unread.channel_id", "=", sql<string>`root.channel_id`).where("unread.thread_id", "=", sql<string>`root.id`)
      .where("unread.sequence", ">", sql<string>`coalesce(position.through_sequence, 0)`)
      .where("unread.author_id", "is distinct from", userId).where("unread.deleted_at", "is", null);
  }

  private async threadActivity(database: Database, userId: string): Promise<ThreadActivityEntry[]> {
    const visible = this.visibleChannelLabels(database, userId);
    const followed = this.activityThreadRoots(database, userId)
      .innerJoin(visible.as("activity_channel"), "activity_channel.id", "root.channel_id")
      // This live reply also establishes visibility for a deleted root.
      .innerJoinLateral((query) => query.selectFrom("messages as reply").select("reply.id")
        .whereRef("reply.channel_id", "=", "root.channel_id").whereRef("reply.thread_id", "=", "root.id")
        .where("reply.deleted_at", "is", null)
        .orderBy("reply.sequence", "desc").limit(1).as("latest"), (join) => join.onTrue())
      .leftJoinLateral(() => this.unreadActivityReplies(database, userId)
        .select(["unread.id", sql<string>`count(*) over ()`.as("count")])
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
      .select(unreadActivityMention.as("unread"))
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
      .select(unreadActivityHandoff.as("unread"))
      .orderBy("messages.created_at", "desc").orderBy("messages.id").execute();
    return rows.map((row) => ({
      handoffId: row.handoff_id, threadId: row.handoff_thread_id, channelId: row.channel_id, channelName: row.channel_name,
      author: savedAuthor(row), summary: activityPreview(row.summary, 160), createdAt: row.created_at.toISOString(),
      state: handoffState(row), unread: row.unread,
    }));
  }

  private readActivity<Result>(read: (database: Database) => Promise<Result>): Promise<Result> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      // Compiling these short lookup queries can dominate execution for a busy inbox.
      await sql`set local jit = off`.execute(transaction);
      return read(transaction);
    });
  }

  async activity(userId: string): Promise<{ threads: ThreadActivityEntry[]; mentions: MentionActivityEntry[]; handoffs: HandoffActivityEntry[] }> {
    return this.readActivity(async (database) => ({
      threads: await this.threadActivity(database, userId),
      mentions: await this.mentionActivity(database, userId),
      handoffs: await this.handoffActivity(database, userId),
    }));
  }

  async activityCounts(userId: string): Promise<Pick<ChatActivitySummary, "unreadCount" | "openModerationReports">> {
    return this.readActivity(async (database) => {
      const visible = this.visibleChannelMemberships(database).where("membership.user_id", "=", userId).select("channel.id");
      const threads = this.activityThreadRoots(database, userId)
        .where(({ exists }) => exists(this.unreadActivityReplies(database, userId).select("unread.id")))
        .select(({ fn }) => fn.countAll<string>().as("count"));
      const mentions = database.selectFrom("message_mention_recipients as mention")
        .innerJoin("messages", (join) => join.onRef("messages.channel_id", "=", "mention.channel_id")
          .onRef("messages.id", "=", "mention.message_id"))
        .leftJoin("read_positions as position", (join) => join.onRef("position.channel_id", "=", "messages.channel_id")
          .onRef("position.topic_id", "=", sql<string>`coalesce(messages.thread_id, messages.channel_id)`)
          .on("position.user_id", "=", userId))
        .where("mention.user_id", "=", userId).where("mention.active", "=", true)
        .where("messages.author_id", "!=", userId).where("messages.deleted_at", "is", null)
        .where("mention.channel_id", "in", visible).where(unreadActivityMention)
        .select(({ fn }) => fn.countAll<string>().as("count"));
      const handoffs = database.selectFrom("agent_handoffs as handoff")
        .innerJoin("messages", (join) => join.onRef("messages.channel_id", "=", "handoff.channel_id")
          .onRef("messages.id", "=", "handoff.message_id").onRef("messages.thread_id", "=", "handoff.thread_id"))
        .leftJoin("read_positions as position", (join) => join.onRef("position.channel_id", "=", "handoff.channel_id")
          .onRef("position.topic_id", "=", "handoff.thread_id").on("position.user_id", "=", userId))
        .where("handoff.recipient_id", "=", userId).where("messages.deleted_at", "is", null)
        .where("handoff.channel_id", "in", visible).where(unreadActivityHandoff)
        .select(({ fn }) => fn.countAll<string>().as("count"));
      const counts = await database.selectNoFrom([threads.as("threads"), mentions.as("mentions"), handoffs.as("handoffs"),
        moderationStore.openReportCount(database, userId).as("openModerationReports")]).executeTakeFirstOrThrow();
      const unreadCount = cursorOf(counts.threads ?? "0") + cursorOf(counts.mentions ?? "0") + cursorOf(counts.handoffs ?? "0");
      return { unreadCount, ...(counts.openModerationReports !== null && { openModerationReports: counts.openModerationReports }) };
    });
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
    return pushStore.getPushPreferences(this.db, userId);
  }

  async setPushPreferences(userId: string, preferences: UpdateChatPushPreferences): Promise<void> {
    return pushStore.setPushPreferences(this.db, userId, preferences);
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

  async subscribePush(userId: string, subscription: ChatPushSubscription): Promise<void> {
    return pushStore.subscribePush(this.db, userId, subscription);
  }

  async unsubscribePush(userId: string, endpoint: string): Promise<void> {
    return pushStore.unsubscribePush(this.db, userId, endpoint);
  }

  async subscribeNativePush(userId: string, sessionId: string, subscription: ChatNativePushSubscription,
    relay?: pushStore.NativeRelayOrigins): Promise<void> {
    return pushStore.subscribeNativePush(this.db, userId, sessionId, subscription, relay);
  }

  async unsubscribeNativePush(userId: string, installationId: string): Promise<void> {
    return pushStore.unsubscribeNativePush(this.db, userId, installationId);
  }

  async readNativePushReferences(userId: string, references: string[]): Promise<string[]> {
    const visible = this.visibleChannelMemberships(this.db).where("membership.user_id", "=", userId).select("channel.id");
    const results = await this.db.selectFrom("workspace_push_relay_destinations as destination")
      .innerJoin("messages", (join) => join.onRef("messages.channel_id", "=", "destination.channel_id")
        .onRef("messages.id", "=", "destination.message_id"))
      .leftJoin("read_positions as position", (join) => join.onRef("position.channel_id", "=", "messages.channel_id")
        .onRef("position.topic_id", "=", sql<string>`coalesce(messages.thread_id, messages.channel_id)`)
        .on("position.user_id", "=", userId))
      .leftJoin("message_mention_recipients as mention", (join) => join.onRef("mention.channel_id", "=", "messages.channel_id")
        .onRef("mention.message_id", "=", "messages.id").on("mention.user_id", "=", userId).on("mention.active", "=", true))
      .where("destination.user_id", "=", userId).where("destination.reference", "in", references)
      .where("destination.expires_at", ">", sql<Date>`clock_timestamp()`).where("destination.channel_id", "in", visible)
      .where("messages.deleted_at", "is", null)
      .where(sql<boolean>`not coalesce(${unreadActivityMention}, messages.sequence > coalesce(position.through_sequence, 0))`)
      .select("destination.reference").orderBy("destination.reference").execute();
    return results.map(({ reference }) => reference);
  }

  async pruneNativePushDestinations(): Promise<void> {
    await this.db.deleteFrom("workspace_push_relay_destinations").where("expires_at", "<=", sql<Date>`clock_timestamp()`).execute();
  }

  async claimPush(): Promise<PushJob | undefined> {
    return pushStore.claimPush(this.db);
  }

  async authorizedPush(job: PushJob): Promise<AuthorizedPush | undefined> {
    return pushStore.authorizedPush(this.db, job);
  }

  async finishPush(job: PushJob, outcome: PushOutcome): Promise<void> {
    return pushStore.finishPush(this.db, job, outcome);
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

  private previewableMessage(database: Database, messageId: string) {
    return database.selectFrom("messages").select(["body", "edit_version", "link_preview_removed"]).where("id", "=", messageId)
      .where("deleted_at", "is", null).where("author_id", "is not", null).where("agent_id", "is", null)
      .where("slack_content", "is", null).where("is_handoff", "=", false).where("is_guest", "=", false);
  }

  async messagePreviewBody(userId: string, channelId: string, messageId: string, editVersion: number): Promise<string | null> {
    const channels = this.visibleChannels(this.db, userId).clearSelect().select("channel.id")
      .where("channel.id", "=", channelId);
    const message = await this.previewableMessage(this.db, messageId)
      .where("channel_id", "in", channels).where("edit_version", "=", editVersion).executeTakeFirst();
    if (!message) throw unavailable();
    return message.link_preview_removed ? null : message.body;
  }

  async removeMessageLinkPreview(userId: string, selectedChannelId: string, messageId: string, editVersion: number,
    hasPreviewLink: (body: string) => boolean): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const { channel_id: channelId } = await this.lockMemberChannel(transaction, userId, selectedChannelId);
      const message = await this.previewableMessage(transaction, messageId)
        .where("channel_id", "=", channelId).where("author_id", "=", userId).executeTakeFirst();
      if (!message) throw unavailable();
      if (message.edit_version !== editVersion) throw new RequestError(409, "This message has changed.");
      if (message.link_preview_removed) return;
      if (!hasPreviewLink(message.body)) throw unavailable();

      await transaction.updateTable("messages").set({ link_preview_removed: true })
        .where("channel_id", "=", channelId).where("id", "=", messageId).execute();
      const sequence = await this.nextSequence(transaction, channelId);
      await transaction.insertInto("channel_events").values({
        channel_id: channelId, sequence, kind: "message.updated", subject_id: messageId, viewer_id: null,
      }).execute();
    });
  }

  async snapshot(user: ChatUser, channelId?: string): Promise<ChatSnapshot> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const channel = await this.memberChannel(transaction, user.id, channelId);
      const messages = await selectMessages(transaction)
        .where("messages.channel_id", "=", channel.id).where(visibleMessage("messages")).orderBy("messages.sequence").execute();
      const positions = await transaction.selectFrom("read_positions").select(["topic_id", "through_sequence"])
        .where("channel_id", "=", channel.id).where("user_id", "=", user.id).execute();
      const followed = await followedThreads(transaction, user.id).where("root.channel_id", "=", channel.id)
        .select("root.id").orderBy("root.sequence").execute();
      return {
        user,
        workspace: workspaceOfChannel(channel),
        channel: channelOf(channel),
        messages: await this.projectChatMessages(transaction, channel, user.id, messages, true),
        readPositions: Object.fromEntries(positions.map((row) => [row.topic_id, cursorOf(row.through_sequence)])),
        followedThreadIds: followed.map((row) => row.id),
        cursor: cursorOf(channel.event_sequence),
      };
    });
  }

  private async projectChatMessages(database: Database, channel: Pick<ChannelRecord, "id" | "is_direct" | "shared_with">,
    userId: string, rows: AttributedMessage[], wholeChannel = false) {
    if (!rows.length) return [];
    const reactionRows = await selectReactions(database, channel.id, userId)
      .$if(!wholeChannel, (query) => query.where("reaction.message_id", "in", rows.map(({ id }) => id))).execute();
    const reactions = groupMessageRows(reactionRows);
    return (await this.projectChatMessageDetails(database, channel, rows, wholeChannel)).map((message, index) => {
      const messageReactions = !message.deleted && reactions.get(message.id)?.map(reactionOf);
      return forChatViewer(message, rows[index], userId, messageReactions || undefined);
    });
  }

  async listForumPosts(userId: string, channelId: string, options: ForumPostFilters): Promise<ForumPostPage> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (database) => {
      const channel = await this.memberChannel(database, userId, channelId);
      if (channel.kind !== "forum") throw unavailable();
      const rows = await selectForumPosts(database, channel.id, userId, options).execute();
      const page = rows.slice(0, forumPostPageSize);
      const messages = await this.projectChatMessages(database, channel, userId, page);
      return {
        posts: page.map((row, index) => ({
          title: row.forum_title, message: messages[index]!, lastActivityAt: row.activity_at.toISOString(),
          replyCount: row.reply_count, unread: row.unread,
        })),
        ...(rows.length > forumPostPageSize && { nextCursor: forumPostCursor(page.at(-1)!) }),
      };
    });
  }

  async listForumTags(userId: string, channelId: string): Promise<ForumTag[]> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (database) => {
      const channel = await this.memberChannel(database, userId, channelId);
      if (channel.kind !== "forum") throw unavailable();
      return selectForumTags(database, channel.id).execute();
    });
  }

  async saveForumTag(userId: string, channelId: string, name: string, tagId?: string): Promise<ForumTag> {
    try {
      return await this.db.transaction().execute(async (database) => {
        const channel = await this.lockMemberChannel(database, userId, channelId);
        if (channel.kind !== "forum") throw unavailable();
        if (!channel.canManageForum) throw new RequestError(403, "Only forum managers can manage tags.");
        if (tagId === undefined && (await selectForumTags(database, channelId).execute()).length >= forumChannelTagLimit) {
          throw new RequestError(422, `A forum can have up to ${forumChannelTagLimit} tags.`);
        }
        const tag = await (tagId === undefined
          ? database.insertInto("forum_tags").values({ channel_id: channelId, name }).returning(["id", "name"])
          : database.updateTable("forum_tags").set({ name }).where("channel_id", "=", channelId).where("id", "=", tagId)
            .returning(["id", "name"])).executeTakeFirst();
        if (!tag) throw unavailable();
        await this.recordChannelUpdate(database, channelId);
        return tag;
      });
    } catch (error) {
      if (error instanceof DatabaseError && error.code === "23505" && error.constraint === "forum_tag_name") {
        throw new RequestError(409, "This forum already has a tag with that name.");
      }
      throw error;
    }
  }

  async deleteForumTag(userId: string, channelId: string, tagId: string): Promise<void> {
    await this.db.transaction().execute(async (database) => {
      const channel = await this.lockMemberChannel(database, userId, channelId);
      if (channel.kind !== "forum") throw unavailable();
      if (!channel.canManageForum) throw new RequestError(403, "Only forum managers can manage tags.");
      const tag = await database.deleteFrom("forum_tags").where("channel_id", "=", channelId).where("id", "=", tagId)
        .returning("id").executeTakeFirst();
      if (!tag) throw unavailable();
      await this.recordChannelUpdate(database, channelId);
    });
  }

  async updateForumPost(userId: string, channelId: string, postId: string, input: UpdateForumPostInput): Promise<ChatMessage> {
    return this.db.transaction().execute(async (database) => {
      const channel = await this.lockMemberChannel(database, userId, channelId);
      if (channel.kind !== "forum") throw unavailable();
      const post = await selectMessages(database).where("messages.channel_id", "=", channelId).where("messages.id", "=", postId)
        .where("messages.forum_title", "is not", null).where("messages.deleted_at", "is", null)
        .$narrowType<{ forum_title: NotNull }>().executeTakeFirst();
      if (!post) throw unavailable();
      if (input.title !== undefined && post.author_id !== userId) throw new RequestError(403, "Only the author can edit this post's title.");
      if (!channel.canManageForum && (input.closed !== undefined || post.author_id !== userId)) {
        throw new RequestError(403, "Only forum managers can close or reopen posts. Authors can change their own post tags.");
      }
      const title = input.title === undefined ? post.forum_title : normalizeForumPostTitle(input.title);
      const changedTitle = title !== post.forum_title;
      if (changedTitle && input.expectedTitle !== post.forum_title) {
        throw new RequestError(409, "This post title has changed. Reopen the editor to see the latest title.");
      }
      const closed = input.closed ?? post.forum_closed;
      const changedStatus = closed !== post.forum_closed;
      let changedTags = false;
      if (input.tagIds) {
        const tagIds = normalizeForumTagIds(input.tagIds);
        const currentTags = await tagsForPosts(database, channelId, [postId]);
        changedTags = !isDeepStrictEqual(currentTags.map(({ id }) => id).sort(), tagIds);
        if (changedTags) {
          await resolveForumTags(database, channelId, tagIds);
          await database.deleteFrom("message_forum_tags").where("channel_id", "=", channelId).where("message_id", "=", postId).execute();
          await assignForumTags(database, channelId, postId, tagIds);
        }
      }
      if (changedStatus || changedTitle) {
        await database.updateTable("messages").set({ forum_closed: closed, forum_title: title,
          ...(changedTitle && { original_forum_title_digest: post.original_forum_title_digest ?? digestMessageText(post.forum_title) }),
        }).where("channel_id", "=", channelId).where("id", "=", postId).execute();
      }
      if (changedStatus || changedTags || changedTitle) {
        const sequence = await this.nextSequence(database, channelId);
        await database.insertInto("channel_events").values({
          channel_id: channelId, sequence, kind: "message.updated", subject_id: postId, viewer_id: null,
        }).execute();
      }
      const [message] = await this.projectChatMessages(database, { id: channelId }, userId, [{ ...post, forum_closed: closed, forum_title: title }]);
      return message!;
    });
  }

  private async projectChatMessageDetails(database: Database, channel: Pick<ChannelRecord, "id" | "is_direct" | "shared_with">,
    rows: AttributedMessage[], wholeChannel = false) {
    if (!rows.length) return [];
    const ids = rows.map(({ id }) => id);
    const attachmentRows = await this.publishedAttachments(database, channel.id)
      .$if(!wholeChannel, (query) => query.where("message_id", "in", ids)).execute();
    const referenceRows = await this.messageReferences(database, channel.id)
      .$if(!wholeChannel, (query) => query.where("message_id", "in", ids)).execute();
    const attachments = groupMessageRows(attachmentRows);
    const references = groupMessageRows(referenceRows);
    const forumPosts = rows.filter((row) => row.forum_title && !row.deleted_at).map(({ id }) => id);
    const tags = groupMessageRows(forumPosts.length ? await tagsForPosts(database, channel.id, forumPosts) : []);
    const messages = await projectMessages(database, channel.id, rows, !channel.is_direct && !channel.shared_with);
    return messages.map((message) => {
      if (message.deleted) return message;
      const details = withMessageDetails(message, (attachments.get(message.id) ?? []).map(attachmentOf),
        (references.get(message.id) ?? []).map(referenceOf));
      const forumTags = tags.get(message.id)?.map(({ id, name }) => ({ id, name }));
      return forumTags?.length ? { ...details, forumTags } : details;
    });
  }

  private async historyState(database: Database, user: ChatUser, channel: Awaited<ReturnType<ChatStore["memberChannel"]>>) {
    const position = await database.selectFrom("read_positions").select("through_sequence").where("channel_id", "=", channel.id)
      .where("topic_id", "=", channel.id).where("user_id", "=", user.id).executeTakeFirst();
    return { user, workspace: workspaceOfChannel(channel), channel: channelOf(channel), cursor: cursorOf(channel.event_sequence),
      profileVersion: channel.profile_version, readThrough: position ? cursorOf(position.through_sequence) : 0 };
  }

  private async historyTarget(database: Database, channelId: string, { kind, id }: { kind: ChannelLinkKind; id: string }) {
    let query = database.selectFrom("messages").select(["id", "thread_id", "sequence"])
      .where("messages.channel_id", "=", channelId).where(visibleMessage("messages"));
    if (kind === "handoffs") {
      query = query.where("id", "=", database.selectFrom("agent_handoffs").select("message_id")
        .where("channel_id", "=", channelId).where("id", "=", id));
    } else {
      query = query.where("id", "=", id);
      if (kind === "threads") query = query.where("thread_id", "is", null);
    }
    const target = await query.executeTakeFirst();
    if (!target) throw unavailable();
    return target;
  }

  private async readThreadHistory(database: Database, userId: string, channel: ChannelRecord & { event_sequence: string },
    root: AttributedMessage, bounds: HistoryBounds & { around?: string }): Promise<ChatThreadHistory> {
    const { rows, ...page } = await selectHistoryPage(database, channel.id, root.id, bounds);
    const [parent, ...messages] = await this.projectChatMessages(database, channel, userId, [root, ...rows]);
    const summaries = await this.threadSummaries.read(database, channel.id, userId, [root.id]);
    return { cursor: cursorOf(channel.event_sequence), root: parent, page: { ...page, messages }, summary: summaries[root.id] };
  }

  async chatHistory(user: ChatUser, channelId: string, bounds: HistoryBounds, target?: { kind: ChannelLinkKind; id: string }): Promise<ChatHistory> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (database) => {
      const channel = await this.memberChannel(database, user.id, channelId);
      const anchor = target && await this.historyTarget(database, channel.id, target);
      const root = anchor?.thread_id ? await this.historyTarget(database, channel.id, { kind: "threads", id: anchor.thread_id }) : anchor;
      const { rows, ...page } = await selectHistoryPage(database, channel.id, null, { ...bounds, around: root?.sequence });
      const messages = await this.projectChatMessages(database, channel, user.id, rows);
      const threads = await this.threadSummaries.read(database, channel.id, user.id, rows.map(({ id }) => id));
      const parent = root && (target?.kind === "threads" || anchor?.thread_id || channel.kind === "forum")
        ? rows.find(({ id }) => id === root.id) : undefined;
      const thread = parent && await this.readThreadHistory(database, user.id, channel, parent,
        { around: anchor?.thread_id ? anchor.sequence : undefined });
      return { ...await this.historyState(database, user, channel), page: { ...page, messages }, threads, thread };
    });
  }

  async chatThreadHistory(user: ChatUser, channelId: string, threadId: string, bounds: HistoryBounds): Promise<ChatThreadHistory> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (database) => {
      const channel = await this.memberChannel(database, user.id, channelId);
      const root = await selectMessages(database).where("messages.channel_id", "=", channel.id)
        .where("messages.id", "=", threadId).where("messages.thread_id", "is", null).where(visibleMessage("messages")).executeTakeFirst();
      if (!root) throw unavailable();
      return this.readThreadHistory(database, user.id, channel, root, bounds);
    });
  }

  private async chatChangeSubjects(database: Database, channelId: string, events: ChannelEvent[]) {
    const changed = new Set<string>();
    const created = new Set<string>();
    const threadIds = new Set<string>();
    const handoffs = new Set<string>();
    const structural = new Set<string>();
    for (const { kind, subject_id } of events) {
      if (kind === "message.created") created.add(subject_id);
      if (kind === "message.created" || kind === "message.updated") structural.add(subject_id);
      if (kind === "message.created" || kind === "message.updated" || kind === "reaction.updated") changed.add(subject_id);
      if (kind === "handoff.updated") handoffs.add(subject_id);
      if (kind === "follow.updated" || (kind === "read.updated" && subject_id !== channelId)) threadIds.add(subject_id);
    }
    if (handoffs.size) {
      const rows = await database.selectFrom("agent_handoffs").select("message_id")
        .where("channel_id", "=", channelId).where("id", "in", [...handoffs]).execute();
      for (const { message_id } of rows) changed.add(message_id);
    }
    // A reply can change its root's preview or remove the last visible reply under a deleted root.
    if (structural.size) {
      const rows = await database.selectFrom("messages").select(["id", "thread_id", "deleted_at"]).where("channel_id", "=", channelId)
        .where("id", "in", [...structural]).execute();
      for (const { id, thread_id, deleted_at } of rows) {
        if (!deleted_at && !created.has(id)) continue;
        threadIds.add(thread_id ?? id);
        if (thread_id) changed.add(thread_id);
      }
    }
    return { changed, created, threadIds };
  }

  private chatChangeRows(database: Database, channelId: string, ids: string[]) {
    return selectMessages(database).where("messages.channel_id", "=", channelId)
      .where("messages.id", "in", ids).where(visibleMessage("messages")).orderBy("messages.sequence");
  }

  async chatChanges(user: ChatUser, channelId: string, after: number): Promise<ChatHistoryChanges> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (database) => {
      const channel = await this.memberChannel(database, user.id, channelId);
      const cursor = cursorOf(channel.event_sequence);
      if (after > cursor || cursor - after > LIVE_SCAN_LIMIT) return { cursor, reset: true };
      const events = after === cursor ? [] : await database.selectFrom("channel_events").select(["kind", "subject_id"])
        .where("channel_id", "=", channel.id).where("sequence", ">", String(after))
        .where((filter) => filter.or([filter("viewer_id", "is", null), filter("viewer_id", "=", user.id)]))
        .orderBy("sequence").limit(REPLAY_LIMIT + 1).execute();
      if (events.length > REPLAY_LIMIT || events.some(({ kind }) => kind === "channel.updated" || kind === "share.updated")) {
        return { cursor, reset: true };
      }

      const { changed, created, threadIds } = await this.chatChangeSubjects(database, channel.id, events);
      const rows = changed.size ? await this.chatChangeRows(database, channel.id, [...changed]).execute() : [];
      const visible = new Set(rows.map(({ id }) => id));
      const messages = await this.projectChatMessages(database, channel, user.id, rows);
      return { ...await this.historyState(database, user, channel), messages, created: [...created].filter((id) => visible.has(id)),
        removed: [...changed].filter((id) => !visible.has(id)), threads: await this.threadSummaries.read(database, channel.id, user.id, [...threadIds]) };
    });
  }

  private async liveChannelSessions(database: Database, channelId: string, sessionIds: string[], demo: boolean) {
    const sessions = await database.selectFrom("session as session")
      .innerJoin("channel_members as membership", "membership.user_id", "session.userId")
      .innerJoin("channels as channel", "channel.id", "membership.channel_id")
      .innerJoin("workspace_members as member", (join) => join
        .onRef("member.workspace_id", "=", "channel.workspace_id").onRef("member.user_id", "=", "session.userId"))
      .leftJoin("workspace_company_oidc as oidc", "oidc.workspace_id", "channel.workspace_id")
      .select(["session.id as session_id", "session.userId", "session.oidcProviderId", "member.role",
        "oidc.id", "oidc.required", "oidc.emergency_owner_id"])
      .where("channel.id", "=", channelId).where("session.id", "in", sessionIds)
      .where("session.expiresAt", ">", sql<Date>`clock_timestamp()`).where("member.revoked_at", "is", null)
      .where((filter) => filter.or([filter("channel.direct_user_low", "is", null),
        filter("channel.direct_user_low", "=", filter.ref("session.userId")),
        filter("channel.direct_user_high", "=", filter.ref("session.userId"))]))
      .where(sql<boolean>`(channel.direct_group_ids is null or session."userId" = any(channel.direct_group_ids))`).execute();

    return new Map(sessions.filter((session) => demo ||
      signInStore.memberBrowserSessionAllowed(session, session.userId, session.oidcProviderId))
      .map(({ session_id, userId }) => [session_id, userId]));
  }

  async channelDeltas(channelId: string, readers: ChannelDeltaReader[], demo: boolean): Promise<ChannelDeltaResult[]> {
    const sessionIds = [...new Set(readers.map(({ sessionId }) => sessionId))];
    const results = await this.db.transaction().setIsolationLevel("repeatable read").execute(async (database) => {
      const sessions = await this.liveChannelSessions(database, channelId, sessionIds, demo);
      const channel = sessions.size && await database.selectFrom("channels as channel")
        .leftJoin("channel_shares as share", (join) => join.onRef("share.channel_id", "=", "channel.id")
          .on("share.revoked_at", "is", null).on("share.peer_id", "is not", null))
        .select(["channel.id", "channel.event_sequence", "share.peer_name as shared_with", isDirectChannel.as("is_direct")])
        .where("channel.id", "=", channelId).executeTakeFirstOrThrow();
      if (!channel) return readers.map((): ChannelDeltaResult => ({ kind: "denied" }));
      return this.readChannelDeltas(database, channel, readers, sessions);
    });

    if (results.every(({ kind }) => kind === "denied" || kind === "idle")) return results;
    // Confirm access against current state after projecting the repeatable-read snapshot.
    const allowed = await this.liveChannelSessions(this.db, channelId, sessionIds, demo);
    return results.map((result, index) => allowed.has(readers[index].sessionId) ? result : { kind: "denied" });
  }

  private async readChannelDeltas(database: Database, channel: Pick<ChannelRecord, "id" | "is_direct" | "shared_with"> & { event_sequence: string },
    readers: ChannelDeltaReader[], sessions: Map<string, string>): Promise<ChannelDeltaResult[]> {
    const channelId = channel.id;
    const cursor = cursorOf(channel.event_sequence);
    const earliest = Math.max(cursor - LIVE_SCAN_LIMIT, 0);
    const users = [...new Set(sessions.values())];
    const floor = Math.min(cursor, ...readers.filter((reader) => sessions.has(reader.sessionId) && reader.scanned >= earliest)
      .map((reader) => reader.scanned));
    const events = floor === cursor ? [] : await database.selectFrom("channel_events")
      .select(["sequence", "kind", "subject_id", "viewer_id"]).where("channel_id", "=", channelId)
      .where("sequence", ">", String(floor))
      .where((filter) => filter.or([filter("viewer_id", "is", null), filter("viewer_id", "in", users)]))
      .orderBy("sequence").execute();

    const publicEvents = events.filter(({ viewer_id }) => viewer_id === null);
    const privateEvents = new Map<string, typeof events>();
    for (const event of events) {
      if (event.viewer_id === null) continue;
      const audience = privateEvents.get(event.viewer_id);
      if (audience) audience.push(event);
      else privateEvents.set(event.viewer_id, [event]);
    }

    // Readers can have different private cursors while needing the same suffix of public changes.
    const plans = new Map<number, Awaited<ReturnType<ChatStore["chatChangeSubjects"]>>>();
    const messageIds = new Set<string>();
    const threadsByUser = new Map<string, Set<string>>();
    const readPositionUsers = new Set<string>();
    const plannedReaders = readers.map(({ sessionId, after, scanned }) => {
      const userId = sessions.get(sessionId);
      if (!userId) return { kind: "denied" } as const;
      if (scanned === cursor) return { kind: "idle", scanned: cursor } as const;
      if (scanned > cursor || scanned < earliest) return { kind: "change", cursor } as const;
      const start = publicEvents.findIndex(({ sequence }) => cursorOf(sequence) > scanned);
      const visible = start < 0 ? [] : publicEvents.slice(start);
      const personal = (privateEvents.get(userId) ?? []).filter(({ sequence }) => cursorOf(sequence) > scanned);
      if (!visible.length && !personal.length) return { kind: "idle", scanned: cursor } as const;
      if (visible.length + personal.length > REPLAY_LIMIT ||
        visible.some(({ kind }) => kind === "channel.updated" || kind === "share.updated")) return { kind: "change", cursor } as const;
      return { kind: "planned", userId, after, start, visible, personal } as const;
    });

    for (const reader of plannedReaders) {
      if (reader.kind !== "planned") continue;
      let plan = plans.get(reader.start);
      if (!plan) {
        plan = await this.chatChangeSubjects(database, channelId, reader.visible);
        for (const id of plan.changed) messageIds.add(id);
        plans.set(reader.start, plan);
      }
      const threads = threadsByUser.get(reader.userId) ?? new Set<string>();
      for (const id of plan.threadIds) threads.add(id);
      for (const { kind, subject_id } of reader.personal) {
        if (kind === "read.updated" && subject_id === channelId) readPositionUsers.add(reader.userId);
        else threads.add(subject_id);
      }
      threadsByUser.set(reader.userId, threads);
    }

    const ids = [...messageIds];
    const rows = ids.length ? await this.chatChangeRows(database, channelId, ids).execute() : [];
    const messages = await this.projectChatMessageDetails(database, channel, rows);
    const visibleIds = new Set(messages.map(({ id }) => id));
    const reactionRows = ids.length ? await selectReactionCounts(database, channelId)
      .select(sql<string[] | null>`array_agg(reaction.user_id) filter (where reaction.user_id = any(${users}::text[]))`.as("reactors"))
      .where("reaction.message_id", "in", ids).execute() : [];
    const reactions = groupMessageRows(reactionRows);
    const summaries = await this.threadSummaries.readForUsers(database, channelId, threadsByUser);
    const positions = readPositionUsers.size ? await database.selectFrom("read_positions").select(["user_id", "through_sequence"])
      .where("channel_id", "=", channelId).where("topic_id", "=", channelId).where("user_id", "in", [...readPositionUsers]).execute() : [];
    const readThrough = new Map(positions.map(({ user_id, through_sequence }) => [user_id, cursorOf(through_sequence)]));

    return plannedReaders.map((reader): ChannelDeltaResult => {
      if (reader.kind !== "planned") return reader;
      const { userId, after, start, personal } = reader;
      const { changed, created, threadIds } = plans.get(start)!;
      const ownThreads = new Set(threadIds);
      let position: number | undefined;
      for (const { kind, subject_id } of personal) {
        if (kind === "read.updated" && subject_id === channelId) position = readThrough.get(userId) ?? 0;
        else ownThreads.add(subject_id);
      }
      const viewerSummaries = summaries.get(userId);
      const delta: ChatChannelDelta = {
        from: after, cursor, ...(position !== undefined && { readThrough: position }),
        created: [...created].filter((id) => visibleIds.has(id)),
        removed: [...changed].filter((id) => !visibleIds.has(id)),
        messages: messages.flatMap((message, index) => {
          if (!changed.has(message.id)) return [];
          const ownReactions = !message.deleted && reactions.get(message.id)?.map((reaction) =>
            reactionOf({ ...reaction, reacted: reaction.reactors?.includes(userId) ?? false }));
          return forChatViewer(message, rows[index], userId, ownReactions || undefined);
        }),
        threads: viewerSummaries ? Object.fromEntries([...ownThreads].map((id) => [id, viewerSummaries[id]])) : {},
      };
      return { kind: "delta", delta };
    });
  }

  async chatPins(user: ChatUser, channelId: string): Promise<ChatMessage[]> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (database) => {
      const channel = await this.memberChannel(database, user.id, channelId);
      if (channel.is_direct || channel.shared_with) return [];
      const rows = await selectMessages(database).where("messages.channel_id", "=", channel.id)
        .where("messages.pinned_at", "is not", null).where("messages.deleted_at", "is", null)
        .orderBy("messages.pinned_at", "desc").orderBy("messages.sequence", "desc").execute();
      return this.projectChatMessages(database, channel, user.id, rows);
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
      const { id, name, description, joined_sequence, read_through, archived_at, posting_policy } = await this.guestGrant(transaction, userId);
      const rows = await this.guestMessages(transaction, id, joined_sequence).orderBy("messages.sequence").execute();
      const messages = await this.guestMessageDetails(transaction, id, joined_sequence, rows);
      const through = cursorOf(read_through) - cursorOf(joined_sequence);
      return { channel: { id, name, description, canPost: !archived_at && posting_policy === "everyone", ...(archived_at && { archived: true }) },
        messages, readThrough: through,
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
      const workspace = await transaction.selectFrom("workspaces").select("community_mode").where("id", "=", grant.workspace_id).executeTakeFirstOrThrow();
      if (workspace.community_mode) throw new RequestError(403, "Guest posting is unavailable in this community.");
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
      if (input.threadId === null) requireChannelPosting(grant.posting_policy === "everyone");
      if (input.threadId !== null) {
        const thread = await this.guestMessages(transaction, grant.id, grant.joined_sequence)
          .where("messages.id", "=", input.threadId).where("messages.thread_id", "is", null).executeTakeFirst();
        if (!thread) throw unavailable();
      }
      const sequence = await this.nextSequence(transaction, grant.id);
      const message = await transaction.insertInto("messages").values({ channel_id: grant.id, author_id: user.id,
        body: input.body, idempotency_key: input.idempotencyKey, thread_id: input.threadId, sequence, is_guest: true,
      }).returningAll().executeTakeFirstOrThrow();
      const threadRecipients = (this.pushEnabled || this.nativePushEnabled) && input.threadId
        ? await pushStore.threadPushRecipients(transaction, grant.workspace_id, grant.id, input.threadId, user.id) : [];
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

  private async lockChannel(database: Database, channelId: string) {
    const channel = await database.selectFrom("channels").select(["archived_at", "workspace_id", "posting_policy", "kind"])
      .where("id", "=", channelId).forUpdate().executeTakeFirst();
    if (!channel) throw unavailable();
    return channel;
  }

  private async lockMemberChannel(database: Database, userId: string, channelId?: string, { allowArchived = false, roomOnly = false } = {}) {
    const channel = await this.memberChannel(database, userId, channelId);
    if (roomOnly && channel.is_direct) throw unavailable();
    const locked = await this.lockChannel(database, channel.id);
    const membership = await database.selectFrom("channel_members as membership")
      .innerJoin("workspaces as workspace", (join) => join.on("workspace.id", "=", channel.workspace_id))
      .innerJoin("workspace_members as member", (join) => join.onRef("member.workspace_id", "=", "workspace.id")
        .onRef("member.user_id", "=", "membership.user_id").on("member.revoked_at", "is", null))
      .select(["membership.channel_id", "membership.role", "workspace.community_mode", "workspace.community_channel_agents_enabled", "member.role as workspaceRole"])
      .where("membership.channel_id", "=", channel.id).where("membership.user_id", "=", userId).forShare("membership").executeTakeFirst();
    if (!membership) throw channelId === undefined ? new RequestError(403, "You do not have access to this channel.") : unavailable();
    if (!allowArchived) requireWritableChannel(locked);
    return { ...membership, role: channel.is_direct ? "member" as const : membership.role, isDirect: channel.is_direct,
      directPeerId: channel.direct_peer_id, directGroupIds: channel.direct_group_ids, workspaceId: channel.workspace_id, kind: locked.kind,
      canPost: canPostToChannel({ ...locked, role: membership.role, workspace_role: membership.workspaceRole }),
      canManageForum: canManageForum({ ...locked, role: membership.role, workspace_role: membership.workspaceRole }) };
  }

  private async checkCommunityMemberPost(database: Database, workspaceId: string, channelId: string, userId: string,
    body: string, references: MessageReference[]) {
    const agents = references.some(({ kind }) => kind === "agent")
      ? await this.builtInAgentChannel(database, channelId).select("agent.id").execute() : [];
    checkCommunityMessage(body, references, new Set(agents.map(({ id }) => id)));
    await consumeCommunityPost(database, workspaceId, userId);
  }

  private requireOwner(role: "owner" | "member"): void {
    if (role !== "owner") throw new RequestError(403, "Only the channel owner can manage webhooks.");
  }

  private readonly nextSequence = nextChannelSequence;

  private async checkThread(database: Database, channelId: string, threadId: string | null, requireOpen = false): Promise<void> {
    if (threadId === null) return;
    const thread = await database.selectFrom("messages").select("forum_closed")
      .where("id", "=", threadId).where("channel_id", "=", channelId).where("thread_id", "is", null)
      .where(visibleMessage("messages")).executeTakeFirst();
    if (!thread) throw new RequestError(404, "That thread does not exist in this channel.");
    if (requireOpen && thread.forum_closed) throw new RequestError(409, "This forum post is closed.");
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

  private async uploadChannel(database: Database, userId: string, channelId: string) {
    const channel = await this.memberChannel(database, userId, channelId);
    requireWritableChannel(channel);
    if (restrictsCommunityMember(channel.community_mode, channel.workspace_role)) {
      throw new RequestError(403, "Only staff can upload attachments in this community.");
    }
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
      const { channel_id: channelId, directPeerId, directGroupIds, isDirect, workspaceId, kind, community_mode,
        community_channel_agents_enabled, workspaceRole, canPost } =
        await this.lockMemberChannel(transaction, user.id, selectedChannelId);
      const title = kind === "forum" && input.threadId === null ? normalizeForumPostTitle(input.title) : null;
      if (title === null && (input.title !== undefined || input.tagIds !== undefined)) {
        throw new RequestError(400, "Only new forum posts can have a title or tags.");
      }
      const tagIds = normalizeForumTagIds(input.tagIds);
      const existing = await transaction.selectFrom("messages").selectAll().select(steeredAgent)
        .where("channel_id", "=", channelId).where("author_id", "=", user.id)
        .where("idempotency_key", "=", input.idempotencyKey).executeTakeFirst();

      if (existing) {
        if (existing.deleted_at) throw new RequestError(409, "This message was deleted.");
        const attachments = (await this.publishedAttachments(transaction, channelId)
          .where("message_id", "=", existing.id).execute()).map(attachmentOf);
        const sameBody = existing.original_body_digest === null
          ? existing.body === input.body
          : existing.original_body_digest === digestMessageText(input.body);
        const sameTitle = matchesForumTitle(existing, title);
        if (!sameBody || !sameTitle || existing.thread_id !== input.threadId || existing.original_reference_digest !== referenceDigest
          || !isDeepStrictEqual(existing.original_forum_tag_ids, tagIds)
          || !isDeepStrictEqual(attachments.map(({ id }) => id), attachmentIds)) {
          throw new RequestError(409, "This send ID is already associated with another message.");
        }
        const saved = (await this.messageReferences(transaction, channelId)
          .where("message_id", "=", existing.id).execute()).map(referenceOf);
        const forumTags = title ? (await tagsForPosts(transaction, channelId, [existing.id])).map(({ id, name }) => ({ id, name })) : [];
        return { ...withMessageDetails(messageOf(existing, chatPerson(user.id, user.name, user.avatarId)), attachments, saved),
          clientSendId: input.idempotencyKey, ...(forumTags.length && { forumTags }) };
      }

      if (input.threadId === null) requireChannelPosting(canPost);
      if (restrictsCommunityMember(community_mode, workspaceRole)) {
        if (isDirect && !await this.startedCommunityDirectMessage(transaction, channelId)) {
          throw new RequestError(403, "Only staff can start a direct message in this community.");
        }
        await this.checkCommunityMemberPost(transaction, workspaceId, channelId, user.id, input.body, references);
      }
      if (directPeerId && !await this.activeWorkspaceMembers(transaction, workspaceId)
        .select("person.id").where("person.id", "=", directPeerId).executeTakeFirst()) {
        throw new RequestError(409, "This teammate is no longer in the workspace.");
      }
      await this.checkThread(transaction, channelId, input.threadId, true);
      const forumTags = await resolveForumTags(transaction, channelId, tagIds);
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
        forum_title: title,
        original_forum_tag_ids: tagIds,
        original_reference_digest: referenceDigest,
        idempotency_key: input.idempotencyKey,
        thread_id: input.threadId,
        sequence,
      }).returningAll().executeTakeFirstOrThrow();
      await assignForumTags(transaction, channelId, message.id, tagIds);
      for (const [position, attachment] of attachments.entries()) {
        await transaction.updateTable("message_attachments").set({
          message_id: message.id, position, expires_at: null, cleanup_after: null,
        }).where("channel_id", "=", channelId).where("id", "=", attachment.id).execute();
      }
      await this.saveReferences(transaction, channelId, message.id, resolvedReferences);
      const agentIds = [...new Set(resolvedReferences.filter(({ kind }) => kind === "agent").map(({ id }) => id))];
      const steered = agentIds.length > 0 && await this.enqueueOrSteerBuiltInAgents(transaction, user.id, channelId, message, agentIds);
      if (!isDirect && (!community_mode || community_channel_agents_enabled)) {
        await this.enqueueListeningAgents(transaction, user.id, channelId, message, sequence,
          { type: message.thread_id ? "thread_reply" : "channel_message" }, agentIds.length > 0);
      }
      const mentionRecipients = resolvedReferences.length
        ? await this.syncMentionRecipients(transaction, channelId, message.id, resolvedReferences) : [];
      let push: TargetedPush = {};
      if (this.pushEnabled || this.nativePushEnabled) {
        let recipients = mentionRecipients;
        if (directPeerId) recipients = [directPeerId];
        else if (directGroupIds) {
          const active = await this.activeWorkspaceMembers(transaction, workspaceId)
            .select("person.id").where("person.id", "in", directGroupIds).where("person.id", "!=", user.id).execute();
          recipients = active.map(({ id }) => id);
        }
        const threadRecipients = !directPeerId && !directGroupIds && input.threadId
          ? await pushStore.threadPushRecipients(transaction, workspaceId, channelId, input.threadId, user.id)
          : [];
        push = { recipients, threadRecipients: threadRecipients.map(({ user_id }) => user_id) };
      }
      await this.recordPost(transaction, channelId, sequence, message.id, { ...push, authorId: user.id });
      if (agentIds.length) await this.recordExternalAgentMentions(transaction, channelId, sequence, message.id, agentIds);
      return { ...withMessageDetails(messageOf({ ...message, steered_agent: steered }, chatPerson(user.id, user.name, user.avatarId)), attachments, references),
        clientSendId: input.idempotencyKey, ...(forumTags.length && { forumTags }) };
    });
  }

  async editMessage(user: ChatUser, selectedChannelId: string, messageId: string, input: EditMessageInput): Promise<ChatMessage> {
    return this.db.transaction().execute(async (transaction) => {
      const { channel_id: channelId, isDirect, workspaceId, community_mode, community_channel_agents_enabled, workspaceRole } =
        await this.lockMemberChannel(transaction, user.id, selectedChannelId);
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
        if (restrictsCommunityMember(community_mode, workspaceRole)) {
          await this.checkCommunityMemberPost(transaction, workspaceId, channelId, user.id, input.body, references);
        }
        const resolved = referencesChanged ? await this.resolveReferences(transaction, user.id, channelId, input.body, references,
          { body: message.body, rows: previousRows }) : undefined;
        const edited = await transaction.updateTable("messages").set({
          body: input.body,
          edited_at: sql<Date>`clock_timestamp()`,
          edit_version: message.edit_version + 1,
          // Retries of the original send must still match its original body.
          original_body_digest: message.original_body_digest ?? digestMessageText(message.body),
        }).where("channel_id", "=", channelId).where("id", "=", messageId).returningAll().executeTakeFirstOrThrow();
        message = { ...edited, steered_agent: message.steered_agent };
        await this.updateBuiltInAgentSteering(transaction, channelId, messageId);
        if (resolved) {
          await transaction.deleteFrom("message_references").where("channel_id", "=", channelId).where("message_id", "=", messageId).execute();
          await this.saveReferences(transaction, channelId, messageId, resolved);
          const added = await this.syncMentionRecipients(transaction, channelId, messageId, resolved, true);
          if ((this.pushEnabled || this.nativePushEnabled) && added.length) {
            await pushStore.queuePush(transaction, channelId, messageId, { recipients: added }, undefined,
              { web: this.pushEnabled, native: this.nativePushEnabled });
          }
        }
        const sequence = await this.nextSequence(transaction, channelId);
        await transaction.insertInto("channel_events").values({
          channel_id: channelId, sequence, kind: "message.updated", subject_id: messageId, viewer_id: null,
        }).execute();
        if (!isDirect && (!community_mode || community_channel_agents_enabled)) {
          await this.enqueueListeningAgents(transaction, user.id, channelId, message, sequence,
            { type: "message_edit", editVersion: edited.edit_version });
        }
      }

      const reactions = (await selectReactions(transaction, channelId, user.id)
        .where("reaction.message_id", "=", messageId).execute()).map(reactionOf);
      const forumTags = message.forum_title ? (await tagsForPosts(transaction, channelId, [messageId])).map(({ id, name }) => ({ id, name })) : [];
      return {
        ...withMessageDetails(messageOf(message, chatPerson(user.id, user.name, user.avatarId)), attachments, references),
        clientSendId: message.idempotency_key,
        ...(reactions.length > 0 && { reactions }),
        ...(forumTags.length && { forumTags }),
      };
    });
  }

  async deleteMessage(userId: string, selectedChannelId: string, messageId: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const { channel_id: channelId, workspaceRole } = await this.lockMemberChannel(transaction, userId, selectedChannelId);
      const canDeleteAnyPost = workspaceRole === "owner" || workspaceRole === "admin";
      const message = await transaction.selectFrom("messages").select(["author_id", "deleted_at"])
        .where("channel_id", "=", channelId).where("id", "=", messageId).where("is_handoff", "=", false)
        .executeTakeFirst();
      if (!message || (!canDeleteAnyPost && message.author_id !== userId)) throw unavailable();
      if (!message.deleted_at) await this.removeMessageContents(transaction, channelId, messageId);
    });
  }

  private async hideReportedMessage(
    transaction: Database, workspaceId: string, channelId: string, messageId: string, authorId: string,
  ): Promise<boolean> {
    const channel = await transaction.selectFrom("channels").select("id").where("id", "=", channelId)
      .where("workspace_id", "=", workspaceId).forUpdate().executeTakeFirst();
    if (!channel) return false;
    const message = await transaction.selectFrom("messages").select("id")
      .where("channel_id", "=", channel.id).where("id", "=", messageId).where("author_id", "=", authorId)
      .where("deleted_at", "is", null).executeTakeFirst();
    if (!message) return false;
    await this.removeMessageContents(transaction, channel.id, message.id);
    return true;
  }

  private async removeMessageContents(transaction: Database, channelId: string, messageId: string): Promise<void> {
    await transaction.updateTable("messages").set({
      body: "", forum_title: null, original_forum_title_digest: null,
      forum_closed: sql<boolean>`forum_title is not null or forum_closed`, original_forum_tag_ids: [],
      slack_content: null, decision: null, deleted_at: sql<Date>`clock_timestamp()`, pinned_at: null,
      edited_at: null, edit_version: 0, original_body_digest: null, original_reference_digest: null,
    }).where("channel_id", "=", channelId).where("id", "=", messageId).execute();
    await transaction.deleteFrom("message_forum_tags").where("channel_id", "=", channelId).where("message_id", "=", messageId).execute();
    await transaction.deleteFrom("message_references").where("channel_id", "=", channelId).where("message_id", "=", messageId).execute();
    await this.updateBuiltInAgentSteering(transaction, channelId, messageId);
    await transaction.updateTable("built_in_agent_runs").set({ workflow_input: null }).where("channel_id", "=", channelId)
      .where("trigger_message_id", "=", messageId).where("workflow_input", "is not", null).execute();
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
  }

  private async recordPost(database: Database, channelId: string, sequence: string, messageId: string,
    { authorId = null, ...push }: TargetedPush & { authorId?: string | null } = {}): Promise<void> {
    if (this.pushEnabled || this.nativePushEnabled) {
      await pushStore.queuePush(database, channelId, messageId, push, authorId, { web: this.pushEnabled, native: this.nativePushEnabled });
    }
    await recordMessageCreated(database, channelId, sequence, messageId);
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
      .innerJoin("workspaces as workspace", "workspace.id", "channel.workspace_id")
      .where("channel.id", "=", channelId).where("settings.enabled", "=", true)
      .where("channel.archived_at", "is", null).where("grant.revoked_at", "is", null)
      .where((eb) => eb.or([eb("workspace.community_mode", "=", false), eb("workspace.community_channel_agents_enabled", "=", true)]))
      .where(this.unsharedChannel(sql<string>`channel.id`));
  }

  private async availableBuiltInAgents(database: Database, channelId: string) {
    return this.builtInAgentChannel(database, channelId).select(["agent.id", "agent.name"]).orderBy("agent.name").execute();
  }

  private agentRoomEligibility(database: Database) {
    return database.selectFrom("channels as channel")
      .innerJoin("channel_members as membership", "membership.channel_id", "channel.id")
      .innerJoin("agents", "agents.owner_id", "membership.user_id")
      .innerJoin("workspace_members as workspace_member", (join) => join
        .onRef("workspace_member.workspace_id", "=", "channel.workspace_id").onRef("workspace_member.user_id", "=", "agents.owner_id"))
      .where(isRoomChannel).where("workspace_member.revoked_at", "is", null)
      .where((filter) => filter.or([
        filter.exists(filter.selectFrom("agent_channel_grants as grant").select("grant.channel_id")
          .whereRef("grant.channel_id", "=", "channel.id").whereRef("grant.agent_id", "=", "agents.id")
          .where("grant.revoked_at", "is", null)),
        filter.and([
          filter("agents.public_channel_workspace_id", "=", filter.ref("channel.workspace_id")),
          filter("channel.visibility", "=", "workspace"),
          filter("channel.archived_at", "is", null),
        ]),
      ]));
  }

  private externalAgentChannel(database: Database, channelId: string) {
    return this.agentRoomEligibility(database).where("channel.id", "=", channelId).where("channel.archived_at", "is", null)
      .where("agents.built_in", "=", false).where(this.communityAgentAllowed())
      .where((filter) => filter.or([
        filter.and([filter("agents.revoked_at", "is", null), filter("agents.secret_digest", "is not", null),
          sql<boolean>`'channels:read' = any(agents.scopes)`]),
        filter.exists(filter.selectFrom("agent_oauth_grants as credential").select("credential.id")
          .whereRef("credential.agent_id", "=", "agents.id").where("credential.revoked_at", "is", null)
          .where(sql<boolean>`'mentions:read' = any(credential.scopes)`)),
      ]));
  }

  private async recordExternalAgentMentions(database: Database, channelId: string, channelSequence: string, messageId: string,
    agentIds: string[]) {
    // The channel is already locked. Order agent locks for messages that mention overlapping sets in different channels.
    // Keep these locks compatible with the foreign key checks in saveReferences.
    const locked = await database.selectFrom("agents").select("id").where("id", "in", agentIds)
      .where("built_in", "=", false).orderBy("id").forNoKeyUpdate().execute();
    if (!locked.length) return;
    const eligible = this.externalAgentChannel(database, channelId).select("agents.id")
      .where("agents.id", "in", locked.map(({ id }) => id));
    const positions = await database.updateTable("agents").set("mention_sequence", sql<string>`mention_sequence + 1`)
      .where("id", "in", eligible).returning(["id", "mention_sequence"]).execute();
    if (!positions.length) return;
    await database.insertInto("agent_mention_events").values(positions.map(({ id, mention_sequence }) => ({
      agent_id: id, sequence: mention_sequence, channel_id: channelId, channel_sequence: channelSequence, message_id: messageId,
    }))).execute();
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

  private configuredSupportWorkflows(database: Database, channelId: string) {
    return database.selectFrom("channel_support_workflows as workflow")
      .innerJoin("agents as agent", "agent.id", "workflow.agent_id")
      .selectAll("workflow").select("agent.name as agent_name").where("workflow.channel_id", "=", channelId)
      .orderBy("workflow.position");
  }

  private configuredSupportWorkflow(database: Database, channelId: string, workflowId?: string) {
    const workflows = this.configuredSupportWorkflows(database, channelId);
    return (workflowId ? workflows.where("workflow.id", "=", workflowId) : workflows).executeTakeFirst();
  }

  private selectSupportCases(database: Database, channelId: string) {
    return database.selectFrom("channel_support_cases as support_case")
      .innerJoin("messages as root", (join) => join.onRef("root.id", "=", "support_case.thread_id")
        .onRef("root.channel_id", "=", "support_case.channel_id"))
      .innerJoin("user as requester", "requester.id", "support_case.requester_id")
      .leftJoin("user as assignee", "assignee.id", "support_case.assignee_id")
      .selectAll("support_case").select([
        "requester.name as requester_name", "assignee.name as assignee_name", "root.agent_id as originating_agent_id",
      ])
      .where("support_case.channel_id", "=", channelId).where("root.deleted_at", "is", null);
  }

  private async canManageChannelWorkflow(database: Database, userId: string, room: ChannelWorkflowRoom, agentId?: string) {
    if (!ownsRoom(room) || room.workspace_role === "member") return false;
    return agentId === undefined || Boolean(await this.manageableBuiltInAgents(database, room.workspace_id, userId)
      .where("settings.agent_id", "=", agentId).clearSelect().select("settings.agent_id").executeTakeFirst());
  }

  private async supportWorkflowSnapshot(database: Database, userId: string, room: ChannelWorkflowRoom): Promise<ChannelSupportWorkflowSnapshot> {
    if (!supportsWorkflows(room)) return { workflow: null, workflows: [], availableAgents: [], canManage: false, canStart: false, cases: [] };
    const configured = await this.configuredSupportWorkflows(database, room.id).execute();
    const canManage = await this.canManageChannelWorkflow(database, userId, room);
    const managedAgents = canManage ? await this.manageableBuiltInAgents(database, room.workspace_id, userId)
      .clearSelect().select("settings.agent_id").execute() : [];
    const managedIds = new Set(managedAgents.map(({ agent_id }) => agent_id));
    const liveAgents = canManage || configured.length ? await this.availableBuiltInAgents(database, room.id) : [];
    const liveIds = new Set(liveAgents.map(({ id }) => id));
    const availableAgents = liveAgents.filter(({ id }) => managedIds.has(id));
    const workflows = configured.map((row) => {
      const canEdit = managedIds.has(row.agent_id);
      const canStart = canPostToChannel(room) && row.enabled && liveIds.has(row.agent_id) && (row.audience === "members" || canEdit);
      return supportWorkflowOf(row, canEdit, canStart);
    });
    const workflow = workflows[0] ?? null;
    const workflowIds = new Set(workflows.map(({ id }) => id));
    const cases = await this.selectSupportCases(database, room.id).orderBy("support_case.number", "desc").limit(100).execute();
    return {
      workflow, workflows, canManage, canStart: workflow?.canStart ?? false, availableAgents,
      cases: cases.map((row) => supportCaseOf(row, Boolean(row.workflow_id && workflowIds.has(row.workflow_id)
        && row.originating_agent_id && managedIds.has(row.originating_agent_id) && liveIds.has(row.originating_agent_id)))),
    };
  }

  async channelSupportWorkflow(userId: string, channelId: string): Promise<ChannelSupportWorkflowSnapshot> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) =>
      this.supportWorkflowSnapshot(transaction, userId, await this.memberChannel(transaction, userId, channelId)));
  }

  private async lockWorkflowRoom(database: Database, userId: string, channelId: string, label: "Support workflows" | "Agent workflows") {
    // Agent configuration and workspace membership changes take the workspace lock before channels.
    await workspaceForRole(database, userId, "member", { lock: true });
    await this.lockMemberChannel(database, userId, channelId, { roomOnly: true });
    const room = await this.memberChannel(database, userId, channelId);
    if (room.community_mode) throw new RequestError(403, "Agent workflows are unavailable in this community.");
    if (room.kind === "forum") throw new RequestError(422, `${label} are unavailable in forum channels.`);
    if (!supportsWorkflows(room)) throw new RequestError(409, `${label} require an active, unshared channel.`);
    return room;
  }

  async saveChannelSupportWorkflow(userId: string, channelId: string, input: ChannelSupportWorkflowInput,
    target?: SupportWorkflowTarget): Promise<ChannelSupportWorkflowSnapshot> {
    return this.db.transaction().execute(async (transaction) => {
      const room = await this.lockWorkflowRoom(transaction, userId, channelId, "Support workflows");
      const existing = target?.kind === "create" ? undefined : await this.configuredSupportWorkflow(transaction, channelId, target?.id);
      if (!existing && target?.kind === "edit") throw unavailable();
      if (!await this.canManageChannelWorkflow(transaction, userId, room, existing?.agent_id)) {
        throw new RequestError(403, "You cannot manage this channel's support workflow.");
      }
      const agent = await this.managedBuiltInAgent(transaction, room.workspace_id, userId, input.agentId);
      if (!agent.enabled || !agent.channel_ids.includes(channelId)) {
        throw new RequestError(409, "Choose an enabled agent assigned to this channel.");
      }
      const record = {
        agent_id: agent.agent_id, label: input.label, placement: input.placement,
        audience: input.audience, ask_impact: input.askImpact, enabled: input.enabled,
      };
      if (!existing || Object.entries(record).some(([key, value]) => existing[key as keyof typeof record] !== value)) {
        if (existing) {
          await transaction.updateTable("channel_support_workflows").set(record)
            .where("channel_id", "=", channelId).where("id", "=", existing.id).execute();
        } else {
          await transaction.insertInto("channel_support_workflows").values({ channel_id: channelId, ...record }).execute();
        }
        await this.recordChannelUpdate(transaction, channelId);
      }
      return this.supportWorkflowSnapshot(transaction, userId, room);
    });
  }

  private async postSupportMessage(database: Database, channelId: string, agentId: string, threadId: string | null, body: string) {
    const sequence = await this.nextSequence(database, channelId);
    const message = await database.insertInto("messages").values({
      channel_id: channelId, agent_id: agentId, thread_id: threadId, idempotency_key: randomUUID(), body, sequence,
    }).returning("id").executeTakeFirstOrThrow();
    await this.recordPost(database, channelId, sequence, message.id);
    return message.id;
  }

  private async supportCaseForViewer(database: Database, userId: string, room: ChannelWorkflowRoom, row: SupportCaseRow) {
    const agentId = row.originating_agent_id;
    const canManage = Boolean(row.workflow_id && agentId
      && await this.canManageChannelWorkflow(database, userId, room, agentId)
      && await this.configuredSupportWorkflow(database, room.id, row.workflow_id)
      && await this.builtInAgentChannel(database, room.id).where("agent.id", "=", agentId).select("agent.id").executeTakeFirst());
    return supportCaseOf(row, canManage);
  }

  async createChannelSupportCase(userId: string, channelId: string, input: CreateChannelSupportCaseInput): Promise<ChannelSupportCase> {
    return this.db.transaction().execute(async (transaction) => {
      const room = await this.lockWorkflowRoom(transaction, userId, channelId, "Support workflows");
      const existing = await transaction.selectFrom("channel_support_cases").selectAll().where("channel_id", "=", channelId)
        .where("requester_id", "=", userId).where("idempotency_key", "=", input.idempotencyKey).executeTakeFirst();
      if (existing) {
        if ((input.workflowId && existing.workflow_id !== input.workflowId)
          || existing.subject !== input.subject || existing.description !== input.description || existing.impact !== (input.impact ?? null)) {
          throw new RequestError(409, "This submission ID is already associated with another case.");
        }
        const prior = await this.selectSupportCases(transaction, channelId).where("support_case.thread_id", "=", existing.thread_id).executeTakeFirst();
        if (!prior) throw unavailable();
        return this.supportCaseForViewer(transaction, userId, room, prior);
      }

      requireChannelPosting(canPostToChannel(room));
      const workflow = await this.configuredSupportWorkflow(transaction, channelId, input.workflowId);
      if (!workflow && input.workflowId) throw unavailable();
      if (!workflow?.enabled || !await this.builtInAgentChannel(transaction, channelId).where("agent.id", "=", workflow.agent_id)
        .select("agent.id").executeTakeFirst()) throw new RequestError(409, "This channel does not have an active support workflow.");
      if (workflow.audience === "managers" && !await this.canManageChannelWorkflow(transaction, userId, room, workflow.agent_id)) {
        throw new RequestError(403, "You cannot start this support workflow.");
      }
      if (workflow.ask_impact !== Boolean(input.impact)) throw new RequestError(400, "The support form changed. Check the requested fields and try again.");
      const body = input.subject + "\n\n" + input.description + (input.impact ? "\n\nImpact: " + supportImpactLabels[input.impact] : "");
      const threadId = await this.postSupportMessage(transaction, channelId, workflow.agent_id, null, body);
      await transaction.insertInto("channel_support_cases").values({
        channel_id: channelId, thread_id: threadId, requester_id: userId, assignee_id: null, idempotency_key: input.idempotencyKey,
        workflow_id: workflow.id, workflow_label: workflow.label,
        subject: input.subject, description: input.description, impact: input.impact ?? null, status: "open",
      }).execute();
      const current = await this.selectSupportCases(transaction, channelId).where("support_case.thread_id", "=", threadId).executeTakeFirstOrThrow();
      return this.supportCaseForViewer(transaction, userId, room, current);
    });
  }

  async transitionChannelSupportCase(userId: string, channelId: string, threadId: string, action: "assign" | "resolve"): Promise<ChannelSupportCase> {
    return this.db.transaction().execute(async (transaction) => {
      const room = await this.lockWorkflowRoom(transaction, userId, channelId, "Support workflows");
      if (!await this.canManageChannelWorkflow(transaction, userId, room)) {
        throw new RequestError(403, "You cannot manage this channel's support cases.");
      }
      const current = await this.selectSupportCases(transaction, channelId).where("support_case.thread_id", "=", threadId).executeTakeFirst();
      if (!current) throw unavailable();
      const agentId = current.originating_agent_id;
      if (!current.workflow_id || !agentId || !await this.configuredSupportWorkflow(transaction, channelId, current.workflow_id)) {
        throw new RequestError(409, "The support case's original workflow is unavailable.");
      }
      if (!await this.canManageChannelWorkflow(transaction, userId, room, agentId)) {
        throw new RequestError(403, "You cannot manage this support case.");
      }
      if ((action === "assign" && current.status === "in_progress" && current.assignee_id === userId)
        || (action === "resolve" && current.status === "resolved")) return this.supportCaseForViewer(transaction, userId, room, current);
      if (action === "assign" && current.status !== "open") throw new RequestError(409, "This case is already assigned or resolved.");
      if (action === "resolve" && current.status !== "in_progress") throw new RequestError(409, "Assign the case before resolving it.");
      if (!await this.builtInAgentChannel(transaction, channelId).where("agent.id", "=", agentId).select("agent.id").executeTakeFirst()) {
        throw new RequestError(409, "The support case's original agent is unavailable.");
      }
      await transaction.updateTable("channel_support_cases").where("channel_id", "=", channelId).where("thread_id", "=", threadId)
        .set(action === "assign" ? { status: "in_progress", assignee_id: userId } : { status: "resolved" }).execute();
      const update = action === "assign" ? "Support is looking into this case." : "Support marked this case resolved.";
      await this.postSupportMessage(transaction, channelId, agentId, threadId, update);
      return supportCaseOf(await this.selectSupportCases(transaction, channelId)
        .where("support_case.thread_id", "=", threadId).executeTakeFirstOrThrow(), true);
    });
  }

  private channelAgentWorkflowRows(database: Database, channelId: string) {
    return database.selectFrom("channel_agent_workflows as workflow").innerJoin("agents as agent", "agent.id", "workflow.agent_id")
      .selectAll("workflow").select("agent.name as agent_name").where("workflow.channel_id", "=", channelId).orderBy("workflow.position");
  }

  private async agentWorkflowSnapshot(database: Database, userId: string, room: ChannelWorkflowRoom): Promise<ChannelAgentWorkflowSnapshot> {
    if (!supportsWorkflows(room)) return { workflows: [], availableAgents: [], canManage: false };
    const configured = await this.channelAgentWorkflowRows(database, room.id).execute();
    const canManage = await this.canManageChannelWorkflow(database, userId, room);
    const managed = canManage ? await this.manageableBuiltInAgents(database, room.workspace_id, userId)
      .clearSelect().select("settings.agent_id").execute() : [];
    const managedIds = new Set(managed.map(({ agent_id }) => agent_id));
    const available = canManage || configured.length > 0 ? await this.availableBuiltInAgents(database, room.id) : [];
    const availableIds = new Set(available.map(({ id }) => id));
    const workflows = configured.flatMap((row) => {
      const canManage = managedIds.has(row.agent_id);
      const canStart = canPostToChannel(room) && row.enabled && availableIds.has(row.agent_id) && (row.audience === "members" || canManage);
      if (!canManage && !canStart) return [];
      return [{
        id: row.id, label: row.label, agentId: row.agent_id, agentName: row.agent_name, placement: row.placement,
        audience: row.audience, enabled: row.enabled, fields: row.fields, canStart, canManage,
        ...(canManage && { prompt: row.prompt }),
      }];
    });
    return { workflows, availableAgents: available.filter(({ id }) => managedIds.has(id)), canManage };
  }

  async channelAgentWorkflows(userId: string, channelId: string): Promise<ChannelAgentWorkflowSnapshot> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) =>
      this.agentWorkflowSnapshot(transaction, userId, await this.memberChannel(transaction, userId, channelId)));
  }

  async saveChannelAgentWorkflow(userId: string, channelId: string, input: ChannelAgentWorkflowInput,
    workflowId?: string): Promise<ChannelAgentWorkflowSnapshot> {
    return this.db.transaction().execute(async (transaction) => {
      const room = await this.lockWorkflowRoom(transaction, userId, channelId, "Agent workflows");
      if (!await this.canManageChannelWorkflow(transaction, userId, room)) {
        throw new RequestError(403, "You cannot manage this channel's workflows.");
      }
      const existing = workflowId ? await this.channelAgentWorkflowRows(transaction, channelId)
        .where("workflow.id", "=", workflowId).executeTakeFirst() : undefined;
      if (workflowId && !existing) throw unavailable();
      if (existing && !await this.canManageChannelWorkflow(transaction, userId, room, existing.agent_id)) {
        throw new RequestError(403, "You cannot manage this workflow.");
      }
      const agent = await this.managedBuiltInAgent(transaction, room.workspace_id, userId, input.agentId);
      const pausingSameAgent = !input.enabled && existing?.agent_id === agent.agent_id;
      if (!pausingSameAgent && !await this.builtInAgentChannel(transaction, channelId).where("agent.id", "=", agent.agent_id)
        .select("agent.id").executeTakeFirst()) {
        throw new RequestError(409, "Choose an enabled agent assigned to this channel.");
      }
      const record = {
        agent_id: agent.agent_id, label: input.label, placement: input.placement, audience: input.audience,
        enabled: input.enabled, prompt: input.prompt, fields: JSON.stringify(input.fields),
      };
      if (existing) {
        await transaction.updateTable("channel_agent_workflows").set(record)
          .where("channel_id", "=", channelId).where("id", "=", existing.id).execute();
      } else {
        await transaction.insertInto("channel_agent_workflows").values({ channel_id: channelId, ...record }).execute();
      }
      await this.recordChannelUpdate(transaction, channelId);
      return this.agentWorkflowSnapshot(transaction, userId, room);
    });
  }

  async startChannelAgentWorkflow(userId: string, channelId: string, workflowId: string,
    input: StartChannelAgentWorkflowInput): Promise<ChannelAgentWorkflowRun> {
    const valuesDigest = createHash("sha256").update(JSON.stringify(Object.entries(input.values)
      .filter(([, value]) => value !== "").sort(([left], [right]) => left.localeCompare(right)))).digest("hex");
    return this.db.transaction().execute(async (transaction) => {
      const room = await this.lockWorkflowRoom(transaction, userId, channelId, "Agent workflows");
      const prior = await transaction.selectFrom("channel_agent_workflow_starts as submission")
        .innerJoin("built_in_agent_runs as run", "run.id", "submission.run_id")
        .innerJoin("messages as root", (join) => join.onRef("root.channel_id", "=", "run.channel_id").onRef("root.id", "=", "run.thread_id"))
        .where("submission.channel_id", "=", channelId).where("submission.workflow_id", "=", workflowId)
        .where("submission.requester_id", "=", userId).where("submission.idempotency_key", "=", input.idempotencyKey)
        .select(["submission.values_digest", "submission.run_id", "run.thread_id", "root.deleted_at"]).executeTakeFirst();
      if (prior) {
        if (prior.deleted_at) throw unavailable();
        if (prior.values_digest !== valuesDigest) throw new RequestError(409, "This submission ID is already associated with another request.");
        return { threadId: prior.thread_id, runId: prior.run_id };
      }

      requireChannelPosting(canPostToChannel(room));
      const workflow = await this.channelAgentWorkflowRows(transaction, channelId).where("workflow.id", "=", workflowId).executeTakeFirst();
      if (!workflow?.enabled) throw unavailable();
      if (workflow.audience === "managers" && !await this.canManageChannelWorkflow(transaction, userId, room, workflow.agent_id)) {
        throw new RequestError(403, "You cannot start this workflow.");
      }
      const fields = submittedWorkflowFields(workflow.fields, input.values);
      const body = [workflow.label, ...fields.map(({ label, value }) => `${label}: ${value}`)].join("\n\n");
      if (Array.from(body).length > 8_000) throw new RequestError(400, "Shorten the form responses to fit in one channel message.");
      const sequence = await this.nextSequence(transaction, channelId);
      // Form text does not create mentions. The selected agent is queued explicitly below.
      const { id: threadId } = await transaction.insertInto("messages").values({
        channel_id: channelId, author_id: userId, thread_id: null, idempotency_key: randomUUID(), body, sequence,
      }).returning("id").executeTakeFirstOrThrow();
      const runId = await this.enqueueChannelWorkflowAgent(transaction, userId, channelId, workflow.agent_id, threadId, {
        workflowId, label: workflow.label, prompt: workflow.prompt, fields,
      });
      await transaction.insertInto("channel_agent_workflow_starts").values({
        channel_id: channelId, workflow_id: workflowId, requester_id: userId, idempotency_key: input.idempotencyKey,
        values_digest: valuesDigest, run_id: runId,
      }).execute();
      await this.recordPost(transaction, channelId, sequence, threadId, { authorId: userId });
      return { threadId, runId };
    });
  }

  private builtInAgentConnectors(database: Database) {
    return database.selectFrom("built_in_agent_connectors").selectAll().orderBy("position");
  }

  async builtInAgentAvatar(viewerId: string, avatarId: string, guest: boolean): Promise<RasterImage> {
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

  async setBuiltInAgentAvatar(userId: string, agentId: string, avatar: RasterImage | null): Promise<{ avatarId?: string }> {
    return this.db.transaction().execute(async (transaction) => {
      const { id: workspaceId } = await workspaceForRole(transaction, userId, "admin", { lock: true });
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
      const workspace = await workspaceForRole(transaction, userId, "admin");
      const ownedRooms = this.ownedBuiltInAgentRooms(transaction, workspace.id, userId);
      const channels = await ownedRooms.select(["channel.id", "channel.name"]).where("channel.archived_at", "is", null)
        .where(this.unsharedChannel(sql<string>`channel.id`)).orderBy("channel.name").execute();
      const settings = await this.manageableBuiltInAgents(transaction, workspace.id, userId).orderBy("agent.name").execute();
      const agentIds = settings.map(({ agent_id }) => agent_id);
      const connectors = agentIds.length ? await this.builtInAgentConnectors(transaction).where("agent_id", "in", agentIds).execute() : [];
      const schedules = await channelAgentSchedules.readChannelAgentSchedules(transaction, agentIds);
      const byAgent = new Map<string, BuiltInAgentConnectorRecord[]>();
      for (const connector of connectors) {
        const group = byAgent.get(connector.agent_id);
        if (group) group.push(connector);
        else byAgent.set(connector.agent_id, [connector]);
      }
      return { channels, agents: settings.map((row) => builtInAgentConfig(row, byAgent.get(row.agent_id) ?? [], schedules.get(row.agent_id))) };
    });
  }

  async requireAiProviderAdmin(userId: string): Promise<void> {
    await workspaceForRole(this.db, userId, "admin");
  }

  async requirePersonalAgentModelOwner(userId: string): Promise<void> {
    const workspace = await workspaceForRole(this.db, userId, "owner");
    if (workspace.community_mode) throw new RequestError(403, "Personal agents are unavailable in this community.");
  }

  async personalAgentModel(): Promise<BuiltInAgentProviderInput | null> {
    const settings = await this.db.selectFrom("workspaces").where("demo", "=", false)
      .select(["personal_agent_provider_kind as kind", "personal_agent_model as model"]).executeTakeFirst();
    return settings?.kind && settings.model ? { kind: settings.kind, model: settings.model } : null;
  }

  async workspaceInCommunityMode(): Promise<boolean> {
    const workspace = await this.db.selectFrom("workspaces").select("community_mode").where("demo", "=", false).executeTakeFirst();
    return workspace?.community_mode ?? false;
  }

  async setPersonalAgentModel(userId: string, provider: BuiltInAgentProviderInput): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const workspace = await workspaceForRole(transaction, userId, "owner", { lock: true });
      if (workspace.community_mode) throw new RequestError(403, "Personal agents are unavailable in this community.");
      await transaction.updateTable("workspaces").set({
        personal_agent_provider_kind: provider.kind,
        personal_agent_model: provider.model,
      }).where("id", "=", workspace.id).execute();
    });
  }

  private async authorizeBuiltInAgentConnector(database: Database, userId: string, channelId: string, agentId?: string) {
    const { id: workspaceId } = await workspaceForRole(database, userId, "admin");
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
    const { id: workspaceId } = await workspaceForRole(this.db, userId, "admin");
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
      const { id: workspaceId, community_mode, community_channel_agents_enabled } = await workspaceForRole(transaction, userId, "admin", { lock: true });
      if (community_mode && !community_channel_agents_enabled && input.enabled) {
        throw new RequestError(403, "Channel agents are disabled in this community.");
      }
      const previous = updateId ? await this.managedBuiltInAgent(transaction, workspaceId, userId, updateId) : undefined;
      const maxRunTurns = input.runLimits ? input.runLimits.maxTurns : previous?.max_run_turns ?? null;
      const runTimeoutSeconds = input.runLimits ? input.runLimits.timeoutSeconds : previous?.run_timeout_seconds ?? null;
      const [primary, ...additional] = input.channelIds;
      const channelIds = [primary, ...additional.sort()];
      const requestedSubscriptions: BuiltInAgentRecord["listen_subscriptions"] = input.listenSubscriptions
        ? Object.fromEntries(input.listenSubscriptions.map(({ channelId, events }) => [channelId, events]))
        : previous?.listen_subscriptions ?? {};
      const listenSubscriptions: BuiltInAgentRecord["listen_subscriptions"] = {};
      for (const channelId of channelIds) {
        const events = requestedSubscriptions[channelId];
        if (events?.length) listenSubscriptions[channelId] = builtInAgentListenEvents.filter((event) => events.includes(event));
      }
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
        && isDeepStrictEqual(previous.listen_subscriptions, listenSubscriptions)
        && previous.instructions === input.instructions && previous.web === input.web
        && previous.provider_kind === input.provider.kind && previous.provider_model === input.provider.model
        && previous.max_run_turns === maxRunTurns && previous.run_timeout_seconds === runTimeoutSeconds
        && isDeepStrictEqual(savedConnectors, connectors)) {
        const schedules = await channelAgentSchedules.configureChannelAgentSchedules(transaction, agentId, userId, channelIds, input.schedules);
        return builtInAgentConfig(previous, savedConnectors, schedules);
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
        enabled: input.enabled, instructions: input.instructions, web: input.web, listen_subscriptions: listenSubscriptions,
        provider_kind: input.provider.kind, provider_model: input.provider.model,
        max_run_turns: maxRunTurns, run_timeout_seconds: runTimeoutSeconds,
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
      const schedules = await channelAgentSchedules.configureChannelAgentSchedules(transaction, agentId, userId, channelIds, input.schedules);
      return builtInAgentConfig({ ...settings, channel_ids: channelIds, name: input.name, avatar_id: previous?.avatar_id ?? null }, connectors, schedules);
    });
  }

  claimChannelAgentSchedule() {
    return channelAgentSchedules.claimChannelAgentSchedule(this.db);
  }

  claimChannelAgentTestRun() {
    return channelAgentSchedules.claimChannelAgentTestRun(this.db);
  }

  readChannelAgentScheduleJob(job: channelAgentSchedules.ChannelAgentScheduleJob) {
    return channelAgentSchedules.readChannelAgentScheduleJob(this.db, job);
  }

  mayRunChannelAgentSchedule(job: channelAgentSchedules.ChannelAgentScheduleJob) {
    return channelAgentSchedules.mayRunChannelAgentSchedule(this.db, job);
  }

  finishChannelAgentSchedule(job: channelAgentSchedules.ChannelAgentScheduleJob, output: channelAgentSchedules.ChannelAgentScheduleOutput,
    error?: channelAgentSchedules.ChannelAgentScheduleRunError) {
    return channelAgentSchedules.finishChannelAgentSchedule(this.db, job, output,
      (database, channelId, sequence, messageId) => this.recordPost(database, channelId, sequence, messageId), error);
  }

  recordChannelAgentRunEvent(job: channelAgentSchedules.ChannelAgentScheduleJob, event: channelAgentSchedules.ChannelAgentScheduleEvent) {
    return channelAgentSchedules.recordChannelAgentRunEvent(this.db, job, event);
  }

  private async authorizeChannelAgentRunHistory(database: Database, userId: string, agentId: string, channelId: string) {
    await this.authorizeBuiltInAgentConnector(database, userId, channelId, agentId);
    const grant = await database.selectFrom("agent_channel_grants").select("agent_id")
      .where("channel_id", "=", channelId).where("agent_id", "=", agentId).where("revoked_at", "is", null).executeTakeFirst();
    if (!grant) throw unavailable();
  }

  private async lockChannelAgentRunManagement(database: Database, userId: string, agentId: string, channelId: string) {
    const workspace = await workspaceForRole(database, userId, "admin", { lock: true });
    const channel = await database.selectFrom("channels").select("id").where("id", "=", channelId)
      .where("workspace_id", "=", workspace.id).forUpdate().executeTakeFirst();
    if (!channel) throw unavailable();
    await this.authorizeChannelAgentRunHistory(database, userId, agentId, channelId);
  }

  enqueueChannelAgentTestRun(userId: string, agentId: string, channelId: string, idempotencyKey: string) {
    return this.db.transaction().execute(async (transaction) => {
      await this.lockChannelAgentRunManagement(transaction, userId, agentId, channelId);
      return channelAgentSchedules.enqueueChannelAgentTestRun(transaction, userId, agentId, channelId, idempotencyKey);
    });
  }

  publishChannelAgentTestRun(userId: string, agentId: string, channelId: string, runId: string) {
    return this.db.transaction().execute(async (transaction) => {
      await this.lockChannelAgentRunManagement(transaction, userId, agentId, channelId);
      return channelAgentSchedules.publishChannelAgentTestRun(transaction, userId, agentId, channelId, runId,
        (database, postChannelId, sequence, messageId) => this.recordPost(database, postChannelId, sequence, messageId));
    });
  }

  listChannelAgentRuns(userId: string, agentId: string, channelId: string) {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      await this.authorizeChannelAgentRunHistory(transaction, userId, agentId, channelId);
      return channelAgentSchedules.listChannelAgentRuns(transaction, agentId, channelId, userId);
    });
  }

  readChannelAgentRunTrace(userId: string, agentId: string, channelId: string, runId: string) {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      await this.authorizeChannelAgentRunHistory(transaction, userId, agentId, channelId);
      const trace = await channelAgentSchedules.readChannelAgentRunTrace(transaction, agentId, channelId, runId, userId);
      if (!trace) throw unavailable();
      return trace;
    });
  }

  pruneChannelAgentRuns() {
    return channelAgentSchedules.pruneChannelAgentRuns(this.db);
  }

  private activeBuiltInAgentConversation(database: Database, userId: string, channelId: string, threadId: string) {
    return database.selectFrom("built_in_agent_runs as run")
      .innerJoin("messages as trigger", (join) => join.onRef("trigger.channel_id", "=", "run.channel_id")
        .onRef("trigger.id", "=", "run.trigger_message_id"))
      .where("run.channel_id", "=", channelId).where("run.thread_id", "=", threadId).where("run.requester_id", "=", userId)
      .where("run.listen_event", "is", null)
      .where("run.status", "in", ["queued", "running"]).where("trigger.deleted_at", "is", null)
      .where((eb) => eb.or([
        eb.and([eb("run.workflow_input", "is not", null), eb("trigger.author_id", "=", userId), eb("trigger.thread_id", "is", null)]),
        eb.exists(eb.selectFrom("message_references as mention").select("mention.agent_id")
          .whereRef("mention.channel_id", "=", "run.channel_id").whereRef("mention.message_id", "=", "run.trigger_message_id")
          .whereRef("mention.agent_id", "=", "run.agent_id")),
      ]));
  }

  private async enqueueChannelWorkflowAgent(database: Database, userId: string, channelId: string, agentId: string,
    threadId: string, input: ChannelWorkflowAgentInput) {
    const agent = await this.builtInAgentChannel(database, channelId).where("agent.id", "=", agentId)
      .select("settings.revision").executeTakeFirst();
    if (!agent) throw new RequestError(409, "This workflow’s agent is unavailable in the channel.");
    const run = await database.insertInto("built_in_agent_runs").values({
      agent_id: agentId, channel_id: channelId, thread_id: threadId, trigger_message_id: threadId,
      requester_id: userId, revision: agent.revision, workflow_input: input,
      error: null, claim_id: null, claim_until: null, reply_message_id: null,
    }).returning("id").executeTakeFirstOrThrow();
    return run.id;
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

  private async enqueueListeningAgents(database: Database, userId: string, channelId: string,
    message: { id: string; thread_id: string | null }, sequence: string, event: ChannelAgentListenTrigger, hasAgentMention = false) {
    const threadId = message.thread_id ?? message.id;
    const listeners = hasAgentMention ? [] : await this.builtInAgentChannel(database, channelId)
      .where(sql<boolean>`settings.listen_subscriptions -> channel.id::text ? ${event.type}`)
      .$if(event.type === "thread_reply" || event.type === "channel_message", (query) => query
        .where((eb) => eb.not(eb.exists(eb.selectFrom("built_in_agent_runs as active").select("active.id")
        .whereRef("active.agent_id", "=", "agent.id").where("active.channel_id", "=", channelId)
        .where("active.thread_id", "=", threadId).where("active.listen_event", "is", null)
        .where("active.status", "in", ["queued", "running", "waiting_approval"])))))
      .select(["agent.id", "settings.revision"]).execute();
    if (event.type === "thread_reply" && (listeners.length || hasAgentMention)) {
      // The newest message carries the earlier thread context. Cancel an older unsolicited reply if it is still in flight.
      const pending = database.updateTable("built_in_agent_runs").set({ status: "cancelled", claim_id: null, claim_until: null })
        .where("channel_id", "=", channelId).where("thread_id", "=", threadId)
        .where(sql<boolean>`listen_event ->> 'type' in ('channel_message', 'thread_reply')`)
        .where("status", "in", ["queued", "running"]);
      await (hasAgentMention ? pending : pending.where("agent_id", "in", listeners.map(({ id }) => id))).execute();
    }
    if (!listeners.length) return;
    await database.insertInto("built_in_agent_runs").values(listeners.map((agent) => ({
      agent_id: agent.id, channel_id: channelId, thread_id: threadId, trigger_message_id: message.id,
      requester_id: userId, revision: agent.revision, listen_event: event, listen_event_sequence: sequence,
      error: null, claim_id: null, claim_until: null, reply_message_id: null,
    }))).execute();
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
        .where("run.thread_id", "=", threadId).where("run.listen_event", "is", null)
        .orderBy("run.created_at", "desc").limit(50).execute();
      return await Promise.all(runs.map(async (run) => {
        const agent = run.status === "waiting_approval" && run.requester_id === userId
          && await this.authorizedBuiltInAgentRun(transaction, run);
        const action = agent && canUseChannelAgentConnectors(agent)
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
        .where("run.thread_id", "=", threadId).where("run.requester_id", "=", userId)
        .where("run.listen_event", "is", null)
        .forUpdate("run").executeTakeFirst();
      if (!run) throw unavailable();
      const cancellable = run.status === "queued" || run.status === "running" || run.status === "waiting_approval";
      if (action === "cancel" ? !cancellable : run.status !== "failed" || !run.retryable) {
        throw new RequestError(409, "This agent run has already changed.");
      }
      if (action === "retry") {
        if (await this.hasStartedBuiltInAgentAction(transaction, run.id)) throw new RequestError(409, uncertainAction);
        if (!await this.authorizedBuiltInAgentRun(transaction, run)) {
          throw new RequestError(409, run.workflow_input ? "This agent or its workflow submission is no longer available."
            : "This agent or its original mention is no longer available.");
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
      const candidate = await transaction.selectFrom("built_in_agent_runs as run")
        .leftJoin("built_in_agent_settings as settings", (join) => join
          .onRef("settings.agent_id", "=", "run.agent_id").onRef("settings.revision", "=", "run.revision"))
        .select(["run.id", "settings.max_run_turns", "settings.run_timeout_seconds"])
        .where((eb) => eb.or([eb("run.status", "=", "queued"),
          eb.and([eb("run.status", "=", "running"), eb("run.claim_until", "<", sql<Date>`clock_timestamp()`)])]))
        .where(sql<boolean>`(coalesce(run.listen_event ->> 'type' not in ('thread_reply', 'channel_message'), true)
          or run.created_at <= clock_timestamp() - interval '2 seconds')`)
        .orderBy(sql<boolean>`run.listen_event is not null`).orderBy("run.created_at").orderBy("run.id").limit(1)
        .forUpdate("run").skipLocked().executeTakeFirst();
      if (!candidate) return undefined;
      const limits = channelAgentRunLimits(candidate.max_run_turns, candidate.run_timeout_seconds, false);
      const claim_id = randomUUID();
      const run = await transaction.updateTable("built_in_agent_runs").where("id", "=", candidate.id)
        .set({ status: "running", claim_id, claim_started_at: sql<Date>`clock_timestamp()`,
          claim_until: channelAgentClaimDeadline(limits.timeoutMs) })
        .returning(["id", "channel_id", "thread_id", "requester_id"]).executeTakeFirstOrThrow();
      return { ...run, claim_id, limits };
    });
  }

  private async authorizedBuiltInAgentRun(database: Database, run: BuiltInAgentRunRecord) {
    const query = this.builtInAgentChannel(database, run.channel_id)
      .innerJoin("workspace_members as requester", (join) => join
        .onRef("requester.workspace_id", "=", "settings.workspace_id").on("requester.user_id", "=", run.requester_id))
      .innerJoin("channel_members as membership", (join) => join
        .onRef("membership.channel_id", "=", "channel.id").onRef("membership.user_id", "=", "requester.user_id"))
      .innerJoin("messages as trigger", (join) => join.onRef("trigger.channel_id", "=", "channel.id").on("trigger.id", "=", run.trigger_message_id))
      .innerJoin("messages as root", (join) => join.onRef("root.channel_id", "=", "channel.id").on("root.id", "=", run.thread_id))
      .where("agent.id", "=", run.agent_id).where("settings.revision", "=", run.revision)
      .where("trigger.deleted_at", "is", null).where("root.deleted_at", "is", null).where("root.forum_closed", "=", false)
      .where("requester.revoked_at", "is", null);
    const event = run.listen_event;
    let eligible = query;
    if (!event) {
      eligible = query.where((eb) => run.workflow_input
        ? eb.and([eb("workspace.community_mode", "=", false), eb("trigger.author_id", "=", run.requester_id), eb("trigger.thread_id", "is", null)])
        : eb.exists(eb.selectFrom("message_references").select("agent_id")
          .where("message_id", "=", run.trigger_message_id).where("agent_id", "=", run.agent_id)));
    } else {
      const claimStartedAt = run.status === "running" ? run.claim_started_at : null;
      eligible = query.where(sql<boolean>`settings.listen_subscriptions -> channel.id::text ? ${event.type}`)
        .where(sql<boolean>`${run.created_at}::timestamptz > coalesce(${claimStartedAt}::timestamptz, clock_timestamp()) - interval '5 minutes'`)
        .where(sql<boolean>`coalesce(trigger.thread_id, trigger.id) = root.id`);
      if (event.type === "member_join") {
        eligible = eligible.whereRef("workspace.join_announcement_channel_id", "=", "channel.id").where("channel.visibility", "=", "workspace")
          .where("trigger.system_kind", "=", "workspace_join").where("trigger.workspace_join_user_id", "=", run.requester_id);
      } else if (event.type !== "reaction") {
        eligible = eligible.where("trigger.author_id", "=", run.requester_id);
        if (event.type === "message_edit") eligible = eligible.where("trigger.edit_version", "=", event.editVersion);
      }
    }
    return eligible
      .selectAll("settings").select(["agent.name", "trigger.sequence as trigger_sequence", "channel.name as channel_name", "channel.visibility",
        "workspace.community_mode", "requester.role as requester_role"])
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
      const agent = run && await this.authorizedBuiltInAgentRun(transaction, run);
      if (!run || run.steering_version !== steeringVersion || !agent || !canUseChannelAgentConnectors(agent)) return false;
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
    if (!agent || !canUseChannelAgentConnectors(agent)) throw new RequestError(409, changedApproval);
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
      const agent = run && await this.authorizedBuiltInAgentRun(transaction, run);
      if (!agent || !canUseChannelAgentConnectors(agent)) return null;
      const latest = await this.builtInAgentApprovals(transaction, job.id).executeTakeFirst();
      if (latest?.id !== approvalId || latest.steering_version !== run.steering_version
        || !isDeepStrictEqual(latest.action, action)) return null;
      const started = await transaction.updateTable("agent_tool_approvals")
        .set({ decision: "started", checkpoint: null, action: null, draft_edits: null }).where("id", "=", approvalId)
        .where("decision", "=", "approved").where("expires_at", ">", sql<Date>`clock_timestamp()`).returning("id").executeTakeFirst();
      return started ? latest.draft_edits ?? {} : null;
    });
  }

  async mayRunBuiltInAgent(job: BuiltInAgentJob, needsConnectors = false): Promise<boolean> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const run = await this.currentBuiltInAgentJob(transaction, job);
      const agent = run && await this.authorizedBuiltInAgentRun(transaction, run);
      return Boolean(agent && (!needsConnectors || canUseChannelAgentConnectors(agent)));
    });
  }

  async readBuiltInAgentJob(job: BuiltInAgentJob) {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const run = await this.currentBuiltInAgentJob(transaction, job);
      const agent = run && await this.authorizedBuiltInAgentRun(transaction, run);
      if (!run || !agent) return undefined;
      const listenEvent = run.listen_event;
      const recent = transaction.selectFrom("messages").select("id").where("channel_id", "=", run.channel_id)
        .where("sequence", "<", run.listen_event_sequence ?? agent.trigger_sequence)
        .where("deleted_at", "is", null).orderBy("sequence", "desc").limit(channelAgentHistoryLimit);
      const recentMessages = listenEvent && run.thread_id === run.trigger_message_id
        ? recent.where("thread_id", "is", null)
        : recent.where("thread_id", "=", run.thread_id);
      const messages = await selectMessages(transaction, false).where("messages.channel_id", "=", run.channel_id)
        .where((eb) => eb.or([
          eb("messages.id", "in", [run.thread_id, run.trigger_message_id]),
          ...(listenEvent?.type !== "member_join" ? [eb("messages.id", "in", recentMessages)] : []),
        ])).orderBy("messages.sequence").execute();
      const trigger = messages.find(({ id }) => id === run.trigger_message_id);
      const root = messages.find(({ id }) => id === run.thread_id);
      if (!trigger || !root) return undefined;
      const thread = root.id === trigger.id ? undefined : builtInAgentMessageOf(root, 4_000);
      const precedingReplies = recentAgentMessages(messages.filter(({ id }) => id !== root.id && id !== trigger.id)
        .map((reply) => builtInAgentMessageOf(reply)), channelAgentHistoryLimit);
      const request = builtInAgentMessageOf(trigger, 8_000);
      const eventActor = listenEvent?.type === "member_join" || listenEvent?.type === "reaction"
        ? await transaction.selectFrom("user").select("name").where("id", "=", run.requester_id).executeTakeFirstOrThrow()
        : undefined;
      const event = listenEvent ? { ...listenEvent, message: request,
        ...(listenEvent.type === "member_join" && { memberName: eventActor?.name }),
        ...(listenEvent.type === "reaction" && { actorName: eventActor?.name }),
      } : undefined;
      const connectors = listenEvent || !canUseChannelAgentConnectors(agent) ? []
        : await this.builtInAgentConnectors(transaction).where("agent_id", "=", run.agent_id).execute();
      return { agent, thread, precedingReplies, request, connectors, workflow: run.workflow_input, event,
        steeringVersion: run.steering_version };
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

  async finishBuiltInAgentRun(job: BuiltInAgentJob, output: BuiltInAgentOutput | "requeue",
    steeringVersion?: number) {
    await this.db.transaction().execute(async (transaction) => {
      // Use the same channel lock as posts and channel access changes. The claim is
      // checked again under a row lock immediately before the reply is written.
      const channel = await transaction.selectFrom("channels").select("id").where("id", "=", job.channel_id).forUpdate().executeTakeFirst();
      if (!channel) return;
      const candidate = await this.currentBuiltInAgentJob(transaction, job);
      if (!candidate) return;
      if (typeof output === "object" && "body" in output) {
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
      const failed = typeof output === "object" && "error" in output;
      if (!agent || requeue || failed) {
        const started = await this.hasStartedBuiltInAgentAction(transaction, run.id);
        const update = !agent ? { status: "cancelled", error: "The agent or conversation is no longer available." } as const
          : started ? { status: "failed", error: uncertainAction, retryable: false } as const
          : !requeue && failed ? { status: "failed", ...output } as const
          : { status: "queued", error: null } as const;
        await result.set({ ...release, ...update }).execute();
        if (update.status !== "queued" || steeringChanged) await this.closeBuiltInAgentApprovals(transaction, [run.id]);
        return;
      }
      if (output === "skip") {
        await result.set({ ...release, status: "skipped" }).execute();
        return;
      }
      let replyMessageId: string | null = null;
      if (output.body) {
        const sequence = await this.nextSequence(transaction, run.channel_id);
        const message = await transaction.insertInto("messages").values({
          channel_id: run.channel_id, agent_id: run.agent_id, thread_id: run.thread_id,
          idempotency_key: run.id, body: output.body, sequence,
        }).returning("id").executeTakeFirstOrThrow();
        await this.recordPost(transaction, run.channel_id, sequence, message.id);
        replyMessageId = message.id;
      }
      if (run.listen_event && output.reaction) {
        const reaction = await transaction.insertInto("message_reactions").values({
          channel_id: run.channel_id, message_id: run.trigger_message_id, agent_id: run.agent_id,
          user_id: null, emoji: output.reaction, custom_emoji_id: null,
        }).onConflict((conflict) => conflict.doNothing()).returning("message_id").executeTakeFirst();
        if (reaction) await this.recordReactionUpdate(transaction, run.channel_id, run.trigger_message_id);
      }
      await result.set({ ...release, status: "succeeded", reply_message_id: replyMessageId }).execute();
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
    return database.selectFrom("agents").select(["id", "name", "created_at", "revoked_at", "public_channel_workspace_id"])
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
      .select(["channel.id", "channel.workspace_id", "channel.archived_at"]).where("member.user_id", "=", ownerId)
      .where("channel.workspace_id", "in", workspaces.map(({ workspace_id }) => workspace_id))
      .where("channel.id", "in", channelIds).where(isRoomChannel).execute();
    if (channels.length !== channelIds.length) throw unavailable();
    return channels;
  }

  private async lockManagedAgentChannels(database: Database, ownerId: string, { channelIds, allPublicChannels }: Required<AgentChannelSelection>) {
    const channels = await this.lockAgentChannels(database, ownerId, channelIds);
    const workspace = await this.requireCommunityAgentStaff(database, ownerId);
    const publicWorkspaceId = allPublicChannels ? workspace.id : null;
    if (publicWorkspaceId && channels.some((channel) => channel.workspace_id !== publicWorkspaceId)) throw unavailable();
    return { channels, publicWorkspaceId };
  }

  async createManagedAgent(ownerId: string, name: string, selection: Required<AgentChannelSelection>): Promise<IssuedAgent> {
    return this.db.transaction().execute(async (transaction) => {
      const { channelIds } = selection;
      const { channels, publicWorkspaceId } = await this.lockManagedAgentChannels(transaction, ownerId, selection);
      for (const channel of channels) requireWritableChannel(channel);
      const token = newAgentToken();
      const row = await transaction.insertInto("agents").values({ owner_id: ownerId, name, secret_digest: digestSecret(token),
        scopes: [...agentScopes], public_channel_workspace_id: publicWorkspaceId })
        .returning(["id", "name", "created_at", "revoked_at", "public_channel_workspace_id"]).executeTakeFirstOrThrow();
      if (channelIds.length) {
        await transaction.insertInto("agent_channel_grants").values(channelIds.map((channel_id) => ({ channel_id, agent_id: row.id }))).execute();
      }
      return { agent: managedAgentOf({ ...row, channel_ids: channelIds }), token };
    });
  }

  private async lockOwnedAgent(database: Database, ownerId: string, agentId: string) {
    const agent = await database.selectFrom("agents").select("id").where("id", "=", agentId)
      .where("owner_id", "=", ownerId).where("built_in", "=", false).forUpdate().executeTakeFirst();
    if (!agent) throw unavailable();
    // Read the grants after locking; a concurrent edit may just have committed.
    return this.managedAgents(database, ownerId).where("id", "=", agentId).executeTakeFirstOrThrow();
  }

  async setAgentChannels(ownerId: string, agentId: string, selection: Required<AgentChannelSelection>): Promise<ManagedAgentConnection> {
    return this.db.transaction().execute(async (transaction) => {
      const { channelIds } = selection;
      const { channels, publicWorkspaceId } = await this.lockManagedAgentChannels(transaction, ownerId, selection);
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
      if (agent.public_channel_workspace_id !== publicWorkspaceId) {
        await transaction.updateTable("agents").set({ public_channel_workspace_id: publicWorkspaceId }).where("id", "=", agentId).execute();
      }
      return managedAgentOf({ ...agent, channel_ids: channelIds, public_channel_workspace_id: publicWorkspaceId });
    });
  }

  private async lockAgentCredential(database: Database, ownerId: string, agentId: string, channelId?: string) {
    const channels = await this.lockAgentChannels(database, ownerId, channelId ? [channelId] : []);
    const agent = await this.lockOwnedAgent(database, ownerId, agentId);
    if (channelId) {
      if (agent.public_channel_workspace_id) {
        const eligible = await this.agentRoomEligibility(database).where("agents.id", "=", agentId)
          .where("channel.id", "=", channelId).select("agents.id").executeTakeFirst();
        if (!eligible) throw unavailable();
        throw new RequestError(409, "Manage this agent in Preferences because it has access to all public channels.");
      }
      if (!agent.channel_ids.includes(channelId)) throw unavailable();
      requireWritableChannel(channels[0]!);
      if (agent.channel_ids.length > 1) throw new RequestError(409, "Manage this multi-channel agent in Preferences.");
    }
    return agent;
  }

  async rotateManagedAgent(ownerId: string, agentId: string, channelId?: string): Promise<IssuedAgent> {
    return this.db.transaction().execute(async (transaction) => {
      const agent = await this.lockAgentCredential(transaction, ownerId, agentId, channelId);
      await this.requireCommunityAgentStaff(transaction, ownerId);
      const token = newAgentToken();
      await transaction.updateTable("agents").set({ secret_digest: digestSecret(token), revoked_at: null,
        scopes: sql<AgentScope[]>`case when 'channels:read' = any(scopes) then scopes else array_append(scopes, 'channels:read') end`,
      })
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

  private async requireCommunityAgentStaff(database: Database, userId: string) {
    const workspace = await workspaceForRole(database, userId, "member", { allowDemo: true });
    if (restrictsCommunityMember(workspace.community_mode, workspace.role)) {
      throw new RequestError(403, "Only staff can manage agent credentials in this community.");
    }
    return workspace;
  }

  private communityAgentAllowed() {
    return sql<boolean>`not exists (
      select 1 from workspace_members wm join workspaces w on w.id = wm.workspace_id
      where wm.user_id = agents.owner_id and wm.revoked_at is null and wm.role = 'member' and w.community_mode
    )`;
  }

  async createAgentOAuthGrant(ownerId: string, { agentId, clientId, clientName, scopes }: AgentOAuthGrantInput): Promise<AgentOAuthGrant> {
    const allowedScopes = agentOAuthScopes.filter((scope) => scopes.includes(scope));
    const name = clientName.replace(/\p{Cc}/gu, " ").trim().slice(0, 160) || "MCP client";
    if (!clientId || clientId.length > 2048 || !allowedScopes.length) {
      throw new RequestError(400, "Choose at least one bot permission for this MCP client.");
    }
    return this.db.transaction().execute(async (transaction) => {
      await this.lockAgentChannels(transaction, ownerId, []);
      await this.requireCommunityAgentStaff(transaction, ownerId);
      await this.lockOwnedAgent(transaction, ownerId, agentId);
      const grant = await transaction.insertInto("agent_oauth_grants").values({
        agent_id: agentId, client_id: clientId, client_name: name, scopes: allowedScopes,
      }).returningAll().executeTakeFirstOrThrow();
      return agentOAuthGrantOf(grant);
    });
  }

  async listAgentOAuthGrants(ownerId: string): Promise<AgentOAuthGrant[]> {
    const grants = await this.db.selectFrom("agent_oauth_grants as credential")
      .innerJoin("agents", "agents.id", "credential.agent_id").selectAll("credential")
      .where("agents.owner_id", "=", ownerId).where("agents.built_in", "=", false)
      .where("credential.revoked_at", "is", null).orderBy("credential.created_at").orderBy("credential.id").execute();
    return grants.map(agentOAuthGrantOf);
  }

  async revokeAgentOAuthGrant(ownerId: string, grantId: string): Promise<void> {
    await this.db.transaction().execute(async (transaction) => {
      const grant = await transaction.selectFrom("agent_oauth_grants as credential")
        .innerJoin("agents", "agents.id", "credential.agent_id").select("credential.agent_id")
        .where("agents.owner_id", "=", ownerId).where("agents.built_in", "=", false)
        .where("credential.id", "=", grantId).forUpdate("agents").executeTakeFirst();
      if (!grant) throw unavailable();
      await transaction.updateTable("agent_oauth_grants").set({ revoked_at: sql<Date>`clock_timestamp()` })
        .where("id", "=", grantId).where("revoked_at", "is", null).execute();
    });
  }

  async activeAgentOAuthGrant(grantId: string, ownerId: string, clientId: string): Promise<AgentOAuthGrant> {
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(grantId)) throw new RequestError(401, "Invalid bot authorization.");
    const grant = await this.db.selectFrom("agent_oauth_grants as credential")
      .innerJoin("agents", "agents.id", "credential.agent_id").selectAll("credential")
      .where("credential.id", "=", grantId).where("credential.client_id", "=", clientId).where("credential.revoked_at", "is", null)
      .where("agents.owner_id", "=", ownerId).where("agents.built_in", "=", false).where(this.communityAgentAllowed())
      .where((filter) => filter.exists(filter.selectFrom("workspace_members as membership").select("membership.workspace_id")
        .whereRef("membership.user_id", "=", "agents.owner_id").where("membership.revoked_at", "is", null))).executeTakeFirst();
    if (!grant) throw new RequestError(401, "Invalid bot authorization.");
    return agentOAuthGrantOf(grant);
  }

  async authenticateAgentOAuth({ grantId, ownerId, clientId, scopes, expiresAt }: VerifiedAgentOAuthAccess): Promise<AgentPrincipal> {
    if (!(expiresAt.getTime() > Date.now())) throw new RequestError(401, "Bot authorization expired.");
    const grant = await this.activeAgentOAuthGrant(grantId, ownerId, clientId);
    const effectiveScopes = effectiveAgentOAuthScopes(grant.scopes, scopes);
    if (!effectiveScopes.length) throw new RequestError(401, "Invalid bot authorization.");
    return { id: grant.agentId, ownerId, scopes: effectiveScopes, oauth: { grantId, clientId, expiresAt } };
  }

  async authenticateAgent(token: string): Promise<AgentPrincipal> {
    if (!agentTokenPattern.test(token)) throw new RequestError(401, "Invalid agent credential.");
    const credentialDigest = digestSecret(token);
    const agent = await this.db.selectFrom("agents").select(["id", "owner_id", "scopes"])
      .where("secret_digest", "=", credentialDigest).where("revoked_at", "is", null)
      .where(this.communityAgentAllowed()).executeTakeFirst();
    if (!agent) throw new RequestError(401, "Invalid agent credential.");
    const scopes: AgentScope[] = [...agent.scopes];
    if (scopes.includes("channels:read") && !scopes.includes("mentions:read")) scopes.push("mentions:read");
    return { id: agent.id, ownerId: agent.owner_id, scopes, credentialDigest };
  }

  private agentChannelAccess(database: Database, agent: AgentPrincipal, scope: AgentScope) {
    scope = agentOperationScope(agent, scope);
    requireAgentScope(agent, scope);
    return this.agentRoomEligibility(database)
      .where("agents.id", "=", agent.id).where("agents.owner_id", "=", agent.ownerId)
      .where(liveAgentCredential(agent, scope)).where(this.communityAgentAllowed());
  }

  private async authorizeAgent(
    database: Database, agent: AgentPrincipal, channelId: string, scope: AgentScope, writing = false,
  ) {
    const query = this.agentChannelAccess(database, agent, scope).where("channel.id", "=", channelId)
      .innerJoin("user as owner", "owner.id", "agents.owner_id")
      .select(["agents.id", "agents.name", "agents.public_channel_workspace_id",
        "owner.id as owner_id", "owner.name as owner_name", "membership.role", "workspace_member.role as workspace_role",
        "channel.kind", "channel.posting_policy"]);
    const locked = writing ? await this.lockChannel(database, channelId) : undefined;
    // Serialize writes by this agent across channels for its per-agent idempotency keys.
    if (writing) {
      await database.selectFrom("agents").select("id").where("id", "=", agent.id).forUpdate().executeTakeFirst();
    }
    // A grant may have been removed while waiting for the agent lock.
    const access = await query.executeTakeFirst();
    if (!access) throw unavailable();
    if (locked) {
      requireWritableChannel(locked);
      if (access.public_channel_workspace_id) {
        // Messages and handoffs retain this channel-agent FK after policy access ends.
        await database.insertInto("agent_channel_grants").values({ channel_id: channelId, agent_id: agent.id,
          revoked_at: sql<Date>`clock_timestamp()` }).onConflict((conflict) => conflict.doNothing()).execute();
      }
    }
    return { author: agentAuthor(access.id, access.name, access.owner_id, access.owner_name),
      kind: access.kind, canPost: canPostToChannel(access) };
  }

  async readAgentMentionEvents(agent: AgentPrincipal, channelIds: string[] | undefined, after: string | null, since?: Date) {
    requireAgentScope(agent, "mentions:read");
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (database) => {
      const current = await database.selectFrom("agents").select("mention_sequence")
        .where("id", "=", agent.id).where("owner_id", "=", agent.ownerId)
        .where(liveAgentCredential(agent, "mentions:read")).where(this.communityAgentAllowed()).executeTakeFirst();
      if (!current) throw unavailable();
      let channels = this.agentChannelAccess(database, agent, "mentions:read").select("channel.id");
      if (channelIds) {
        channels = channels.where("channel.id", "in", channelIds);
        if ((await channels.execute()).length !== channelIds.length) throw unavailable();
      }

      const events = database.selectFrom("agent_mention_events as event").innerJoin("messages", (join) => join
        .onRef("messages.id", "=", "event.message_id").onRef("messages.channel_id", "=", "event.channel_id"))
        .where("event.agent_id", "=", agent.id).where("event.channel_id", "in", channels)
        .where("messages.deleted_at", "is", null).where("messages.author_id", "is not", null)
        .select(["event.id", "event.sequence", "event.channel_id", "event.channel_sequence", "event.message_id",
          "event.created_at", "messages.thread_id", "messages.author_id as requester_id"]).$narrowType<{ requester_id: NotNull }>();
      return readAgentEventBatch(events, current.mention_sequence, after, since);
    });
  }

  async readAgentMessageEvents(agent: AgentPrincipal, channelId: string, after: string | null, since?: Date) {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (database) => {
      const channel = await this.agentChannelAccess(database, agent, "channels:read").where("channel.id", "=", channelId)
        .select("channel.event_sequence").executeTakeFirst();
      if (!channel) throw unavailable();
      const events = selectMessages(database, false).innerJoin("channel_events as event", (join) => join
        .onRef("event.subject_id", "=", "messages.id").onRef("event.channel_id", "=", "messages.channel_id"))
        .where("event.channel_id", "=", channelId).where("event.kind", "=", "message.created").where("event.viewer_id", "is", null)
        .where("messages.deleted_at", "is", null)
        .select(["event.id as event_id", "event.channel_id", "event.sequence as event_sequence", "event.created_at as event_at"]);
      const batch = await readAgentEventBatch(events, channel.event_sequence, after, since);
      const rows: AgentMessageEventRow[] = batch.rows.map((row) => {
        const author = savedAuthor(row);
        return { id: row.event_id, sequence: row.event_sequence, channel_id: row.channel_id, channel_sequence: row.event_sequence,
          message_id: row.id, thread_id: row.thread_id, created_at: row.event_at, body: row.body,
          authorId: author.id, authorKind: author.kind ?? "person" };
      });
      return { ...batch, rows };
    });
  }

  private async agentThread(
    database: Database, agent: AgentPrincipal, threadId: string, scope: AgentScope, writing = false,
  ): Promise<{ channelId: string; author: ChatAuthor }> {
    const root = await database.selectFrom("messages")
      .select("messages.channel_id").where("messages.id", "=", threadId)
      .where("messages.thread_id", "is", null)
      .where("messages.channel_id", "in", this.agentChannelAccess(database, agent, scope).select("channel.id"))
      .where(visibleMessage("messages")).executeTakeFirst();
    if (!root) throw unavailable();
    const { author } = await this.authorizeAgent(database, agent, root.channel_id, scope, writing);
    return { channelId: root.channel_id, author };
  }

  async authorizeAgentTyping(agent: AgentPrincipal, threadId: string): Promise<{ channelId: string; author: ChatAuthor }> {
    const thread = await this.agentChannelAccess(this.db, agent, "threads:reply")
      .innerJoin("messages", "messages.channel_id", "channel.id")
      .innerJoin("user as owner", "owner.id", "agents.owner_id")
      .where("channel.archived_at", "is", null)
      .where("messages.forum_closed", "=", false)
      .where("messages.id", "=", threadId).where("messages.thread_id", "is", null).where(visibleMessage("messages"))
      .select(["messages.channel_id", "agents.id", "agents.name", "owner.id as owner_id", "owner.name as owner_name"])
      .executeTakeFirst();
    if (!thread) throw unavailable();
    return { channelId: thread.channel_id, author: agentAuthor(thread.id, thread.name, thread.owner_id, thread.owner_name) };
  }

  async readAgentChannelHistory(agent: AgentPrincipal, channelId: string,
    page: { before?: number; beforeMessageId?: string }): Promise<AgentChannelHistory> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      await this.authorizeAgent(transaction, agent, channelId, "channels:read");
      const anchor = page.beforeMessageId && await this.historyTarget(transaction, channelId, { kind: "messages", id: page.beforeMessageId });
      const { rows, before } = await selectHistoryPage(transaction, channelId, null, {
        before: anchor ? cursorOf(anchor.sequence) : page.before,
      });
      return { messages: await projectMessages(transaction, channelId, rows), nextCursor: before ?? null };
    });
  }

  async readAgentThread(agent: AgentPrincipal, threadId: string, after = 0, throughMessageId?: string): Promise<AgentThread> {
    return this.db.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
      const { channelId } = await this.agentThread(transaction, agent, threadId, "threads:read");
      const root = await selectMessages(transaction, false).where("messages.id", "=", threadId).executeTakeFirstOrThrow();
      const anchor = throughMessageId && await this.historyTarget(transaction, channelId, { kind: "messages", id: throughMessageId });
      if (anchor && anchor.id !== threadId && anchor.thread_id !== threadId) throw unavailable();
      const base = selectMessages(transaction, false).where("messages.channel_id", "=", channelId)
        .where("messages.thread_id", "=", threadId).where("messages.sequence", ">", String(after))
        .where("messages.deleted_at", "is", null);
      const rows = await (anchor ? base.where("messages.sequence", "<=", anchor.sequence) : base)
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

      await this.checkThread(transaction, channelId, input.threadId, true);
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
    return this.db.transaction().execute(async (transaction) => {
      const candidate = await transaction.selectFrom("agent_handoffs")
        .select("agent_handoffs.channel_id").where("agent_handoffs.id", "=", handoffId)
        .where("agent_handoffs.recipient_id", "=", agent.ownerId)
        .where("agent_handoffs.channel_id", "in", this.agentChannelAccess(transaction, agent, "handoffs:pick_up").select("channel.id")).executeTakeFirst();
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

  async postAsAgent(agent: AgentPrincipal, input: AgentPostInput | AgentReplyInput): Promise<ChatMessage> {
    return this.db.transaction().execute(async (transaction) => {
      let channelId: string;
      let author: ChatAuthor;
      let title: string | null = null;
      let linkedHandoff: string | null = null;
      if (input.threadId === null) {
        channelId = input.channelId;
        const access = await this.authorizeAgent(transaction, agent, channelId, "channels:write", true);
        author = access.author;
        requireChannelPosting(access.canPost);
        if (access.kind === "forum") title = normalizeForumPostTitle(input.title);
        else if (input.title !== undefined) throw new RequestError(400, "Only new forum posts can have a title.");
      } else {
        ({ channelId, author } = await this.agentThread(transaction, agent, input.threadId, "threads:reply", true));
        linkedHandoff = input.handoffId ?? null;
      }
      const previous = await transaction.selectFrom("messages")
        .leftJoin("agent_handoffs as completion", "completion.reply_message_id", "messages.id")
        .selectAll("messages").select("completion.id as completed_handoff")
        .where("messages.agent_id", "=", agent.id).where("messages.is_handoff", "=", false)
        .where("messages.idempotency_key", "=", input.idempotencyKey).executeTakeFirst();
      if (previous) {
        if ((input.threadId === null && (previous.deleted_at || !matchesForumTitle(previous, title)))
          || previous.channel_id !== channelId || previous.thread_id !== input.threadId || previous.body !== input.body
          || previous.completed_handoff !== linkedHandoff) {
          throw new RequestError(409, "This send ID is already associated with another message.");
        }
        return messageOf(previous, author);
      }

      await this.checkThread(transaction, channelId, input.threadId, true);
      if (linkedHandoff && input.threadId !== null) {
        const handoff = await transaction.selectFrom("agent_handoffs").select("reply_message_id")
          .where("id", "=", linkedHandoff).where("channel_id", "=", channelId).where("thread_id", "=", input.threadId)
          .where("picked_up_agent_id", "=", agent.id).executeTakeFirst();
        if (!handoff) throw unavailable();
        if (handoff.reply_message_id) throw new RequestError(409, "This handoff already has a reply.");
      }

      const sequence = await this.nextSequence(transaction, channelId);
      const message = await transaction.insertInto("messages").values({
        channel_id: channelId, agent_id: agent.id, body: input.body, thread_id: input.threadId, forum_title: title,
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
      if (membership.community_mode) throw new RequestError(403, "Webhooks are unavailable in this community.");
      if (membership.kind === "forum") throw new RequestError(422, "Webhooks are unavailable in forum channels.");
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
      if (membership.community_mode) throw new RequestError(403, "Webhooks are unavailable in this community.");
      const secret = randomBytes(32).toString("base64url");
      const row = await transaction.updateTable("channel_webhooks")
        .set({ secret_digest: digestSecret(secret), rotated_at: new Date() })
        .where("id", "=", webhookId).where("channel_id", "=", membership.channel_id)
        .where("deleted_at", "is", null)
        .returning(["id", "name", "created_at", "rotated_at"]).executeTakeFirst();
      if (!row) throw new RequestError(404, "Webhook not found.");
      await this.revokeWebhookDecisions(transaction, webhookId);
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
      await this.revokeWebhookDecisions(transaction, webhookId);
    });
  }

  // Called under the same channel lock as posting, credential rotation and clicks.
  private async revokeWebhookDecisions(transaction: Database, webhookId: string) {
    await transaction.updateTable("messages")
      .set({ decision: sql`jsonb_set(decision, '{live,revoked}', 'true')` })
      .where("webhook_id", "=", webhookId).where("live_request_id", "is not", null)
      .where(sql<boolean>`decision->'live'->>'choiceId' is null and (decision->'live'->>'expiresAt')::timestamptz > clock_timestamp()`).execute();
    await transaction.updateTable("messages")
      .set({ decision: sql`decision || '{"revoked":true}'::jsonb` })
      .where("webhook_id", "=", webhookId).where("decision_request_id", "is not", null)
      .where(sql<boolean>`decision->>'choiceId' is null and (decision->>'expiresAt')::timestamptz > clock_timestamp()`).execute();
  }

  private async decisionUpdated(transaction: Database, channelId: string, messageId: string) {
    const sequence = await this.nextSequence(transaction, channelId);
    await transaction.insertInto("channel_events").values({
      channel_id: channelId, sequence, kind: "message.updated", subject_id: messageId, viewer_id: null,
    }).execute();
  }

  async integrationDecision(webhookId: string, secret: string, requestId: string,
    operation: "read" | "revoke" | { event: import("@eldstad/protocol").DecisionEvent }
      | { text: string; spec: DecisionSpec; parent?: { id: string; choice: string } }) {
    return this.db.transaction().execute(async transaction => {
      const webhook = await this.lockWebhook(transaction, webhookId, secret);
      // lockWebhook serializes both ID namespaces, moderation and member clicks.
      const messages = transaction.selectFrom("messages").select(["id", "body", "decision", "deleted_at", "live_request_id"])
        .where("webhook_id", "=", webhookId).where("channel_id", "=", webhook.channel_id);
      const previous = await messages.where(eb => eb.or([
        eb("decision_request_id", "=", requestId), eb("live_request_id", "=", requestId),
      ])).executeTakeFirst();
      const child = previous?.live_request_id === requestId;
      let record: DecisionRecord | null | undefined = child ? previous?.decision?.live : previous?.decision;
      let messageId = previous?.id;
      function conflict(): never { throw new RequestError(409, "idempotency_conflict"); }
      if (typeof operation === "object" && "event" in operation) {
        const live = previous?.decision?.live;
        if (!child || !live || !previous?.decision) throw unavailable();
        const { event } = operation;
        const history = live.events.filter(item => item.eventId === event.eventId);
        const duplicate = history.find(item => item.stage === event.stage);
        if (duplicate) {
          if (duplicate.text !== event.text) conflict();
        } else {
          if (event.stage === "exit" ? history[0]?.stage !== "start" :
              history.length || decisionView(live).state !== "pending") conflict();
          live.events.push(event);
          await transaction.updateTable("messages").set({ decision: previous.decision }).where("id", "=", previous.id).execute();
          await this.decisionUpdated(transaction, webhook.channel_id, previous.id);
        }
      } else if (typeof operation === "object") {
        const { text, spec, parent } = operation;
        if (text.includes(secret) || spec.heading?.includes(secret) || spec.choices.some(choice => choice.label.includes(secret))) {
          throw new RequestError(400, "Invalid decision request.");
        }
        const original = parent && await messages.where("decision_request_id", "=", parent.id).executeTakeFirst();
        if (parent && (!original?.decision || original.decision.choiceId !== parent.choice ||
            original.decision.actorId !== spec.actorId || (original.live_request_id && original.live_request_id !== requestId))) conflict();
        if (previous && (child !== !!parent || (parent && original?.id !== previous.id))) conflict();
        if (previous) {
          if (!record || (child ? previous.decision?.live?.text : previous.body) !== text || record.heading !== spec.heading ||
              record.actorId !== spec.actorId || record.expiresAt !== spec.expiresAt ||
              !isDeepStrictEqual(record.choices, spec.choices)) throw new RequestError(409, "idempotency_conflict");
        } else {
          await this.memberChannel(transaction, spec.actorId, webhook.channel_id);
          const ttl = Date.parse(spec.expiresAt) - Date.now();
          if (ttl <= 0 || ttl > 86400000) throw new RequestError(400, "Invalid deadline.");
          record = { ...spec, choiceId: null, decidedAt: null, revoked: false };
          if (original?.decision) {
            messageId = original.id;
            original.decision.live = { ...record, requestId, text, events: [] };
            await transaction.updateTable("messages").set({ decision: original.decision, live_request_id: requestId })
              .where("id", "=", messageId).execute();
            await this.decisionUpdated(transaction, webhook.channel_id, messageId);
          } else {
            const sequence = await this.nextSequence(transaction, webhook.channel_id);
            const message = await transaction.insertInto("messages").values({
              channel_id: webhook.channel_id, webhook_id: webhookId, author_id: null, body: text,
              slack_content: { text: [{ type: "text", text }], cards: [] }, idempotency_key: randomUUID(),
              decision_request_id: requestId, decision: record, thread_id: null, sequence,
            }).returning("id").executeTakeFirstOrThrow();
            messageId = message.id;
            await this.recordPost(transaction, webhook.channel_id, sequence, messageId);
          }
        }
      }
      if (!record || !messageId || previous?.deleted_at) throw unavailable();
      if (operation === "revoke" && decisionView(record).state === "pending") {
        record.revoked = true;
        await transaction.updateTable("messages").set({ decision: previous!.decision }).where("id", "=", messageId).execute();
        await this.decisionUpdated(transaction, webhook.channel_id, messageId);
      }
      const { state, choiceId, expiresAt } = decisionView(record);
      return { requestId, messageId, state, choiceId, expiresAt, actorId: choiceId ? record.actorId : null, decidedAt: record.decidedAt };
    });
  }

  async messageDecision(userId: string, messageId: string, choiceId?: string, requestId?: string) {
    return this.db.transaction().execute(async transaction => {
      const target = await transaction.selectFrom("messages").select("channel_id")
        .where("id", "=", messageId).where("decision_request_id", "is not", null).executeTakeFirst();
      if (!target) throw unavailable();
      if (choiceId) await this.lockChannel(transaction, target.channel_id);
      const access = this.visibleChannelMemberships(transaction).where("membership.user_id", "=", userId)
        .where("channel.id", "=", target.channel_id).where("channel.archived_at", "is", null)
        .where("workspace.community_mode", "=", false).select("channel.id");
      if (!await (choiceId ? access.forShare() : access).executeTakeFirst()) throw unavailable();
      const row = await transaction.selectFrom("messages").select("decision")
        .where("id", "=", messageId).where("deleted_at", "is", null).executeTakeFirst();
      const record = row?.decision;
      if (!record) throw unavailable();
      if (!choiceId) return decisionView(record, userId);
      const active = requestId ? record.live : record;
      if (!active || (requestId && record.live?.requestId !== requestId)) throw new RequestError(409, "Stale request.");
      if (active.actorId !== userId) throw new RequestError(403, "This request belongs to another member.");
      if (!active.choices.some(choice => choice.id === choiceId)) throw new RequestError(400, "Unknown choice.");
      const targetDecision = requestId ? sql`decision->'live'` : sql`decision`;
      const updated = sql<DecisionRecord>`(${targetDecision}) || jsonb_build_object('choiceId', ${choiceId}::text, 'decidedAt', statement_timestamp())`;
      const result = await transaction.updateTable("messages")
        .set({ decision: requestId ? sql`jsonb_set(decision, '{live}', ${updated})` : updated })
        .where("id", "=", messageId).where("deleted_at", "is", null)
        .where(sql<boolean>`(${targetDecision})->>'choiceId' is null and (${targetDecision})->>'revoked' = 'false'
          and ((${targetDecision})->>'expiresAt')::timestamptz > clock_timestamp()`)
        .returning("decision").executeTakeFirst();
      if (!result?.decision) throw new RequestError(409, "This request is closed.");
      await this.decisionUpdated(transaction, target.channel_id, messageId);
      return decisionView(result.decision, userId);
    });
  }

  private async lockWebhook(transaction: Database, webhookId: string, secret: string) {
    const digest = digestSecret(secret);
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
    const workspace = await transaction.selectFrom("workspaces").select("community_mode").where("id", "=", channel.workspace_id).executeTakeFirstOrThrow();
    if (workspace.community_mode) throw new RequestError(403, "invalid_token");
    if (channel.archived_at) throw new RequestError(409, "channel_archived");
    return { channel_id: webhook.channel_id };
  }

  async postWebhook(webhookId: string, secret: string, input: WebhookPost): Promise<string> {
    return this.db.transaction().execute(async (transaction) => {
      const webhook = await this.lockWebhook(transaction, webhookId, secret);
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
        .leftJoin("user as person", "person.id", "reaction.user_id")
        .leftJoin("agents as agent", "agent.id", "reaction.agent_id")
        .leftJoin("built_in_agent_avatars as agent_avatar", "agent_avatar.agent_id", "agent.id")
        .leftJoin("workspace_emojis as custom", "custom.id", "reaction.custom_emoji_id")
        .leftJoin("workspace_members as membership", (join) => join.onRef("membership.user_id", "=", "person.id")
          .on("membership.workspace_id", "=", channel.workspace_id).on("membership.revoked_at", "is", null))
        .leftJoin("user_avatars as avatar", "avatar.user_id", "membership.user_id")
        .where("reaction.channel_id", "=", channelId).where("reaction.message_id", "=", messageId)
        .select(["reaction.emoji", "reaction.agent_id",
          sql<string>`coalesce(person.id, agent.id::text)`.as("id"),
          sql<string>`coalesce(person.name, agent.name)`.as("name"),
          sql<string | null>`coalesce(avatar.id, agent_avatar.id)`.as("avatar_id"),
          "custom.id as custom_id", "custom.name as custom_name", "custom.retired_at as custom_retired_at"])
        .orderBy("reaction.emoji").orderBy("name").orderBy("id").execute();

      const groups = new Map<MessageReactionEmoji, MessageReactionPeople>();
      for (const row of rows) {
        const person = { ...chatPerson(row.id, row.name, row.avatar_id), ...(row.agent_id && { kind: "agent" as const }) };
        const group = groups.get(row.emoji);
        if (group) group.people.push(person);
        else groups.set(row.emoji, { ...reactionEmojiOf(row), people: [person] });
      }
      return [...groups.values()];
    });
  }

  async setReaction(userId: string, selectedChannelId: string, messageId: string, input: SetReactionInput): Promise<MessageReaction[]> {
    return this.db.transaction().execute(async (transaction) => {
      const { channel_id: channelId, workspaceId, community_mode, community_channel_agents_enabled, isDirect } =
        await this.lockMemberChannel(transaction, userId, selectedChannelId);
      const message = await transaction.selectFrom("messages").select(["id", "thread_id"])
        .where("channel_id", "=", channelId).where("id", "=", messageId).where("deleted_at", "is", null).executeTakeFirst();
      if (!message) throw unavailable();

      let emoji: string;
      let customEmojiName: string | undefined;
      const customId = input.customEmojiId ?? null;
      if (input.customEmojiId !== undefined) {
        const custom = await transaction.selectFrom("workspace_emojis").select(["retired_at", "name"])
          .where("workspace_id", "=", workspaceId).where("id", "=", input.customEmojiId).forShare().executeTakeFirst();
        if (!custom) throw unavailable();
        if (input.reacted && custom.retired_at) throw new RequestError(409, "This custom emoji has been retired.");
        emoji = `custom:${input.customEmojiId}`;
        customEmojiName = custom.name;
      } else {
        emoji = input.emoji;
      }

      const changed = input.reacted
        ? await transaction.insertInto("message_reactions")
          .values({ channel_id: channelId, message_id: messageId, user_id: userId, emoji, custom_emoji_id: customId })
          .onConflict((conflict) => conflict.columns(["channel_id", "message_id", "emoji", "user_id"]).doNothing())
          .returning("message_id").executeTakeFirst()
        : await transaction.deleteFrom("message_reactions").where("channel_id", "=", channelId)
          .where("message_id", "=", messageId).where("user_id", "=", userId).where("emoji", "=", emoji)
          .returning("message_id").executeTakeFirst();
      if (changed) {
        const sequence = await this.recordReactionUpdate(transaction, channelId, messageId);
        if (!isDirect && (!community_mode || community_channel_agents_enabled)) {
          await this.enqueueListeningAgents(transaction, userId, channelId, message, sequence, {
            type: "reaction", emoji: customEmojiName ? `:${customEmojiName}:` : emoji, added: input.reacted,
          });
        }
      }

      const reactions = await selectReactions(transaction, channelId, userId).where("reaction.message_id", "=", messageId).execute();
      return reactions.map(reactionOf);
    });
  }

  private async recordReactionUpdate(database: Database, channelId: string, messageId: string) {
    const sequence = await this.nextSequence(database, channelId);
    await database.insertInto("channel_events").values({
      channel_id: channelId, sequence, kind: "reaction.updated", subject_id: messageId, viewer_id: null,
    }).execute();
    return sequence;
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

  private selectSavedMessages(database: Database, userId: string, target?: { channelId: string; messageId: string }) {
    const visible = this.visibleChannelLabels(database, userId);
    const saved = database.selectFrom("saved_messages as saved").where("saved.user_id", "=", userId);
    const scoped = target ? saved.where("saved.channel_id", "=", target.channelId).where("saved.message_id", "=", target.messageId) : saved;
    // Keep the unique message lookup correlated so PostgreSQL can start from the viewer's bookmarks.
    return scoped.innerJoinLateral(selectMessages(database)
      .where("messages.channel_id", "=", sql.ref<string>("saved.channel_id"))
      .where("messages.id", "=", sql.ref<string>("saved.message_id"))
      .where("messages.deleted_at", "is", null).limit(1).as("message"), (join) => join.onTrue())
      .innerJoin(visible.as("saved_channel"), "saved_channel.id", "saved.channel_id")
      .selectAll("message")
      .select(["saved.saved_at", "saved_channel.name as channel_name", "saved_channel.is_direct"]);
  }

  async listSavedMessages(userId: string): Promise<SavedMessage[]> {
    const rows = await this.selectSavedMessages(this.db, userId)
      .orderBy("saved.saved_at", "desc").orderBy("saved.message_id", "desc").execute();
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
      const row = await this.selectSavedMessages(transaction, userId, { channelId, messageId }).executeTakeFirst();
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
    const channelId = selectedChannelId ?? (await this.memberChannel(this.db, user.id)).id;
    const result = await this.readReceipts(channelId, {
      userId: user.id, threadId: input.threadId?.toLowerCase() ?? null, through: input.through, defaultChannel: selectedChannelId === undefined,
    });
    if (result instanceof RequestError) throw result;
    return result;
  }

  private async writeReadReceipts(channelId: string, receipts: ReadReceipt[]): Promise<(number | RequestError)[]> {
    const accessError = (receipt: ReadReceipt) => receipt.defaultChannel
      ? new RequestError(403, "You do not have access to this channel.") : unavailable();
    return this.db.transaction().execute(async (transaction) => {
      const eligible = this.visibleChannelMemberships(transaction).select("membership.user_id")
        .where("membership.channel_id", "=", channelId).where("membership.user_id", "in", [...new Set(receipts.map(({ userId }) => userId))]);
      // Share the lock with posts and explicit mark-unread so event cursors still follow commit order.
      const channel = await transaction.selectFrom("channels").select("id").where("id", "=", channelId)
        .where((filter) => filter.exists(eligible)).forUpdate().executeTakeFirst();
      if (!channel) return receipts.map(accessError);
      const members = new Set((await eligible.forShare("membership").execute()).map(({ user_id }) => user_id));

      const { rows } = await sql<{ position: string | null; thread_exists: boolean; target_exists: boolean }>`
        select position.through_sequence as position, root.id is not null as thread_exists, target.id is not null as target_exists
        from unnest(${receipts.map(({ userId }) => userId)}::text[], ${receipts.map(({ threadId }) => threadId)}::uuid[],
          ${receipts.map(({ through }) => String(through))}::bigint[]) with ordinality as receipt(user_id, thread_id, through, ordinal)
        left join read_positions position on position.channel_id = ${channelId} and position.user_id = receipt.user_id
          and position.topic_id = coalesce(receipt.thread_id, ${channelId}::uuid)
        left join messages root on root.channel_id = ${channelId} and root.id = receipt.thread_id
          and root.thread_id is null and ${visibleMessage("root")}
        left join messages target on target.channel_id = ${channelId} and target.sequence = receipt.through
          and target.thread_id is not distinct from receipt.thread_id
        order by receipt.ordinal`.execute(transaction);
      const scopes = new Map<string, ReadReceiptScope>();
      const results = receipts.map((receipt, index) => {
        const { userId, threadId, through } = receipt;
        if (!members.has(userId)) return accessError(receipt);
        const row = rows[index];
        if (threadId && !row.thread_exists) return new RequestError(404, "That thread does not exist in this channel.");
        const key = `${userId}:${threadId ?? channelId}`;
        const previous = scopes.get(key);
        const current = previous?.position ?? cursorOf(row.position ?? "0");
        if (through > current && !row.target_exists) return new RequestError(400, "That read position is outside this conversation.");
        const position = Math.max(current, through);
        scopes.set(key, { userId, threadId, position, requestedThrough: Math.max(previous?.requestedThrough ?? 0, through),
          changed: Boolean(previous?.changed || position > current) });
        return position;
      });

      const changed = [...scopes.values()].filter((scope) => scope.changed);
      if (changed.length) {
        await transaction.insertInto("read_positions").values(changed.map(({ userId, threadId, position }) => ({
          channel_id: channelId, user_id: userId, topic_id: threadId ?? channelId, through_sequence: position,
        }))).onConflict((conflict) => conflict.columns(["channel_id", "user_id", "topic_id"])
          .doUpdateSet((update) => ({ through_sequence: update.ref("excluded.through_sequence") }))).execute();
        const { event_sequence } = await transaction.updateTable("channels").set("event_sequence", sql`event_sequence + ${changed.length}::bigint`)
          .where("id", "=", channelId).returning("event_sequence").executeTakeFirstOrThrow();
        const previousSequence = BigInt(event_sequence) - BigInt(changed.length);
        await transaction.insertInto("channel_events").values(changed.map(({ userId, threadId }, index) => ({
          channel_id: channelId, sequence: String(previousSequence + BigInt(index + 1)),
          kind: "read.updated", subject_id: threadId ?? channelId, viewer_id: userId,
        }))).execute();
      }

      const valid = [...scopes.values()];
      if (valid.length) await sql`
        update message_mention_recipients as mention set unread_edit = false
        from messages, unnest(${valid.map(({ userId }) => userId)}::text[], ${valid.map(({ threadId }) => threadId)}::uuid[],
          ${valid.map(({ requestedThrough }) => String(requestedThrough))}::bigint[]) as receipt(user_id, thread_id, through)
        where mention.channel_id = ${channelId} and mention.unread_edit and mention.user_id = receipt.user_id
          and messages.channel_id = mention.channel_id and messages.id = mention.message_id
          and messages.thread_id is not distinct from receipt.thread_id and messages.sequence <= receipt.through`.execute(transaction);
      return results;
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
