export interface ChatPerson {
  id: string;
  name: string;
  avatarId?: string;
}

export const profileFieldLimits = { title: 80, team: 80, email: 120, phone: 40, about: 500 } as const;
export type ProfileDetails = Record<keyof typeof profileFieldLimits, string>;

export interface MemberProfile extends ChatPerson {
  details: ProfileDetails;
}

export interface ChatUser extends ChatPerson {
  email: string;
  guest?: boolean;
}

export interface ReleaseUpdateStatus {
  currentVersion: string | null;
  latestVersion: string | null;
  status: "available" | "current" | "unavailable" | "unversioned";
}

export type WorkspaceRole = "owner" | "admin" | "member";
export type ChannelCreationPolicy = "everyone" | "admins" | "owners";

export interface CustomWorkspaceRole {
  id: string;
  name: string;
  handle: string;
  memberIds: string[];
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  logoId?: string;
  role: WorkspaceRole;
  communityMode?: true;
  communityChannelAgentsEnabled?: true;
  canManageMembers: boolean;
  canManageSettings: boolean;
}

export interface WorkspaceSettings {
  workspace: WorkspaceSummary;
  defaultChannelId: string;
  channelCreationPolicy: ChannelCreationPolicy;
  channels: { id: string; name: string }[];
}

export interface UpdateWorkspaceSettingsInput {
  name: string;
  defaultChannelId: string;
  channelCreationPolicy?: ChannelCreationPolicy;
  communityMode?: boolean;
  communityChannelAgentsEnabled?: boolean;
}

export interface WorkspaceCommunityLinks {
  rulesUrl?: string;
  privacyUrl?: string;
  abuseContactUrl?: string;
}

export interface WorkspaceCommunityJoinSettings extends WorkspaceCommunityLinks {
  rulesText?: string;
  privacyText?: string;
}

export interface WorkspaceCommunityJoinPage extends WorkspaceCommunityLinks {
  name: string;
  rulesHosted?: true;
  privacyHosted?: true;
}

export const communityPolicyTextLimit = 12_000;
export const communityPolicyPaths = {
  rules: "/community/rules",
  privacy: "/community/privacy",
} as const;
export type CommunityPolicyKind = keyof typeof communityPolicyPaths;

export interface WorkspaceCommunityPolicyPage {
  name: string;
  text: string;
}

export { communityLinkLimit, normalizeCommunityLink } from "./community-links.js";

export interface WorkspaceMember {
  id: string;
  name: string;
  email: string;
  role: WorkspaceRole;
  joinedAt: string;
  revokedAt: string | null;
}

export interface WorkspaceInvite {
  id: string;
  email: string;
  createdAt: string;
  expiresAt: string;
}

export type WorkspaceInviteEmailDelivery = "sent" | "unavailable" | "limited" | "failed";

export interface WorkspaceInviteInput {
  email: string;
  sendEmail?: boolean;
}

export interface WorkspaceInviteResponse {
  invite: WorkspaceInvite;
  url: string;
  emailDelivery?: WorkspaceInviteEmailDelivery;
}

export const moderationReasonLimit = 1000;
export const moderationResolutionActions = ["dismiss", "resolve", "hide_message", "revoke_member", "hide_message_and_revoke_member"] as const;
export type ModerationResolutionAction = typeof moderationResolutionActions[number];
export type ModerationReportStatus = "open" | "resolved";

export interface ModerationReportInput {
  reason: string;
  target: { kind: "message"; channelId: string; messageId: string } | { kind: "profile"; memberId: string };
}

export interface ModerationResolutionInput {
  action: ModerationResolutionAction;
  reason: string;
}

type ModerationPerson = Pick<ChatPerson, "id" | "name">;

export interface ModerationReport {
  id: string;
  reporter: ModerationPerson;
  target: {
    kind: "message";
    member: ModerationPerson;
    message: { id: string; body: string; createdAt: string; hasAttachments: boolean; canHide: boolean };
  } | {
    kind: "profile";
    member: ModerationPerson;
    profile: Pick<ProfileDetails, "title" | "team" | "about">;
  };
  reason: string;
  createdAt: string;
  canRevokeMember: boolean;
  resolution?: ModerationResolutionInput & { moderator: ModerationPerson; resolvedAt: string };
}

export interface ModerationReportsResponse {
  reports: ModerationReport[];
  nextCursor?: string;
}

export interface ModerationReviewPost {
  id: string;
  channelId: string;
  channelName: string;
  body: string;
  createdAt: string;
}

export interface ModerationReportReview {
  report: ModerationReport;
  reportedChannelName?: string;
  posts: ModerationReviewPost[];
  nextCursor?: string;
}

export type WorkspaceSignupMode = "invite" | "open" | "domains";
export const workspaceSignupChallengeAction = "signup";
export const maxWorkspaceInviteDays = 365;
export const maxWorkspaceInviteJoins = 10_000;
export const maxWorkspaceSignupDomains = 50;

export interface WorkspaceInviteLink {
  id: string;
  createdAt: string;
  expiresAt: string;
  maxJoins: number;
  joinCount: number;
  revokedAt: string | null;
}

export interface WorkspaceJoining {
  mode: WorkspaceSignupMode;
  allowedDomains?: string[];
  canChangeMode: boolean;
  emailConfigured: boolean;
  googleConfigured?: boolean;
  links: WorkspaceInviteLink[];
  joinAnnouncements: { channelId: string | null; channels: { id: string; name: string }[] };
}

export type ChannelVisibility = "workspace" | "private";
export const channelKinds = ["chat", "forum"] as const;
export type ChannelKind = typeof channelKinds[number];
export const forumPostTitleMaxLength = 120;
export const forumTagNameMaxLength = 30;
export const forumPostTagLimit = 5;
export const forumChannelTagLimit = 20;
export const channelPostingPolicies = ["everyone", "moderators"] as const;
export type ChannelPostingPolicy = typeof channelPostingPolicies[number];

export interface CreateChannelInput {
  name: string;
  description?: string;
  visibility: ChannelVisibility;
  kind?: ChannelKind;
  groupId?: string;
}

export interface ChannelSettingsInput {
  name: string;
  description: string;
  postingPolicy?: ChannelPostingPolicy;
}

export type ConversationLinkKind = "threads" | "messages" | "handoffs";
export const maxDirectMessageRecipients = 7;

export interface ChatChannel {
  id: string;
  name: string;
  description: string;
  visibility: ChannelVisibility;
  kind?: ChannelKind;
  postingPolicy: ChannelPostingPolicy;
  canPost: boolean;
  canManageSettings: boolean;
  canManageForum?: boolean;
  canManageWebhooks: boolean;
  canManageMembers: boolean;
  canShare: boolean;
  unread?: boolean;
  unreadCursor?: number;
  archivedAt?: string;
  sharedWith?: string;
  direct?: ({ peerId: string; avatarId?: string } | { participants: ChatPerson[] }) & {
    unread: boolean;
    sidebarClosed?: boolean;
    latestMessage?: { body: string; createdAt: string };
  };
}

export interface ChannelAgentWorkflowField {
  id: string;
  label: string;
  kind: "short_text" | "long_text" | "choice";
  required: boolean;
  options?: string[];
}

export interface ChannelAgentWorkflowInput {
  agentId: string;
  label: string;
  placement: "header" | "menu";
  audience: "members" | "managers";
  enabled: boolean;
  prompt: string;
  fields: ChannelAgentWorkflowField[];
}

export interface ChannelAgentWorkflow extends Omit<ChannelAgentWorkflowInput, "prompt"> {
  id: string;
  agentName: string;
  canStart: boolean;
  canManage: boolean;
  prompt?: string;
}

export interface ChannelAgentWorkflowSnapshot {
  workflows: ChannelAgentWorkflow[];
  availableAgents: { id: string; name: string }[];
  canManage: boolean;
}

export interface StartChannelAgentWorkflowInput {
  idempotencyKey: string;
  values: Record<string, string>;
}

export interface ChannelAgentWorkflowRun {
  threadId: string;
  runId: string;
}

export type ChannelSupportCaseImpact = "individual" | "team" | "service";

export interface ChannelSupportWorkflowInput {
  agentId: string;
  label: string;
  placement: "header" | "menu";
  audience: "members" | "managers";
  askImpact: boolean;
  enabled: boolean;
}

export interface ChannelSupportWorkflow extends ChannelSupportWorkflowInput {
  id: string;
  agentName: string;
  canStart: boolean;
  canManage?: boolean;
}

export interface ChannelSupportCase {
  threadId: string;
  workflowId?: string;
  workflowLabel?: string;
  canManage?: boolean;
  number: number;
  subject: string;
  description: string;
  impact?: ChannelSupportCaseImpact;
  status: "open" | "in_progress" | "resolved";
  requester: { id: string; name: string };
  assignee?: { id: string; name: string };
  createdAt: string;
}

export interface CreateChannelSupportCaseInput {
  workflowId?: string;
  subject: string;
  description: string;
  impact?: ChannelSupportCaseImpact;
  idempotencyKey: string;
}

export interface ChannelSupportWorkflowSnapshot {
  workflow: ChannelSupportWorkflow | null;
  workflows: ChannelSupportWorkflow[];
  availableAgents: { id: string; name: string }[];
  canManage: boolean;
  canStart: boolean;
  cases: ChannelSupportCase[];
}

export interface WorkspaceChannelGroup {
  id: string;
  name: string;
  canManage: boolean;
  channels: string[];
}

export interface ReorderChannelGroupsInput {
  expectedGroupIds: string[];
  groupIds: string[];
}

export interface ChatChannelDirectory {
  workspace: WorkspaceSummary;
  channels: ChatChannel[];
  channelGroups: WorkspaceChannelGroup[];
  archivedChannels?: ChatChannel[];
  directMessages?: ChatChannel[];
  defaultChannelId: string;
  canCreateChannel: boolean;
  profileVersion: string;
}

export interface ChatChannelDirectoryState {
  rooms: { id: string; unread: boolean; archived: boolean; unreadCursor?: number }[];
  directMessages?: ChatChannel[];
  defaultChannelId: string;
  profileVersion: string;
}

export interface ChannelMemberChoice {
  id: string;
  name: string;
  role: "owner" | "member" | null;
}

export interface ChannelPerson extends ChatPerson {
  workspaceName?: string;
  role: "owner" | "member" | "guest";
}

export interface ChannelPeople {
  people: ChannelPerson[];
}

export interface FederationShare {
  id: string;
  state: "pending" | "active";
  expiresAt: string;
  peerName?: string;
}

export type FederationSide = "host" | "partner";
export type FederationRelationshipState = "pending" | "approving" | "active" | "declining" | "declined"
  | "disconnecting" | "disconnected" | "expired";
export type FederationParticipantState = "invited" | "joining" | "active" | "removing" | "removed" | "declined" | "expired";

export interface FederationParticipant {
  id: string;
  userId?: string;
  name: string;
  removable?: boolean;
  side: FederationSide;
  state: FederationParticipantState;
}

export interface FederationRelationship {
  id: string;
  side: FederationSide;
  state: FederationRelationshipState;
  channelId?: string;
  channelName: string;
  channelDescription: string;
  peerName: string;
  peerOrigin: string;
  expiresAt: string;
  closedAt?: string;
  closedBy?: string;
  canInvite: boolean;
  members: FederationParticipant[];
}

export interface FederationManagement {
  installationId: string;
  peers: { id: string; origin: string }[];
  relationships: FederationRelationship[];
  invitees: { id: string; name: string; email: string }[];
}

export interface FederationInvitation {
  id: string;
  side: FederationSide;
  state: "invited" | "joining";
  channelName: string;
  channelDescription: string;
  workspaceName: string;
  expiresAt: string;
}

export interface FederationChannel {
  id: string;
  name: string;
  description: string;
  origin: string;
  workspaceName: string;
  canPost?: boolean;
}

export interface FederationPending {
  idempotencyKey: string;
  body: string;
  threadId: string | null;
  status: "pending" | "rejected";
  delayed?: boolean;
  error?: string;
}

export interface ChatAuthor extends ChatPerson {
  kind?: "person" | "integration" | "agent" | "system";
  owner?: { id: string; name: string };
  workspaceName?: string;
  guest?: boolean;
}

export const agentScopes = ["threads:read", "channels:write", "handoffs:send", "handoffs:pick_up", "channels:read"] as const;
export type AgentScope = typeof agentScopes[number] | "mentions:read" | "threads:reply";

export const agentOAuthScopes = ["mentions:read", "channels:read", "channels:write", "threads:reply", "handoffs:send", "handoffs:pick_up"] as const;
export type AgentOAuthScope = typeof agentOAuthScopes[number];
export const agentOAuthConsentScopes = [...agentOAuthScopes, "offline_access"] as const;
export type AgentOAuthConsentScope = typeof agentOAuthConsentScopes[number];

export interface AgentOAuthGrant {
  id: string;
  agentId: string;
  clientId: string;
  clientName: string;
  scopes: AgentOAuthScope[];
  createdAt: string;
}

export interface AgentConnection {
  id: string;
  name: string;
  channelId: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface AgentCredentials {
  agent: AgentConnection;
  token: string;
  mcpUrl: string;
}

export interface AgentChannelSelection {
  channelIds?: string[];
  allPublicChannels?: boolean;
}

export interface ManagedAgentConnection extends Omit<AgentConnection, "channelId"> {
  channelIds: string[];
  allPublicChannels?: true;
}

export interface ManagedAgentDirectory {
  agents: ManagedAgentConnection[];
  mcpUrl: string;
}

export interface ManagedAgentCredentials extends Omit<AgentCredentials, "agent"> {
  agent: ManagedAgentConnection;
}

export interface AgentOAuthConsentDetails {
  clientName: string;
  clientOrigin?: string;
  scopes: AgentOAuthConsentScope[];
  agents: ManagedAgentConnection[];
}

export type AgentOAuthConsentResponse = AgentOAuthConsentDetails | { signInRequired: true };

export type AgentOAuthConsentDecision = { request: string } & (
  { accept: false } | { accept: true; agentId: string; scopes: AgentOAuthConsentScope[] }
);

export interface ChatHandoff {
  id: string;
  threadId: string;
  messageId: string;
  recipient: { id: string; name: string };
  summary: string;
  request: string;
  references: string[];
  state: "pending" | "picked_up" | "replied";
  pickedUpBy?: ChatAuthor;
  pickedUpAt?: string;
  replyMessageId?: string;
}

export type SlackSpan =
  | { type: "text" | "bold" | "italic" | "strike" | "code"; text: string }
  | { type: "link"; text: string; href: string };

export interface SlackImage {
  url: string;
  alt?: string;
}

export type SlackPart =
  | { type: "heading" | "text" | "context"; text: SlackSpan[]; thumbnail?: SlackImage }
  | { type: "fields"; fields: SlackSpan[][]; thumbnail?: SlackImage }
  | { type: "image"; image: SlackImage; compact?: true }
  | { type: "divider" }
  | { type: "link"; label: string; href: string };

export interface SlackCard {
  parts: SlackPart[];
  color?: string;
  thumbnail?: SlackImage;
}

export interface SlackMessageContent {
  text: SlackSpan[];
  cards: SlackCard[];
}

export interface ChannelWebhook {
  id: string;
  name: string;
  createdAt: string;
  rotatedAt: string | null;
}

export interface WebhookCredentials {
  webhook: ChannelWebhook;
  url: string;
}

export const reactionEmojis = ["👍", "👀", "✅"] as const;
export type MessageReactionEmoji = string;

export const workspaceEmojiNamePattern = /^[a-z0-9][a-z0-9_-]{1,31}$/;

export interface WorkspaceEmoji {
  id: string;
  name: string;
  retired?: true;
}

export interface MessageReaction {
  emoji: MessageReactionEmoji;
  customEmoji?: WorkspaceEmoji;
  count: number;
  reacted: boolean;
}

export interface MessageReactionPeople {
  emoji: MessageReactionEmoji;
  customEmoji?: WorkspaceEmoji;
  people: ChatAuthor[];
}

export type SetReactionInput = { reacted: boolean } & (
  { emoji: MessageReactionEmoji; customEmojiId?: never } | { emoji?: never; customEmojiId: string }
);

export interface SetMessagePinInput {
  pinned: boolean;
}

export const attachmentMaxBytes = 20 * 1024 * 1024;
export const attachmentMaxPerMessage = 5;

export interface ChatAttachment {
  id: string;
  name: string;
  size: number;
  contentType: string;
  preview: boolean;
}

export const messageReferenceLimit = 20;

export interface MessageReference {
  kind: "user" | "channel" | "role" | "agent";
  id: string;
  /** UTF-16 offsets into the message body, with an exclusive end. */
  start: number;
  end: number;
}

export const composerDraftTextLimit = 4000;

export interface ComposerDraftContent {
  text: string;
  references?: MessageReference[];
}

export interface SyncedComposerDraft {
  scope: string;
  revision: number;
  content: ComposerDraftContent | null;
}

export interface MessageReferenceChoices {
  users: ChatPerson[];
  channels: { id: string; name: string }[];
  roles?: { id: string; name: string; handle: string; memberCount: number }[];
  agents?: { id: string; name: string }[];
}

export type AiProviderKind = "openai" | "opper";

export interface AiProvider {
  kind: AiProviderKind;
  baseUrl: string;
  configured: boolean;
}

export interface BuiltInAgentProviderInput {
  kind: AiProviderKind;
  model: string;
}

export interface PersonalAgentModelSettings {
  provider: BuiltInAgentProviderInput | null;
}

export interface BuiltInAgentConnectorInput {
  url: string;
  /** Empty uses automatic discovery. Non-empty keeps a previously saved read-only selection. */
  tools: string[];
  token?: string;
  auth?: "none" | "bearer" | "oauth";
  oauthFlowId?: string;
}

export const maxBuiltInAgentConnectors = 8;
export const maxBuiltInAgentChannels = 50;
export const maxBuiltInAgentInstructionsLength = 12_016;
export const maxChannelAgentSchedulePromptLength = 4_000;
export const builtInAgentListenEvents = ["channel_message", "thread_reply", "member_join", "reaction", "message_edit"] as const;
export type BuiltInAgentListenEvent = (typeof builtInAgentListenEvents)[number];

export interface BuiltInAgentListenSubscription {
  channelId: string;
  events: BuiltInAgentListenEvent[];
}

export interface BuiltInAgentConnectorTool {
  name: string;
  title?: string;
  description?: string;
  readOnly: boolean;
}

export interface ChannelAgentScheduleInput {
  channelId: string;
  recurrence: "daily" | "weekdays" | "weekly";
  time: string;
  timeZone: string;
  weekday?: number;
  prompt?: string;
  paused: boolean;
}

export interface ChannelAgentSchedule extends ChannelAgentScheduleInput {
  nextRunAt: string | null;
  lastRun?: { at: string; error?: string };
}

export type ScheduledChannelAgentRunErrorCode =
  | "turn_limit" | "run_timeout" | "model_timeout" | "rate_limited" | "provider_credentials"
  | "provider_unavailable" | "connector_unavailable" | "access_revoked" | "publication_failed" | "interrupted" | "unexpected";

export interface ScheduledChannelAgentRun {
  id: string;
  trigger: "schedule" | "test";
  scheduledFor: string;
  startedAt: string;
  finishedAt?: string;
  status: "queued" | "running" | "succeeded" | "failed" | "interrupted";
  provider: AiProviderKind;
  model: string;
  turns: number;
  maxTurns: number;
  timeoutMs: number;
  error?: { code: ScheduledChannelAgentRunErrorCode; message: string };
  messageId?: string;
  publishedAt?: string;
}

export type ScheduledChannelAgentPageReadReason = "invalid_url" | "link_not_allowed" | "fetch_failed";

export interface ScheduledChannelAgentRunEvent {
  id: number;
  at: string;
  type: "model_started" | "model_finished" | "tool_started" | "tool_finished";
  turn?: number;
  tool?: string;
  durationMs?: number;
  outcome?: "succeeded" | "failed" | "blocked";
  page?: { url?: string; reason?: ScheduledChannelAgentPageReadReason };
}

export interface ScheduledChannelAgentRunTrace {
  run: ScheduledChannelAgentRun;
  events: ScheduledChannelAgentRunEvent[];
  preview?: { body: string; canPublish: boolean };
}

export const builtInAgentRunLimitBounds = {
  maxTurns: { min: 1, max: 100 },
  timeoutSeconds: { min: 5, max: 600 },
} as const;

export const builtInAgentRunDefaults = { maxTurns: 5, scheduledMaxTurns: 50, timeoutSeconds: 55 } as const;

export interface BuiltInAgentRunLimits {
  maxTurns: number | null;
  timeoutSeconds: number | null;
}

export interface BuiltInAgentConfigInput {
  name: string;
  instructions: string;
  channelId?: string;
  channelIds?: string[];
  listenSubscriptions?: BuiltInAgentListenSubscription[];
  schedules?: ChannelAgentScheduleInput[];
  enabled: boolean;
  provider: BuiltInAgentProviderInput;
  runLimits?: BuiltInAgentRunLimits;
  web: boolean;
  connectors: BuiltInAgentConnectorInput[];
}

export interface BuiltInAgentConfig extends Omit<BuiltInAgentConfigInput, "connectors" | "schedules"> {
  id: string;
  channelId: string;
  channelIds: string[];
  listenSubscriptions: BuiltInAgentListenSubscription[];
  schedules?: ChannelAgentSchedule[];
  avatarId?: string;
  connectors: (Pick<BuiltInAgentConnectorInput, "url" | "tools"> & {
    hasToken: boolean;
    oauthStatus?: "connected" | "reconnect";
  })[];
}

export interface BuiltInAgentSettings {
  agents: BuiltInAgentConfig[];
  channels: { id: string; name: string }[];
  providers: AiProvider[];
}

export interface AgentApprovalDraftField {
  key: string;
  label: string;
  kind: "text" | "multiline" | "recipients";
  format?: "email";
  maxLength?: number;
  minLength?: number;
  minItems?: number;
  maxItems?: number;
}

export interface AgentApprovalDraft {
  fields: AgentApprovalDraftField[];
}

export type AgentApprovalDraftEdits = Record<string, string | string[]>;

export interface AgentToolApproval {
  id: string;
  server: string;
  tool: string;
  arguments: Record<string, unknown>;
  expiresAt: string;
  draft?: AgentApprovalDraft;
}

export interface BuiltInAgentRun {
  id: string;
  triggerMessageId: string;
  name: string;
  status: "queued" | "running" | "waiting_approval" | "succeeded" | "failed" | "cancelled" | "skipped";
  error: string | null;
  replyMessageId: string | null;
  canManage: boolean;
  canRetry?: boolean;
  approval?: AgentToolApproval;
}

/** Retain references in unchanged text on either side of a single edit. */
export function carryMessageReferences<Reference extends MessageReference>(
  before: string, after: string, references: readonly Reference[],
): Reference[] {
  if (!references.length || before === after) return [...references];
  const comparableLength = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < comparableLength && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < comparableLength - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) {
    suffix += 1;
  }
  const shift = after.length - before.length;
  return references.flatMap((reference) => {
    if (reference.end <= prefix) return [reference];
    if (reference.start < before.length - suffix) return [];
    return [{ ...reference, start: reference.start + shift, end: reference.end + shift }];
  });
}

export interface DecisionEvent {
  eventId: string;
  stage: "start" | "exit" | "launch-error";
  text: string;
}

export interface MessageDecision {
  live?: MessageDecision & { requestId: string; text: string; events: DecisionEvent[] };
  heading?: string;
  choices: { id: string; label: string; style: "primary" | "danger" | "default" }[];
  expiresAt: string;
  state: "pending" | "resolved" | "expired" | "revoked";
  choiceId: string | null;
  canDecide: boolean;
}

export interface ChatMessage {
  /** Original idempotency key, visible only to the sender for optimistic delivery reconciliation. */
  clientSendId?: string;
  decision?: MessageDecision;
  id: string;
  author: ChatAuthor;
  body: string;
  title?: string;
  forumTags?: ForumTag[];
  forumClosed?: true;
  createdAt: string;
  editedAt?: string;
  editVersion?: number;
  linkPreviewRemoved?: true;
  deleted?: true;
  pinnedAt?: string;
  sequence: number;
  threadId: string | null;
  steeredAgent?: true;
  slack?: SlackMessageContent;
  handoff?: ChatHandoff;
  reactions?: MessageReaction[];
  attachments?: ChatAttachment[];
  references?: MessageReference[];
}

export interface ForumPost {
  message: ChatMessage;
  title: string;
  lastActivityAt: string;
  replyCount: number;
  unread: boolean;
}

export interface ForumTag {
  id: string;
  name: string;
}

export interface UpdateForumPostInput {
  tagIds?: string[];
  closed?: boolean;
  title?: string;
  expectedTitle?: string;
}

export interface ForumPostPage {
  posts: ForumPost[];
  nextCursor?: string;
}

export interface ChatSnapshot {
  user: ChatUser;
  workspace: WorkspaceSummary;
  channel: ChatChannel;
  messages: ChatMessage[];
  /** Channel ID for the channel timeline, root message ID for a thread. */
  readPositions: Record<string, number>;
  /** Root message IDs followed by this viewer in a local channel. */
  followedThreadIds?: string[];
  cursor: number;
  publicOrigin?: string;
}

export interface ChatMessagePage {
  messages: ChatMessage[];
  /** Exclusive sequence cursors for older and newer pages. */
  before?: number;
  after?: number;
}

export interface ChatThreadSummary {
  replyCount: number;
  unreadCount: number;
  people: ChatAuthor[];
  latest?: string;
  readThrough: number;
  following: boolean;
}

export interface ChatThreadHistory {
  cursor: number;
  root: ChatMessage;
  page: ChatMessagePage;
  summary: ChatThreadSummary;
}

type ChatHistoryState = Pick<ChatSnapshot, "user" | "workspace" | "channel" | "cursor" | "publicOrigin"> & {
  profileVersion?: string;
  readThrough: number;
  threads: Record<string, ChatThreadSummary>;
};

export type ChatHistory = ChatHistoryState & { page: ChatMessagePage; thread?: ChatThreadHistory };

export type ChatHistoryChanges = { cursor: number; reset: true } | (ChatHistoryState & {
  reset?: false;
  messages: ChatMessage[];
  created: string[];
  removed: string[];
});

export type ChatChannelDelta = Pick<Exclude<ChatHistoryChanges, { reset: true }>,
  "cursor" | "messages" | "created" | "removed" | "threads"> & {
  from: number;
  readThrough?: number;
};

export interface ChatWorkspaceUpdate {
  rooms?: { id: string; unread: boolean; cursor: number }[];
  directory?: "state" | "full";
  activity?: true;
}

export interface ChatTypingInput {
  channelId: string;
  threadId: string | null;
  sourceId: string;
  active: boolean;
}

export interface ChatTypingEvent {
  channelId: string;
  threadId: string | null;
  actor: { id: string; name: string; kind: "person" | "agent" };
  active: boolean;
  ttlMs: number;
}

export interface ChatActivitySummary {
  unreadCount: number;
  unreadScheduledRunIds: string[];
  openModerationReports?: number;
}

export interface ThreadActivityEntry {
  threadId: string;
  channelId: string;
  channelName: string;
  direct?: boolean;
  subject: string;
  latestReply: { author: ChatAuthor; body: string; createdAt: string };
  latestReplyId?: string;
  firstUnreadReplyId?: string;
  unreadCount: number;
}

export interface MentionActivityEntry {
  messageId: string;
  threadId: string | null;
  channelId: string;
  channelName: string;
  direct?: boolean;
  author: ChatAuthor;
  body: string;
  createdAt: string;
  unread: boolean;
}

export interface HandoffActivityEntry {
  handoffId: string;
  threadId: string;
  channelId: string;
  channelName: string;
  author: ChatAuthor;
  summary: string;
  createdAt: string;
  state: ChatHandoff["state"];
  unread: boolean;
}

export const defaultChannelModes = ["all", "mentions", "muted"] as const;
export type DefaultChannelMode = typeof defaultChannelModes[number];

export interface ChatPushPreferences {
  defaultChannelMode: DefaultChannelMode | null;
  followedThreads: boolean;
  moderationReports?: boolean;
}

export type UpdateChatPushPreferences = Partial<ChatPushPreferences> & (
  | { defaultChannelMode: DefaultChannelMode | null }
  | { followedThreads: boolean }
  | { moderationReports: boolean }
);

export const channelPushModes = ["default", ...defaultChannelModes] as const;
export type ChannelPushMode = typeof channelPushModes[number];

export interface ChannelPushPreferences {
  mode: ChannelPushMode;
}

export interface ChatPushConfig extends ChatPushPreferences {
  publicKey: string | null;
}

export interface ChatPushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface ChatNativePushSubscription {
  installationId: string;
  token: string;
  previewKey?: string;
}

export const nativePushReadReferenceLimit = 40;

export interface ChatNativePushReadState {
  readReferences: string[];
}

export interface ChatNativePushConfig {
  available: boolean;
  accountId: string;
  previews: true;
  transport?: "relay";
}

export interface NativePushRelayStatus {
  status: "disconnected" | "pending" | "connected" | "unavailable";
}

export interface WorkspacePushRelayClaim {
  url: string;
}

export interface ChatNativePushPreview {
  ephemeralKey: string;
  box: string;
}

export interface ChatSearchFilters {
  channelId?: string;
  authorId?: string;
  since?: string;
  until?: string;
  hasFile?: boolean;
}

export interface ChatSearchMatch {
  start: number;
  end: number;
}

export interface ChatSearchResult {
  messageId: string;
  channelId: string;
  channelName: string;
  direct?: boolean;
  threadId: string | null;
  authorName: string;
  createdAt: string;
  editedAt?: string;
  snippet: string;
  snippetMatches?: ChatSearchMatch[];
  matchedFilenames?: string[];
  attachmentFilenames?: string[];
}

export interface ChatSearchResponse {
  results: ChatSearchResult[];
  hasMore: boolean;
}

export interface SavedMessage {
  messageId: string;
  channelId: string;
  channelName: string;
  direct: boolean;
  threadId: string | null;
  author: ChatAuthor;
  preview: string;
  savedAt: string;
}

export const personalAgentQuestionLimit = 4_000;
export const personalAgentWritingDraftLimit = 8_000;
export const personalAgentWritingDraftTitleLimit = 80;

export interface PersonalAgentWritingDraft {
  id: string;
  title: string;
  text: string;
  revision: number;
  thread?: { channelId: string; threadId: string };
}

export type PersonalAgentWritingDraftContent = Pick<PersonalAgentWritingDraft, "title" | "text" | "thread">;

export interface PersonalAgentOrigin {
  kind: "local" | "shared";
  channelId: string;
  threadId?: string;
  messageId?: string;
  surface?: "chat";
  label?: string;
}

export interface PersonalAgentRun {
  id: string;
  question: string;
  createdAt: string;
  status: "queued" | "running" | "waiting_approval" | "succeeded" | "failed" | "cancelled";
  answer?: string;
  error?: string;
  retryable?: boolean;
  origin?: PersonalAgentOrigin;
  scheduled?: { taskId: string; name: string; scheduledFor: string; trigger?: "manual" };
  sources?: { href: string; label: string }[];
  approval?: AgentToolApproval;
  writingDraft?: PersonalAgentWritingDraft;
}

export interface PersonalAgentTaskInput {
  name: string;
  instructions: string;
  recurrence: "manual" | "once" | "daily" | "weekdays" | "weekly";
  time: string;
  timeZone: string;
  date?: string;
  weekday?: number;
  channelId?: string;
  notify: boolean;
}

export interface PersonalAgentTask extends PersonalAgentTaskInput {
  id: string;
  paused: boolean;
  nextRunAt: string | null;
  lastRun?: { id: string; status: PersonalAgentRun["status"]; createdAt: string };
}

export interface PersonalAgentTaskActivity {
  runId: string;
  name: string;
  preview?: string;
  createdAt: string;
  unread: boolean;
}

export interface PersonalAgentResponse {
  available: boolean;
  agent: { name: string } | null;
  runs: PersonalAgentRun[];
}

export interface SendMessageInput {
  idempotencyKey: string;
  body: string;
  title?: string;
  tagIds?: string[];
  threadId: string | null;
  attachmentIds?: string[];
  references?: MessageReference[];
}

export interface EditMessageInput {
  body: string;
  expectedVersion: number;
  references?: MessageReference[];
}

export interface MarkReadInput {
  threadId: string | null;
  through: number;
}

export interface MarkUnreadInput {
  messageId: string;
}

export { codeBlockSpans, inlineCodeSpans, isCodeAtEnd, parseCodeBlocks, parseInlineCode } from "./message-code.js";
export { formatText, inlineFormatSpans, unescapeLinkLabel, webUrl, type MessageFormat, type TextSelection } from "./message-format.js";
export { firstMessageLink, firstPreviewLink, httpLinkSpans } from "./message-links.js";
export { publicMediaPreviewLink, soundCloudLinkHasSecret, type MediaPreviewLink } from "./media-preview.js";

export interface MessageLinkPreviewData {
  url: string;
  title: string;
  description?: string;
  siteName?: string;
  hasImage?: boolean;
  kind?: "video";
}

export type ProviderJoin = {
  confirmationId: string;
  provider: "google" | "company";
  providerName: string;
  workspaceName: string;
  email: string;
  name: string;
};
export type ProviderJoinInput = { confirmationId: string; challengeToken?: string };
export type ProviderJoinResult = { url: string };

export type NativeGoogleStart = { state: string; challenge: string };
export type NativeGoogleExchange = { code: string; verifier: string };
export type NativeGoogleResult = { url: string } | { error: string };
