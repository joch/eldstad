import type { ChatMessage, ChatSnapshot, ChatUser, MarkReadInput, SendMessageInput } from "@eldstad/protocol";

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

async function request<Result>(path: string, options?: RequestInit): Promise<Result> {
  const response = await fetch(path, { cache: "no-store", ...options });
  if (response.ok) return response.json() as Promise<Result>;

  const payload: unknown = await response.json().catch(() => undefined);
  const message = typeof payload === "object" && payload !== null && "message" in payload && typeof payload.message === "string"
    ? payload.message
    : "The request could not be completed.";
  throw new ApiError(response.status, message);
}

function post<Result>(path: string, body: object) {
  return request<Result>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export const api = {
  session: (signal?: AbortSignal) => request<{ user: ChatUser | null; demo: boolean }>("/api/session", { signal }),
  signIn: (email: string, password: string) => post("/api/auth/sign-in/email", { email, password }),
  signOut: () => post("/api/auth/sign-out", {}),
  snapshot: (signal?: AbortSignal) => request<ChatSnapshot>("/api/chat", { signal }),
  send: (input: SendMessageInput) => post<{ message: ChatMessage }>("/api/chat/messages", input),
  markRead: (input: MarkReadInput) => post<{ through: number }>("/api/chat/read", input),
};

export function messageForError(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.status < 500) return error.message;
  return fallback;
}
