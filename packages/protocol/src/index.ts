export interface ChatUser {
  id: string;
  name: string;
  email: string;
}

export interface ChatAuthor {
  id: string;
  name: string;
  kind?: "person" | "integration";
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

export interface ChatMessage {
  id: string;
  author: ChatAuthor;
  body: string;
  createdAt: string;
  sequence: number;
  threadId: string | null;
  slack?: SlackMessageContent;
}

export interface ChatSnapshot {
  user: ChatUser;
  workspace: { id: string; name: string };
  channel: { id: string; name: string; description: string; canManageWebhooks: boolean };
  messages: ChatMessage[];
  /** Channel ID for the channel timeline, root message ID for a thread. */
  readPositions: Record<string, number>;
  cursor: number;
}

export interface SendMessageInput {
  idempotencyKey: string;
  body: string;
  threadId: string | null;
}

export interface MarkReadInput {
  threadId: string | null;
  through: number;
}
