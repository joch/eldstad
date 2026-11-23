import type {
  AgentConnection, AgentCredentials, ChannelWebhook, ChatMessage, ChatSnapshot, ChatUser, MarkReadInput, SendMessageInput,
  WebhookCredentials, WorkspaceInvite, WorkspaceMember,
} from "@eldstad/protocol";

type NewAccount = { name: string; email: string; password: string; token: string };

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

async function requestResponse(path: string, options?: RequestInit): Promise<Response> {
  const response = await fetch(path, { cache: "no-store", ...options });
  if (response.ok) return response;

  const payload: unknown = await response.json().catch(() => undefined);
  const message = typeof payload === "object" && payload !== null && "message" in payload && typeof payload.message === "string"
    ? payload.message
    : "The request could not be completed.";
  throw new ApiError(response.status, message);
}

async function request<Result>(path: string, options?: RequestInit): Promise<Result> {
  const response = await requestResponse(path, options);
  return response.json() as Promise<Result>;
}

function post<Result>(path: string, body: object, signal?: AbortSignal) {
  return request<Result>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

function agentsPath(channelId: string) {
  return `/api/chat/channels/${encodeURIComponent(channelId)}/agents`;
}

export const api = {
  session: (signal?: AbortSignal) => request<{ user: ChatUser | null; demo: boolean; setupRequired: boolean }>("/api/session", { signal }),
  signIn: (email: string, password: string) => post("/api/auth/sign-in/email", { email, password }),
  signOut: () => post("/api/auth/sign-out", {}),
  setupWorkspace: (input: NewAccount & { workspaceName: string }) => post<{ created: true }>("/api/workspace/setup", input),
  joinWorkspace: (input: NewAccount) => post<{ created: true }>("/api/workspace/join", input),
  workspaceMembers: (signal: AbortSignal) => request<{ members: WorkspaceMember[]; invites: WorkspaceInvite[] }>("/api/workspace/members", { signal }),
  createWorkspaceInvite: (email: string, signal: AbortSignal) => post<{ invite: WorkspaceInvite; url: string }>("/api/workspace/invites", { email }, signal),
  cancelWorkspaceInvite: async (id: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(`/api/workspace/invites/${encodeURIComponent(id)}`, { method: "DELETE", signal });
  },
  revokeWorkspaceMember: async (id: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(`/api/workspace/members/${encodeURIComponent(id)}`, { method: "DELETE", signal });
  },
  snapshot: (signal?: AbortSignal) => request<ChatSnapshot>("/api/chat", { signal }),
  send: (input: SendMessageInput) => post<{ message: ChatMessage }>("/api/chat/messages", input),
  markRead: (input: MarkReadInput) => post<{ through: number }>("/api/chat/read", input),
  webhooks: (signal: AbortSignal) => request<{ webhooks: ChannelWebhook[] }>("/api/chat/webhooks", { signal }),
  createWebhook: (name: string, signal: AbortSignal) => post<WebhookCredentials>("/api/chat/webhooks", { name }, signal),
  rotateWebhook: (id: string, signal: AbortSignal) => post<WebhookCredentials>(`/api/chat/webhooks/${encodeURIComponent(id)}/rotate`, {}, signal),
  deleteWebhook: async (id: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(`/api/chat/webhooks/${encodeURIComponent(id)}`, { method: "DELETE", signal });
  },
  agents: (channelId: string, signal: AbortSignal) => request<{ agents: AgentConnection[] }>(agentsPath(channelId), { signal }),
  createAgent: (channelId: string, name: string, signal: AbortSignal) => post<AgentCredentials>(agentsPath(channelId), { name }, signal),
  rotateAgent: (channelId: string, id: string, signal: AbortSignal) => post<AgentCredentials>(`${agentsPath(channelId)}/${encodeURIComponent(id)}/rotate`, {}, signal),
  revokeAgent: async (channelId: string, id: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(`${agentsPath(channelId)}/${encodeURIComponent(id)}`, { method: "DELETE", signal });
  },
};

export function messageForError(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.status < 500) return error.message;
  return fallback;
}
