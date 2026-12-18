import type { ChatAttachment, ChatAuthor, ChatHandoff, ChatMessage, ChatPerson, ChatSearchMatch, MessageReaction, MessageReference, SavedMessage, SlackMessageContent } from "@eldstad/protocol";
import { type Expression, sql } from "kysely";
import type { BuiltInAgentMessage } from "./built-in-agent-runtime.js";
import type { AttachmentRow, Database, MessageReferenceRow } from "./database-schema.js";
import { decisionView, type DecisionRecord } from "./decisions.js";

export type MessageRecord = {
  decision?: DecisionRecord | null;
  id: string;
  body: string;
  forum_title?: string | null;
  forum_closed?: boolean;
  created_at: Date;
  edited_at: Date | null;
  deleted_at: Date | null;
  edit_version: number;
  link_preview_removed: boolean;
  sequence: string;
  thread_id: string | null;
  slack_content: SlackMessageContent | null;
  is_guest: boolean;
  steered_agent?: boolean;
};

export function visibleMessage(alias: "messages" | "root", share?: { id: string; start_sequence: string }) {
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

export function cursorOf(sequence: string): number {
  const cursor = Number(sequence);
  if (!Number.isSafeInteger(cursor)) throw new Error("Chat sequence is outside the supported range.");
  return cursor;
}

export async function nextChannelSequence(database: Database, channelId: string): Promise<string> {
  // The channel lock is held until commit, so replay order also follows commit order.
  const row = await database.updateTable("channels").set("event_sequence", sql`event_sequence + 1`)
    .where("id", "=", channelId).returning("event_sequence").executeTakeFirstOrThrow();
  return row.event_sequence;
}

export async function recordMessageCreated(database: Database, channelId: string, sequence: string, messageId: string): Promise<void> {
  await database.insertInto("channel_events").values({
    channel_id: channelId, sequence, kind: "message.created", subject_id: messageId, viewer_id: null,
  }).execute();
}

export function messageOf(row: MessageRecord, author: ChatAuthor, handoff?: ChatHandoff): ChatMessage {
  return {
    id: row.id,
    author: row.is_guest ? { ...author, guest: true } : author,
    body: row.body,
    ...(row.forum_title && !row.deleted_at && { title: row.forum_title }),
    ...(row.forum_closed && { forumClosed: true as const }),
    createdAt: row.created_at.toISOString(),
    ...(row.edited_at && { editedAt: row.edited_at.toISOString(), editVersion: row.edit_version }),
    ...(row.link_preview_removed && !row.deleted_at && { linkPreviewRemoved: true as const }),
    ...(row.deleted_at && { deleted: true as const }),
    sequence: cursorOf(row.sequence),
    threadId: row.thread_id,
    ...(row.steered_agent && !row.deleted_at && { steeredAgent: true as const }),
    ...(row.decision && !row.deleted_at && { decision: decisionView(row.decision) }),
    ...(row.slack_content && { slack: row.slack_content }),
    ...(handoff && { handoff }),
  };
}

export function attachmentOf(row: Pick<AttachmentRow, "id" | "file_name" | "size" | "content_type">): ChatAttachment {
  return {
    id: row.id, name: row.file_name, size: row.size, contentType: row.content_type,
    preview: /^(image|video)\//.test(row.content_type),
  };
}

export function withMessageDetails(message: ChatMessage, attachments: ChatAttachment[], references: MessageReference[]): ChatMessage {
  return {
    ...message,
    ...(attachments.length > 0 && { attachments }),
    ...(references.length > 0 && { references }),
  };
}

export function referenceOf(row: MessageReferenceRow): MessageReference {
  const span = { start: row.start_offset, end: row.end_offset };
  if (row.user_id !== null) return { kind: "user", id: row.user_id, ...span };
  if (row.target_channel_id !== null) return { kind: "channel", id: row.target_channel_id, ...span };
  if (row.role_id !== null) return { kind: "role", id: row.role_id, ...span };
  if (row.agent_id !== null) return { kind: "agent", id: row.agent_id, ...span };
  throw new Error("A message reference is missing its target.");
}

export function agentAuthor(id: string, name: string, ownerId: string, ownerName: string): ChatAuthor {
  return { id, name, kind: "agent", owner: { id: ownerId, name: ownerName } };
}

export const steeredAgent = sql<boolean>`exists (
  select 1 from built_in_agent_steering as steering
  where steering.channel_id = messages.channel_id and steering.message_id = messages.id
)`.as("steered_agent");

export function selectMessages(database: Database, includeAvatars: boolean | "agents" = true) {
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

export function selectReactionCounts(database: Database, channelId: string) {
  return database.selectFrom("message_reactions as reaction")
    .leftJoin("workspace_emojis as custom", "custom.id", "reaction.custom_emoji_id")
    .where("reaction.channel_id", "=", channelId)
    .select(["reaction.message_id", "reaction.emoji", "custom.id as custom_id", "custom.name as custom_name",
      "custom.retired_at as custom_retired_at", sql<number>`count(*)::int`.as("count")])
    .groupBy(["reaction.message_id", "reaction.emoji", "custom.id"]).orderBy("reaction.emoji");
}

export function selectReactions(database: Database, channelId: string, userId: string) {
  return selectReactionCounts(database, channelId).select(sql<boolean>`coalesce(bool_or(reaction.user_id = ${userId}), false)`.as("reacted"));
}

type ReactionEmojiRow = { emoji: string; custom_id: string | null; custom_name: string | null; custom_retired_at: Date | null };

export function reactionEmojiOf(row: ReactionEmojiRow): Pick<MessageReaction, "emoji" | "customEmoji"> {
  const { emoji, custom_id: id, custom_name: name, custom_retired_at: retiredAt } = row;
  return { emoji, ...(id && name && { customEmoji: { id, name, ...(retiredAt && { retired: true }) } }) };
}

export function reactionOf(row: ReactionEmojiRow & { count: number; reacted: boolean }): MessageReaction {
  return { ...reactionEmojiOf(row), count: row.count, reacted: row.reacted };
}

export function selectHandoffs(database: Database) {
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
export type AttributedMessage = NonNullable<Awaited<ReturnType<ReturnType<typeof selectMessages>["executeTakeFirst"]>>>;

export function pendingHandoff(row: HandoffRecord): ChatHandoff {
  return {
    id: row.id, messageId: row.message_id, threadId: row.thread_id,
    recipient: { id: row.recipient_id, name: row.recipient_name },
    summary: row.summary, request: row.request, references: row.refs, state: "pending",
  };
}

export function handoffState(row: Pick<HandoffRecord, "reply_message_id" | "picked_up_agent_id">): ChatHandoff["state"] {
  return row.reply_message_id ? "replied" : row.picked_up_agent_id ? "picked_up" : "pending";
}

export function handoffOf(row: HandoffRecord): ChatHandoff {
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

export function chatPerson(id: string, name: string, avatarId?: string | null): ChatPerson {
  return { id, name, ...(avatarId && { avatarId }) };
}

export function savedAuthor(row: AttributedMessage): ChatAuthor {
  if (row.system_kind === "workspace_join") return { id: "workspace-join", name: "Eldstad", kind: "system" };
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

export function builtInAgentMessageOf(row: AttributedMessage, limit?: number): BuiltInAgentMessage {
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

export function personalAgentMessageOf(row: AttributedMessage): PersonalAgentContextMessage {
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

export function savedMessageOf(row: AttributedMessage & { channel_name: string; is_direct: boolean; saved_at: Date }): SavedMessage {
  const author = savedAuthor(row);
  return {
    messageId: row.id, channelId: row.channel_id, channelName: row.channel_name, direct: row.is_direct, threadId: row.thread_id,
    author: row.is_guest ? { ...author, guest: true } : author,
    preview: activityPreview(row.body, 240), savedAt: row.saved_at.toISOString(),
  };
}

export function searchPreview(headline: string, marker: string) {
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

export function federatedAuthor(peerId: string, peerName: string, author: { id: string; name: string }): ChatAuthor {
  return { id: `${peerId}:${author.id}`, name: author.name, kind: "person", workspaceName: peerName };
}

export async function projectMessages(database: Database, channelId: string, rows: AttributedMessage[], includePins = false): Promise<ChatMessage[]> {
  const handoffMessages = rows.filter((row) => row.is_handoff).map((row) => row.id);
  const handoffs = handoffMessages.length === 0 ? [] : await selectHandoffs(database)
    .where("handoff.channel_id", "=", channelId).where("handoff.message_id", "in", handoffMessages).execute();
  const byMessage = new Map(handoffs.map((row) => [row.message_id, handoffOf(row)]));
  return rows.map((row) => ({
    ...messageOf(row, savedAuthor(row), byMessage.get(row.id)),
    ...(includePins && row.pinned_at && !row.deleted_at && { pinnedAt: row.pinned_at.toISOString() }),
  }));
}

export function followedThreads(database: Database, userId: string | Expression<string>) {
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
