export interface ChatUser {
  id: string;
  name: string;
  email: string;
}

export interface WorkspaceMember {
  id: string;
  name: string;
  email: string;
  role: "owner" | "member";
  joinedAt: string;
  revokedAt: string | null;
}

export interface WorkspaceInvite {
  id: string;
  email: string;
  createdAt: string;
  expiresAt: string;
}

export type ChannelVisibility = "workspace" | "private";
export type ConversationLinkKind = "threads" | "messages" | "handoffs";

export interface ChatChannel {
  id: string;
  name: string;
  description: string;
  visibility: ChannelVisibility;
  canManageWebhooks: boolean;
  canManageMembers: boolean;
  canShare: boolean;
  sharedWith?: string;
}

export interface ChatChannelDirectory {
  channels: ChatChannel[];
  defaultChannelId: string;
  canCreateChannel: boolean;
}

export interface ChannelMemberChoice {
  id: string;
  name: string;
  role: "owner" | "member" | null;
}

export interface FederationShare {
  id: string;
  state: "pending" | "active";
  expiresAt: string;
  peerName?: string;
}

export interface FederationChannel {
  id: string;
  name: string;
  description: string;
  origin: string;
  workspaceName: string;
}

export interface FederationPending {
  idempotencyKey: string;
  body: string;
  threadId: string | null;
  status: "pending" | "rejected";
  error?: string;
}

export interface ChatAuthor {
  id: string;
  name: string;
  kind?: "person" | "integration" | "agent";
  owner?: { id: string; name: string };
  workspaceName?: string;
}

export const agentScopes = ["threads:read", "threads:reply", "handoffs:send", "handoffs:pick_up"] as const;
export type AgentScope = typeof agentScopes[number];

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

export type SlackPart =
  | { type: "heading" | "text" | "context"; text: SlackSpan[] }
  | { type: "fields"; fields: SlackSpan[][] }
  | { type: "divider" }
  | { type: "link"; label: string; href: string };

export interface SlackCard {
  parts: SlackPart[];
  color?: string;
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
export type MessageReactionEmoji = typeof reactionEmojis[number];

export interface MessageReaction {
  emoji: MessageReactionEmoji;
  count: number;
  reacted: boolean;
}

export interface SetReactionInput {
  emoji: MessageReactionEmoji;
  reacted: boolean;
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

export interface ChatMessage {
  id: string;
  author: ChatAuthor;
  body: string;
  createdAt: string;
  editedAt?: string;
  editVersion?: number;
  sequence: number;
  threadId: string | null;
  slack?: SlackMessageContent;
  handoff?: ChatHandoff;
  reactions?: MessageReaction[];
  attachments?: ChatAttachment[];
}

export interface ChatSnapshot {
  user: ChatUser;
  workspace: { id: string; name: string; canManageMembers?: boolean };
  channel: ChatChannel;
  messages: ChatMessage[];
  /** Channel ID for the channel timeline, root message ID for a thread. */
  readPositions: Record<string, number>;
  /** Root message IDs followed by this viewer in a local channel. */
  followedThreadIds?: string[];
  cursor: number;
  publicOrigin?: string;
}

export interface ThreadActivityEntry {
  threadId: string;
  channelId: string;
  channelName: string;
  subject: string;
  latestReply: { author: ChatAuthor; body: string; createdAt: string };
  unreadCount: number;
}

export interface ChatSearchResult {
  messageId: string;
  channelId: string;
  channelName: string;
  threadId: string | null;
  authorName: string;
  createdAt: string;
  editedAt?: string;
  snippet: string;
  matchedFilenames?: string[];
}

export interface ChatSearchResponse {
  results: ChatSearchResult[];
  hasMore: boolean;
}

export interface SendMessageInput {
  idempotencyKey: string;
  body: string;
  threadId: string | null;
  attachmentIds?: string[];
}

export interface EditMessageInput {
  body: string;
  expectedVersion: number;
}

export interface MarkReadInput {
  threadId: string | null;
  through: number;
}

export interface MarkUnreadInput {
  messageId: string;
}
