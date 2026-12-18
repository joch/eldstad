import type { ChatMessage, ChatUser, SendMessageInput } from "@eldstad/protocol";

export type OptimisticMessage = {
  channelId: string;
  attempt: SendMessageInput;
  author: ChatUser;
  createdAt: string;
  error?: string;
  confirmedId?: string;
  confirmedSequence?: number;
};

export function delivered(entry: OptimisticMessage, messages: ChatMessage[]) {
  return messages.some(message => message.clientSendId === entry.attempt.idempotencyKey || message.id === entry.confirmedId);
}

export function pendingFor(entries: OptimisticMessage[], channelId: string, parent: string | null, messages: ChatMessage[]) {
  return entries.filter(entry => entry.channelId === channelId && entry.attempt.threadId === parent && !delivered(entry, messages));
}

// Preserve Enter order even if the network reorders concurrent POSTs.
export function sendQueue() {
  const tails = new Map<string, Promise<void>>();
  return async (scope: string, send: () => Promise<void>) => {
    const next = (tails.get(scope) ?? Promise.resolve()).then(send, send);
    tails.set(scope, next);
    try {
      await next;
    } finally {
      if (tails.get(scope) === next) tails.delete(scope);
    }
  };
}

// Keep React's row identity through both HTTP-first and stream-first delivery.
export function messageRowKey(message: ChatMessage) {
  return message.clientSendId ? "send:" + message.clientSendId : message.id;
}

export function replyDivider(count: number, outgoing: OptimisticMessage[]) {
  const total = count + outgoing.filter(entry => !entry.error).length;
  if (!total) return outgoing.length ? "Unsent" : undefined;
  return total === 1 ? "1 reply" : total + " replies";
}
