export interface ChatUser {
  id: string;
  name: string;
  email: string;
}

export interface ChatAuthor {
  id: string;
  name: string;
}

export interface ChatMessage {
  id: string;
  author: ChatAuthor;
  body: string;
  createdAt: string;
  sequence: number;
  threadId: string | null;
}

export interface ChatSnapshot {
  user: ChatUser;
  workspace: { id: string; name: string };
  channel: { id: string; name: string; description: string };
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
