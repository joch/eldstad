import type {
  ProviderJoin, ProviderJoinInput, ProviderJoinResult,
  NativeGoogleStart, NativeGoogleExchange, NativeGoogleResult,
  ChannelMemberChoice, ChannelPushPreferences, ChannelSettingsInput, ChannelWebhook, ChatChannel, ChatChannelDirectory, ChatChannelDirectoryState, CreateChannelInput,
  ChannelPeople, ChatActivitySummary, ChatAttachment, ChatHistory, ChatHistoryChanges, ChatMessage, ChatPerson, ChatPushConfig, ChatPushSubscription, ChatSearchFilters, ChatSearchResponse, ChatThreadHistory, ChatTypingInput, ChatUser, EditMessageInput, FederationChannel, FederationPending,
  FederationInvitation, FederationManagement, FederationShare, HandoffActivityEntry, MarkReadInput, SendMessageInput,
  AgentChannelSelection, AgentOAuthConsentDecision, AgentOAuthConsentResponse, AgentOAuthGrant, CustomWorkspaceRole, ManagedAgentConnection, ManagedAgentCredentials, ManagedAgentDirectory, MentionActivityEntry, MessageReaction, ReorderChannelGroupsInput, SetReactionInput, ThreadActivityEntry, WebhookCredentials, WorkspaceChannelGroup, WorkspaceEmoji, WorkspaceInvite, WorkspaceInviteInput, WorkspaceInviteLink, WorkspaceInviteResponse, WorkspaceJoining, WorkspaceMember, WorkspaceRole, WorkspaceSettings, WorkspaceSignupMode,
} from "@eldstad/protocol";
import type { AgentApprovalDraftEdits, AiProvider, AiProviderKind, BuiltInAgentConfig, BuiltInAgentConfigInput, BuiltInAgentConnectorInput, BuiltInAgentConnectorTool, BuiltInAgentProviderInput, BuiltInAgentRun, BuiltInAgentSettings, MessageReferenceChoices, PersonalAgentModelSettings } from "@eldstad/protocol";
import type { ForumPostPage, ForumTag, UpdateChatPushPreferences, UpdateForumPostInput, UpdateWorkspaceSettingsInput } from "@eldstad/protocol";
import type { ComposerDraftContent, MemberProfile, PersonalAgentOrigin, PersonalAgentResponse, PersonalAgentRun, PersonalAgentTask, PersonalAgentWritingDraft,
  PersonalAgentTaskActivity, MessageLinkPreviewData, MessageReactionPeople, ModerationReport, ModerationReportInput, ModerationResolutionInput,
  ModerationReportReview, ModerationReportsResponse, PersonalAgentTaskInput, ProfileDetails, ReleaseUpdateStatus, SavedMessage, SyncedComposerDraft } from "@eldstad/protocol";
import type { CommunityPolicyKind, WorkspaceCommunityJoinPage, WorkspaceCommunityJoinSettings, WorkspaceCommunityPolicyPage } from "@eldstad/protocol";
import type { NativePushRelayStatus, ScheduledChannelAgentRun, ScheduledChannelAgentRunTrace, WorkspacePushRelayClaim } from "@eldstad/protocol";

type NewAccount = { name: string; email: string; password: string; token: string };
export type GoogleAuthInput = { intent: "signin" | "link"; returnTo: string } | { intent: "join"; token?: string; challengeToken?: string };
export type CompanySso = { name: string; required: boolean };
export type CompanySsoResult = "linked" | "tested" | "failed" | "domain_not_allowed";
export type CompanySsoInput = { intent: "signin" | "link" | "test"; returnTo: string } | { intent: "join"; token?: string; challengeToken?: string };
export type CompanySsoConfiguration = {
  callbackUrl: string;
  provider?: CompanySso & { issuer: string; clientId: string; hasClientSecret: boolean; tested: boolean; emergencyOwnerId?: string };
  owners: { id: string; name: string; email: string; eligibleForEmergency: boolean }[];
  unlinkedMembers: number;
  canRequire: boolean;
};

export type SignInMethods = { password: boolean; passkey: boolean; google: boolean; companySso: boolean };
export type WorkspaceSignInPolicy = { allowed: SignInMethods; available: SignInMethods; required: boolean };
export type BrowserSession = {
  user: ChatUser | null; demo: boolean; setupRequired: boolean; passwordResetByEmail?: boolean; openSignup?: boolean;
  passwordSignIn?: boolean; googleSignIn?: boolean; passkeySignIn?: boolean; emailSignup?: boolean; companySso?: CompanySso;
  signupChallengeSiteKey?: string;
};
export type SecuritySession = { id: string; userAgent: string | null; createdAt: string; expiresAt: string; current: boolean };
export type TwoFactorStatus = { available: boolean; enabled: boolean };
export type TwoFactorSetup = { method: "totp"; totpURI: string; backupCodes: string[] };
type WorkspaceRoleFields = Pick<CustomWorkspaceRole, "name" | "handle">;
export type ConversationLinkKind = "threads" | "messages" | "handoffs";
export type ConversationHistoryTarget = { kind: ConversationLinkKind; id: string };
export type ConversationHistoryPage = { before: number } | { after: number };
export type AgentApprovalDecision = "approve" | "decline";

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = "ApiError";
  }
}

function apiErrorMessage(payload: unknown, fallback: string) {
  return typeof payload === "object" && payload !== null && "message" in payload && typeof payload.message === "string"
    ? payload.message
    : fallback;
}

export async function requestResponse(path: string, options?: RequestInit): Promise<Response> {
  const response = await fetch(path, { cache: "no-store", ...options });
  if (response.ok) return response;

  const payload: unknown = await response.json().catch(() => undefined);
  const code = typeof payload === "object" && payload !== null && "code" in payload && typeof payload.code === "string"
    ? payload.code : undefined;
  throw new ApiError(response.status, apiErrorMessage(payload, "The request could not be completed."), code);
}

export async function request<Result>(path: string, options?: RequestInit): Promise<Result> {
  const response = await requestResponse(path, options);
  return response.json() as Promise<Result>;
}

export function post<Result>(path: string, body: object, signal?: AbortSignal) {
  return request<Result>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

async function postNoContent(path: string, body: object, signal: AbortSignal): Promise<void> {
  await requestResponse(path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
}

function channelPath(channelId: string) {
  return `/api/chat/channels/${encodeURIComponent(channelId)}`;
}

function messageLinkPreviewPath(channelId: string, messageId: string, editVersion: number) {
  return `${channelPath(channelId)}/messages/${encodeURIComponent(messageId)}/link-preview/${editVersion}`;
}

export function messageLinkPreviewImageUrl(channelId: string, messageId: string, editVersion: number) {
  return `${messageLinkPreviewPath(channelId, messageId, editVersion)}/image`;
}

const workspaceLogoPath = "/api/workspace/logo";
const workspaceEmojiPath = "/api/workspace/emoji";

export function workspaceLogoUrl(id: string) {
  return `${workspaceLogoPath}/${encodeURIComponent(id)}`;
}

export function workspaceEmojiUrl(id: string) {
  return `${workspaceEmojiPath}/${encodeURIComponent(id)}`;
}

const agentsPath = "/api/agents";
const agentOAuthConsentPath = `${agentsPath}/oauth-consent`;
const agentOAuthGrantsPath = `${agentsPath}/oauth-grants`;

function agentPath(id: string) {
  return `${agentsPath}/${encodeURIComponent(id)}`;
}

const federationChannels = "/api/federation/channels";
const federationInvitations = "/api/federation/invitations";

function federationRelationshipPath(id: string) {
  return `/api/federation/relationships/${encodeURIComponent(id)}`;
}

function federationChannelPath(channelId: string) {
  return `${federationChannels}/${encodeURIComponent(channelId)}`;
}

function inChannel(path: string, channelId: string) {
  return `${path}?channelId=${encodeURIComponent(channelId)}`;
}

function chatHistoryPath(path: string, channelId: string, input?: ConversationHistoryPage | ConversationHistoryTarget,
  threadId?: string) {
  const query = new URLSearchParams({ channelId });
  if (threadId) query.set("threadId", threadId);
  if (input) {
    if ("kind" in input) {
      query.set("targetKind", input.kind);
      query.set("targetId", input.id);
    } else if ("before" in input) query.set("before", String(input.before));
    else query.set("after", String(input.after));
  }
  return `/api/chat/${path}?${query}`;
}

const workspaceRolesPath = "/api/workspace/roles";
const workspacePushRelayPath = "/api/workspace/native-push-relay";
const twoFactorPath = "/api/auth/two-factor";
const companySsoPath = "/api/auth/company-sso";
const workspaceSsoPath = "/api/workspace/company-sso";
const workspaceSignInPolicyPath = "/api/workspace/sign-in-policy";
const builtInAgentSettingsPath = "/api/workspace/built-in-agent";
const builtInAgentConnectorOAuthPath = `${builtInAgentSettingsPath}/connector/oauth`;
const aiProvidersPath = "/api/workspace/ai-providers";
const personalAgentModelPath = `${aiProvidersPath}/personal-agent`;
const personalAgentPath = "/api/personal-agent";
const personalAgentConnectorsPath = `${personalAgentPath}/connectors`;
const personalAgentTasksPath = `${personalAgentPath}/tasks`;

function personalAgentTaskPath(id: string) {
  return `${personalAgentTasksPath}/${encodeURIComponent(id)}`;
}

function personalAgentWritingDraftPath(id: string) {
  return `${personalAgentPath}/writing-drafts/${encodeURIComponent(id)}`;
}

function agentRunsPath(channelId: string, threadId: string) {
  return `${channelPath(channelId)}/threads/${encodeURIComponent(threadId)}/agent-runs`;
}

function scheduledAgentRunsPath(agentId: string, channelId: string) {
  return `${builtInAgentSettingsPath}/${encodeURIComponent(agentId)}/channels/${encodeURIComponent(channelId)}/schedule-runs`;
}

function workspaceRolePath(id: string) {
  return `${workspaceRolesPath}/${encodeURIComponent(id)}`;
}

export const channelEventsUrl = (channelId: string, cursor: number) => `${inChannel("/api/chat/events", channelId)}&after=${encodeURIComponent(cursor)}&deltas=1`;
export const workspaceEventsUrl = (channelId?: string, cursor = 0) => channelId
  ? `${inChannel("/api/chat/live", channelId)}&after=${encodeURIComponent(cursor)}` : "/api/chat/live";

export function attachmentUrl(channelId: string, attachmentId: string, preview = false) {
  return `${channelPath(channelId)}/attachments/${encodeURIComponent(attachmentId)}${preview ? "/preview" : ""}`;
}

function uploadAttachment(channelId: string, attachmentId: string, file: File, signal: AbortSignal, onProgress: (percent: number) => void) {
  return new Promise<ChatAttachment>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }

    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    request.open("PUT", attachmentUrl(channelId, attachmentId));
    request.responseType = "json";
    request.setRequestHeader("Content-Type", "application/octet-stream");
    request.setRequestHeader("X-Eldstad-Filename", encodeURIComponent(file.name));
    request.upload.onprogress = ({ lengthComputable, loaded, total }) => {
      if (lengthComputable && total > 0) onProgress(Math.min(100, Math.round(100 * loaded / total)));
    };
    request.onload = () => {
      const payload: unknown = request.response;
      if (request.status >= 200 && request.status < 300) {
        const { attachment } = (payload ?? {}) as { attachment?: ChatAttachment };
        if (attachment?.id === attachmentId) resolve(attachment);
        else reject(new Error("The upload response could not be confirmed."));
      } else {
        reject(new ApiError(request.status, apiErrorMessage(payload, "The upload could not be completed.")));
      }
    };
    request.onerror = () => reject(new Error("The upload could not be completed."));
    request.onabort = () => reject(signal.reason ?? new DOMException("Upload canceled.", "AbortError"));
    request.onloadend = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    try {
      request.send(file);
    } catch (error) {
      signal.removeEventListener("abort", abort);
      reject(error);
    }
  });
}

export const api = {
  publishTyping: (input: ChatTypingInput) => requestResponse("/api/chat/typing", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), keepalive: !input.active,
    signal: AbortSignal.timeout(3_000),
  }),
  personalAgent: (signal: AbortSignal) => request<PersonalAgentResponse>(personalAgentPath, { signal }),
  personalAgentConnectors: (signal: AbortSignal) =>
    request<{ connectors: BuiltInAgentConfig["connectors"] }>(personalAgentConnectorsPath, { signal }),
  savePersonalAgentConnectors: (connectors: BuiltInAgentConnectorInput[], signal: AbortSignal) =>
    request<{ connectors: BuiltInAgentConfig["connectors"] }>(personalAgentConnectorsPath, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ connectors }), signal,
    }),
  personalAgentConnectorTools: (input: Omit<BuiltInAgentConnectorInput, "tools">, signal: AbortSignal) =>
    post<{ tools: BuiltInAgentConnectorTool[] }>(`${personalAgentConnectorsPath}/tools`, input, signal),
  startPersonalAgentConnectorOAuth: (input: { url: string }, signal: AbortSignal) =>
    post<{ flowId: string; authorizationUrl: string }>(`${personalAgentConnectorsPath}/oauth/start`, input, signal),
  personalAgentConnectorOAuthStatus: (flowId: string, signal: AbortSignal) =>
    request<{ status: "pending" | "connected" | "failed" }>(`${personalAgentConnectorsPath}/oauth/${encodeURIComponent(flowId)}`, { signal }),
  personalAgentRun: (id: string, signal: AbortSignal) => request<{ run: PersonalAgentRun }>(`${personalAgentPath}/runs/${encodeURIComponent(id)}`, { signal }),
  updatePersonalAgentRun: (id: string, action: "cancel" | "retry", signal: AbortSignal) =>
    request<{ run: PersonalAgentRun }>(`${personalAgentPath}/runs/${encodeURIComponent(id)}/${action}`, { method: "POST", signal }),
  decidePersonalAgentApproval: (id: string, approvalId: string, decision: AgentApprovalDecision, signal: AbortSignal, edits?: AgentApprovalDraftEdits) =>
    post<{ run: PersonalAgentRun }>(`${personalAgentPath}/runs/${encodeURIComponent(id)}/approval`,
      { approvalId, decision, edits: decision === "approve" ? edits : undefined }, signal),
  revisePersonalAgentApproval: (id: string, approvalId: string, instructions: string, edits: AgentApprovalDraftEdits, signal: AbortSignal) =>
    post<{ edits: AgentApprovalDraftEdits }>(`${personalAgentPath}/runs/${encodeURIComponent(id)}/approval/draft`, { approvalId, instructions, edits }, signal),
  editPersonalAgentWritingDraft: (id: string, revision: number, text: string, signal: AbortSignal) =>
    request<{ draft: PersonalAgentWritingDraft }>(personalAgentWritingDraftPath(id), {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ revision, text }), signal,
    }),
  savePersonalAgentThreadDraft: (id: string, revision: number, signal: AbortSignal) =>
    post<{ thread: NonNullable<PersonalAgentWritingDraft["thread"]>; draft: SyncedComposerDraft }>(
      `${personalAgentWritingDraftPath(id)}/thread-draft`, { revision }, signal),
  personalAgentTasks: (signal: AbortSignal) => request<{ tasks: PersonalAgentTask[] }>(personalAgentTasksPath, { signal }),
  previewPersonalAgentTask: (input: Pick<PersonalAgentTaskInput, "recurrence" | "time" | "timeZone" | "date" | "weekday">, signal: AbortSignal) =>
    post<{ nextRunAt: string | null }>(`${personalAgentTasksPath}/preview`, input, signal),
  createPersonalAgentTask: ({ idempotencyKey, ...task }: PersonalAgentTaskInput & { idempotencyKey: string }, signal: AbortSignal) =>
    post<{ task: PersonalAgentTask }>(personalAgentTasksPath, { task, idempotencyKey }, signal),
  updatePersonalAgentTask: (id: string, task: PersonalAgentTaskInput, signal: AbortSignal) => request<{ task: PersonalAgentTask }>(personalAgentTaskPath(id), {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(task), signal,
  }),
  pausePersonalAgentTask: (id: string, paused: boolean, signal: AbortSignal) =>
    post<{ task: PersonalAgentTask }>(`${personalAgentTaskPath(id)}/pause`, { paused }, signal),
  runPersonalAgentTask: (id: string, idempotencyKey: string, signal: AbortSignal) =>
    post<{ task: PersonalAgentTask; run: PersonalAgentRun }>(`${personalAgentTaskPath(id)}/runs`, { idempotencyKey }, signal),
  deletePersonalAgentTask: async (id: string, signal: AbortSignal) => {
    await requestResponse(personalAgentTaskPath(id), { method: "DELETE", signal });
  },
  savePersonalAgent: (name: string, signal: AbortSignal) => request<{ agent: { name: string } }>(personalAgentPath, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }), signal,
  }),
  askPersonalAgent: (input: { idempotencyKey: string; question: string; origin?: Omit<PersonalAgentOrigin, "label">; draftId?: string }, signal: AbortSignal) =>
    post<{ run: PersonalAgentRun }>(`${personalAgentPath}/runs`, input, signal),
  refreshSession: async (signal: AbortSignal) => {
    await requestResponse("/api/session/refresh", { method: "POST", signal });
  },
  session: (signal?: AbortSignal) => request<BrowserSession>("/api/session", { signal }),
  releaseUpdate: (signal: AbortSignal) => request<ReleaseUpdateStatus>("/api/updates", { signal }),
  signIn: (email: string, password: string) => post<{ twoFactorRedirect?: boolean }>("/api/auth/sign-in/email", { email, password }),
  twoFactorStatus: (signal: AbortSignal) => request<TwoFactorStatus>(`${twoFactorPath}/status`, { signal }),
  enableTwoFactor: (password: string) => post<TwoFactorSetup>(`${twoFactorPath}/enable`, { password }),
  confirmTwoFactorSetup: (code: string) => post<{ status: true }>(`${twoFactorPath}/confirm-setup`, { code }),
  verifyTwoFactor: (code: string, recovery: boolean) => post(`${twoFactorPath}/${recovery ? "verify-backup-code" : "verify-totp"}`, { code }),
  replaceRecoveryCodes: (password: string) => post<{ backupCodes: string[] }>(`${twoFactorPath}/generate-backup-codes`, { password }),
  disableTwoFactor: (password: string) => post<{ status: true }>(`${twoFactorPath}/disable`, { password }),
  providerJoin: (signal: AbortSignal) => request<ProviderJoin>("/api/auth/provider-join", { signal }),
  confirmProviderJoin: (input: ProviderJoinInput) => post<ProviderJoinResult>("/api/auth/provider-join", input),
  exchangeGoogle: (input: NativeGoogleExchange, signal: AbortSignal) =>
    post<NativeGoogleResult>("/api/auth/google/exchange", input, signal),
  startGoogle: (input: GoogleAuthInput & { native?: NativeGoogleStart }, signal: AbortSignal) => post<{ url: string }>("/api/auth/google/start", input, signal),
  googleStatus: (signal: AbortSignal) => request<{ available: boolean; linked: boolean }>("/api/auth/google/status", { signal }),
  startCompanySso: (input: CompanySsoInput, signal: AbortSignal) => post<{ url: string }>(`${companySsoPath}/start`, input, signal),
  companySsoStatus: (signal: AbortSignal) => request<{ available: boolean; linked: boolean; name?: string }>(`${companySsoPath}/status`, { signal }),
  companySsoConfiguration: (signal?: AbortSignal) => request<CompanySsoConfiguration>(workspaceSsoPath, { signal }),
  workspaceSignInPolicy: (signal?: AbortSignal) => request<WorkspaceSignInPolicy>(workspaceSignInPolicyPath, { signal }),
  updateWorkspaceSignInPolicy: (input: SignInMethods, signal: AbortSignal) =>
    request<WorkspaceSignInPolicy>(workspaceSignInPolicyPath, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal }),
  saveCompanySso: (input: { name: string; issuer: string; clientId: string; clientSecret?: string }, signal: AbortSignal) =>
    request<CompanySsoConfiguration>(workspaceSsoPath, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal }),
  updateCompanySsoPolicy: (input: { required: boolean; emergencyOwnerId?: string }, signal: AbortSignal) =>
    request<CompanySsoConfiguration>(workspaceSsoPath, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal }),
  removeCompanySso: async (signal: AbortSignal): Promise<void> => {
    await requestResponse(workspaceSsoPath, { method: "DELETE", signal });
  },
  securitySessions: (signal: AbortSignal) => request<{ sessions: SecuritySession[] }>("/api/auth/sessions", { signal }),
  revokeSecuritySession: async (id: string, signal: AbortSignal): Promise<void> => {
    await requestResponse("/api/auth/sessions/revoke", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }), signal,
    });
  },
  revokeOtherSecuritySessions: async (signal: AbortSignal): Promise<void> => {
    await requestResponse("/api/auth/sessions/revoke-others", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal,
    });
  },
  signOut: () => post("/api/auth/sign-out", {}),
  memberProfile: (id: string, signal: AbortSignal) => request<{ profile: MemberProfile }>(`/api/profile/members/${encodeURIComponent(id)}`, { signal }),
  updateProfileDetails: (details: ProfileDetails, signal: AbortSignal) => request<{ profile: MemberProfile }>("/api/profile/details", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(details), signal,
  }),
  updateProfileName: (name: string, signal: AbortSignal) => request<{ user: ChatUser }>("/api/profile", {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }), signal,
  }),
  uploadProfileAvatar: (avatar: Blob, signal: AbortSignal) => request<{ user: ChatUser }>("/api/profile/avatar", {
    method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: avatar, signal,
  }),
  removeProfileAvatar: (signal: AbortSignal) => request<{ user: ChatUser }>("/api/profile/avatar", { method: "DELETE", signal }),
  requestPasswordReset: async (email: string): Promise<void> => {
    await requestResponse("/api/workspace/password-reset/request", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }),
      credentials: "omit", referrerPolicy: "no-referrer",
    });
  },
  resetPassword: async (token: string, password: string): Promise<void> => {
    await requestResponse("/api/workspace/password-reset", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, password }),
      credentials: "omit", referrerPolicy: "no-referrer",
    });
  },
  pushConfig: (signal: AbortSignal) => request<ChatPushConfig>("/api/push/config", { signal }),
  updatePushPreferences: async (preferences: UpdateChatPushPreferences, signal: AbortSignal) => {
    await requestResponse("/api/push/preferences", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(preferences), signal,
    });
  },
  addPushSubscription: async (input: ChatPushSubscription, signal: AbortSignal) => {
    await requestResponse("/api/push/subscriptions", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal,
    });
  },
  removePushSubscription: async (endpoint: string, signal: AbortSignal) => {
    await requestResponse("/api/push/subscriptions", {
      method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint }), signal,
    });
  },
  setupWorkspace: (input: NewAccount & { workspaceName: string }) => post<{ created: true }>("/api/workspace/setup", input),
  joinWorkspace: (input: NewAccount) => post<{ created: true }>("/api/workspace/join", input),
  requestWorkspaceSignup: async (input: { email: string; inviteToken?: string; challengeToken?: string }): Promise<void> => {
    await requestResponse("/api/workspace/signup/request", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
      credentials: "omit", referrerPolicy: "no-referrer",
    });
  },
  completeWorkspaceSignup: (input: { token: string; name: string; password: string }) =>
    request<{ email: string }>("/api/workspace/signup/complete", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
      credentials: "omit", referrerPolicy: "no-referrer",
    }),
  workspaceJoining: (signal: AbortSignal) => request<WorkspaceJoining & { companySsoConfigured?: boolean }>("/api/workspace/joining", { signal }),
  updateWorkspaceJoining: async (input: { mode: WorkspaceSignupMode; allowedDomains?: string[] }, signal: AbortSignal): Promise<void> => {
    await requestResponse("/api/workspace/joining", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal,
    });
  },
  setJoinAnnouncementChannel: async (channelId: string | null, signal: AbortSignal): Promise<void> => {
    await requestResponse("/api/workspace/join-announcements", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ channelId }), signal,
    });
  },
  createWorkspaceInviteLink: (input: { expiresInDays: number; maxJoins: number }, signal: AbortSignal) =>
    post<{ link: WorkspaceInviteLink; url: string }>("/api/workspace/invite-links", input, signal),
  revokeWorkspaceInviteLink: async (id: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(`/api/workspace/invite-links/${encodeURIComponent(id)}`, { method: "DELETE", signal });
  },
  workspaceSettings: (signal: AbortSignal) => request<WorkspaceSettings>("/api/workspace/settings", { signal }),
  workspacePushRelay: (signal: AbortSignal) => request<NativePushRelayStatus>(workspacePushRelayPath, { signal }),
  claimWorkspacePushRelay: (signal: AbortSignal) => post<WorkspacePushRelayClaim>(`${workspacePushRelayPath}/claim`, {}, signal),
  disconnectWorkspacePushRelay: async (signal: AbortSignal): Promise<void> => {
    await requestResponse(workspacePushRelayPath, { method: "DELETE", signal });
  },
  communityJoinPage: (token: string | undefined, signal: AbortSignal) =>
    post<{ page?: WorkspaceCommunityJoinPage }>("/api/workspace/community-join", { token }, signal),
  communityPolicy: (kind: CommunityPolicyKind, signal: AbortSignal) =>
    request<WorkspaceCommunityPolicyPage>(`/api/workspace/community-join/policies/${kind}`, { signal }),
  communityJoinSettings: (signal: AbortSignal) =>
    request<WorkspaceCommunityJoinSettings>("/api/workspace/community-join/settings", { signal }),
  saveCommunityJoinSettings: (settings: WorkspaceCommunityJoinSettings, signal: AbortSignal) =>
    request<WorkspaceCommunityJoinSettings>("/api/workspace/community-join/settings", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(settings), signal,
    }),
  submitModerationReport: (input: ModerationReportInput, signal: AbortSignal) =>
    post<{ id: string }>("/api/workspace/reports", input, signal),
  moderationReports: (status: "open" | "resolved", before: string | undefined, signal: AbortSignal) => {
    const query = new URLSearchParams({ status });
    if (before) query.set("before", before);
    return request<ModerationReportsResponse>(`/api/workspace/moderation/reports?${query}`, { signal });
  },
  moderationReportReview: (id: string, before: string | undefined, signal: AbortSignal) => {
    const query = before ? `?${new URLSearchParams({ before })}` : "";
    return request<ModerationReportReview>(`/api/workspace/moderation/reports/${encodeURIComponent(id)}${query}`, { signal });
  },
  resolveModerationReport: (id: string, input: ModerationResolutionInput) =>
    post<{ report: ModerationReport }>(`/api/workspace/moderation/reports/${encodeURIComponent(id)}/resolve`, input),
  uploadWorkspaceLogo: (logo: Blob, signal: AbortSignal) => request<{ logoId: string | null }>(workspaceLogoPath, {
    method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: logo, signal,
  }),
  removeWorkspaceLogo: (signal: AbortSignal) => request<{ logoId: string | null }>(workspaceLogoPath, { method: "DELETE", signal }),
  workspaceEmoji: (signal: AbortSignal) => request<{ emoji: WorkspaceEmoji[] }>(workspaceEmojiPath, { signal }),
  uploadWorkspaceEmoji: (name: string, image: Blob, signal: AbortSignal) =>
    request<{ emoji: WorkspaceEmoji }>(`${workspaceEmojiPath}?${new URLSearchParams({ name })}`, {
      method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: image, signal,
    }),
  retireWorkspaceEmoji: async (id: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(workspaceEmojiUrl(id), { method: "DELETE", signal });
  },
  aiProviders: (signal: AbortSignal) => request<{ providers: AiProvider[] }>(aiProvidersPath, { signal }),
  personalAgentModel: (signal: AbortSignal) => request<PersonalAgentModelSettings>(personalAgentModelPath, { signal }),
  updatePersonalAgentModel: (provider: BuiltInAgentProviderInput, signal: AbortSignal) =>
    request<PersonalAgentModelSettings>(personalAgentModelPath, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider }), signal,
    }),
  aiProviderModels: (kind: AiProviderKind, signal: AbortSignal) =>
    request<{ models: string[] }>(`${aiProvidersPath}/${encodeURIComponent(kind)}/models`, { signal }),
  testAiProvider: (kind: AiProviderKind, model: string, signal: AbortSignal) =>
    post<{ ok: true }>(`${aiProvidersPath}/${encodeURIComponent(kind)}/test`, { model }, signal),
  builtInAgentSettings: (signal: AbortSignal) => request<BuiltInAgentSettings>(builtInAgentSettingsPath, { signal }),
  scheduledChannelAgentRuns: (agentId: string, channelId: string, signal: AbortSignal) =>
    request<{ runs: ScheduledChannelAgentRun[] }>(scheduledAgentRunsPath(agentId, channelId), { signal }),
  scheduledChannelAgentRunTrace: (agentId: string, channelId: string, runId: string, signal: AbortSignal) =>
    request<ScheduledChannelAgentRunTrace>(`${scheduledAgentRunsPath(agentId, channelId)}/${encodeURIComponent(runId)}`, { signal }),
  testChannelAgentSchedule: (agentId: string, channelId: string, idempotencyKey: string, signal: AbortSignal) =>
    post<{ run: ScheduledChannelAgentRun }>(`${scheduledAgentRunsPath(agentId, channelId)}/test`, { idempotencyKey }, signal),
  publishChannelAgentTestRun: (agentId: string, channelId: string, runId: string, signal: AbortSignal) =>
    post<{ run: ScheduledChannelAgentRun }>(`${scheduledAgentRunsPath(agentId, channelId)}/${encodeURIComponent(runId)}/publish`, {}, signal),
  builtInAgentConnectorTools: (input: Omit<BuiltInAgentConnectorInput, "tools"> & { agentId?: string; channelId: string }, signal: AbortSignal) =>
    post<{ tools: BuiltInAgentConnectorTool[] }>(`${builtInAgentSettingsPath}/connector/tools`, input, signal),
  startBuiltInAgentConnectorOAuth: (input: { agentId?: string; channelId: string; url: string }, signal: AbortSignal) =>
    post<{ flowId: string; authorizationUrl: string }>(`${builtInAgentConnectorOAuthPath}/start`, input, signal),
  builtInAgentConnectorOAuthStatus: (flowId: string, signal: AbortSignal) =>
    request<{ status: "pending" | "connected" | "failed" }>(`${builtInAgentConnectorOAuthPath}/${encodeURIComponent(flowId)}`, { signal }),
  createBuiltInAgent: (input: BuiltInAgentConfigInput, signal: AbortSignal) =>
    post<{ agent: BuiltInAgentConfig }>(builtInAgentSettingsPath, input, signal),
  updateBuiltInAgent: (agentId: string, input: BuiltInAgentConfigInput, signal: AbortSignal) =>
    request<{ agent: BuiltInAgentConfig }>(`${builtInAgentSettingsPath}/${encodeURIComponent(agentId)}`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal,
    }),
  uploadBuiltInAgentAvatar: (agentId: string, avatar: Blob, signal: AbortSignal) =>
    request<{ avatarId?: string }>(`${builtInAgentSettingsPath}/${encodeURIComponent(agentId)}/avatar`, {
      method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: avatar, signal,
    }),
  removeBuiltInAgentAvatar: (agentId: string, signal: AbortSignal) =>
    request<{ avatarId?: string }>(`${builtInAgentSettingsPath}/${encodeURIComponent(agentId)}/avatar`, { method: "DELETE", signal }),
  updateWorkspaceSettings: (input: UpdateWorkspaceSettingsInput, signal: AbortSignal) =>
    request<WorkspaceSettings>("/api/workspace/settings", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal,
    }),
  workspaceMembers: (signal: AbortSignal) => request<{ members: WorkspaceMember[]; invites: WorkspaceInvite[] }>("/api/workspace/members", { signal }),
  workspaceInviteEmail: (signal: AbortSignal) => request<{ available: boolean }>("/api/workspace/invite-email", { signal }),
  createWorkspaceInvite: (input: WorkspaceInviteInput, signal: AbortSignal) =>
    post<WorkspaceInviteResponse>("/api/workspace/invites", input, signal),
  cancelWorkspaceInvite: async (id: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(`/api/workspace/invites/${encodeURIComponent(id)}`, { method: "DELETE", signal });
  },
  revokeWorkspaceMember: async (id: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(`/api/workspace/members/${encodeURIComponent(id)}`, { method: "DELETE", signal });
  },
  updateWorkspaceMemberRole: (id: string, role: WorkspaceRole, signal: AbortSignal) =>
    request<{ member: WorkspaceMember }>(`/api/workspace/members/${encodeURIComponent(id)}/role`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ role }), signal,
    }),
  workspaceRoles: (signal: AbortSignal) => request<{ roles: CustomWorkspaceRole[] }>(workspaceRolesPath, { signal }),
  createWorkspaceRole: (fields: WorkspaceRoleFields, signal: AbortSignal) =>
    post<{ role: CustomWorkspaceRole }>(workspaceRolesPath, fields, signal),
  updateWorkspaceRole: (id: string, fields: WorkspaceRoleFields, signal: AbortSignal) =>
    request<{ role: CustomWorkspaceRole }>(workspaceRolePath(id), {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(fields), signal,
    }),
  retireWorkspaceRole: async (id: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(workspaceRolePath(id), { method: "DELETE", signal });
  },
  setWorkspaceRoleAssignment: (roleId: string, memberId: string, assigned: boolean, signal: AbortSignal) =>
    request<{ role: CustomWorkspaceRole }>(`${workspaceRolePath(roleId)}/members/${encodeURIComponent(memberId)}`,
      { method: assigned ? "PUT" : "DELETE", signal }),
  listChannels: (signal: AbortSignal) => request<ChatChannelDirectory>("/api/chat/channels", { signal }),
  channelDirectoryState: (signal: AbortSignal) => request<ChatChannelDirectoryState>("/api/chat/channels/state", { signal }),
  createChannelGroup: (name: string, signal: AbortSignal) =>
    post<{ group: WorkspaceChannelGroup }>("/api/chat/channel-groups", { name }, signal),
  reorderChannelGroups: async (input: ReorderChannelGroupsInput, signal: AbortSignal): Promise<void> => {
    await requestResponse("/api/chat/channel-groups/order", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal,
    });
  },
  renameChannelGroup: (id: string, name: string, signal: AbortSignal) =>
    request<{ group: WorkspaceChannelGroup }>(`/api/chat/channel-groups/${encodeURIComponent(id)}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }), signal,
    }),
  removeChannelGroup: async (id: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(`/api/chat/channel-groups/${encodeURIComponent(id)}`, { method: "DELETE", signal });
  },
  setChannelGroupAssignment: async (id: string, channelKey: string, assigned: boolean, signal: AbortSignal): Promise<void> => {
    await requestResponse(`/api/chat/channel-groups/${encodeURIComponent(id)}/channels`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ channelKey, assigned }), signal,
    });
  },
  directMessagePeople: (signal: AbortSignal) =>
    request<{ people: ChatPerson[] }>("/api/chat/direct-messages/people", { signal }),
  openDirectMessage: (recipient: string | string[], signal: AbortSignal) =>
    post<{ channel: ChatChannel }>("/api/chat/direct-messages",
      typeof recipient === "string" ? { userId: recipient } : { userIds: recipient }, signal),
  setDirectMessageSidebarClosed: async (id: string, closed: boolean, signal?: AbortSignal) => {
    await requestResponse(`/api/chat/direct-messages/${encodeURIComponent(id)}/sidebar`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ closed }), signal,
    });
  },
  searchMessages: (query: string, filters: ChatSearchFilters, signal: AbortSignal) => {
    const params = new URLSearchParams({ q: query });
    for (const [key, value] of Object.entries(filters)) if (value !== undefined) params.set(key, String(value));
    return request<ChatSearchResponse>(`/api/chat/search?${params}`, { signal });
  },
  createChannel: (input: CreateChannelInput, signal: AbortSignal) =>
    post<{ channel: ChatChannel }>("/api/chat/channels", input, signal),
  forumPosts: (channelId: string, filters: { q?: string; tagId?: string; before?: string }, signal: AbortSignal) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
    const query = params.size ? `?${params}` : "";
    return request<ForumPostPage>(`${channelPath(channelId)}/forum-posts${query}`, { signal });
  },
  forumTags: (channelId: string, signal: AbortSignal) =>
    request<{ tags: ForumTag[] }>(`${channelPath(channelId)}/forum-tags`, { signal }),
  createForumTag: (channelId: string, name: string, signal: AbortSignal) =>
    post<{ tag: ForumTag }>(`${channelPath(channelId)}/forum-tags`, { name }, signal),
  renameForumTag: (channelId: string, tagId: string, name: string, signal: AbortSignal) =>
    request<{ tag: ForumTag }>(`${channelPath(channelId)}/forum-tags/${encodeURIComponent(tagId)}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }), signal,
    }),
  deleteForumTag: async (channelId: string, tagId: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(`${channelPath(channelId)}/forum-tags/${encodeURIComponent(tagId)}`, { method: "DELETE", signal });
  },
  updateForumPost: (channelId: string, postId: string, input: UpdateForumPostInput, signal?: AbortSignal) =>
    request<{ message: ChatMessage }>(`${channelPath(channelId)}/forum-posts/${encodeURIComponent(postId)}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal,
    }),
  updateChannel: (channelId: string, input: ChannelSettingsInput, signal: AbortSignal) =>
    request<{ channel: ChatChannel }>(channelPath(channelId), {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal,
    }),
  setChannelArchived: (channelId: string, archived: boolean, signal: AbortSignal) =>
    request<{ channel: ChatChannel }>(`${channelPath(channelId)}/archive`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ archived }), signal,
    }),
  deleteChannel: async (channelId: string, name: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(channelPath(channelId), {
      method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }), signal,
    });
  },
  channelMembers: (id: string, signal: AbortSignal) =>
    request<{ members: ChannelMemberChoice[] }>(`${channelPath(id)}/members`, { signal }),
  channelPeople: (id: string, shared: boolean, signal: AbortSignal) =>
    request<ChannelPeople>(`${shared ? federationChannelPath(id) : channelPath(id)}/people`, { signal }),
  channelPushPreferences: (id: string, signal: AbortSignal) =>
    request<ChannelPushPreferences>(`${channelPath(id)}/notifications`, { signal }),
  updateChannelPushPreferences: (id: string, preferences: ChannelPushPreferences, signal: AbortSignal) =>
    request<ChannelPushPreferences>(`${channelPath(id)}/notifications`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(preferences), signal,
    }),
  channelOwnershipChoices: (id: string, signal: AbortSignal) =>
    request<{ members: ChatPerson[] }>(`${channelPath(id)}/ownership`, { signal }),
  transferChannelOwnership: (id: string, memberId: string, signal: AbortSignal) =>
    request<{ channel: ChatChannel }>(`${channelPath(id)}/ownership`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ memberId }), signal,
    }),
  messageReferenceChoices: (id: string, signal: AbortSignal) =>
    request<MessageReferenceChoices>(`${channelPath(id)}/references`, { signal }),
  setChannelMember: async (channelId: string, memberId: string, allowed: boolean, signal: AbortSignal): Promise<void> => {
    await requestResponse(`${channelPath(channelId)}/members/${encodeURIComponent(memberId)}`,
      { method: allowed ? "PUT" : "DELETE", signal });
  },
  channelShare: (channelId: string, signal: AbortSignal) =>
    request<{ share: FederationShare | null }>(`${channelPath(channelId)}/share`, { signal }),
  createChannelShare: (channelId: string, signal: AbortSignal) =>
    post<{ share: FederationShare; url: string }>(`${channelPath(channelId)}/share`, {}, signal),
  revokeChannelShare: async (channelId: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(`${channelPath(channelId)}/share`, { method: "DELETE", signal });
  },
  federationManagement: (signal: AbortSignal) => request<FederationManagement>("/api/federation/management", { signal }),
  proposeFederation: (channelId: string, peerId: string, memberIds: string[], signal: AbortSignal) =>
    postNoContent(`${channelPath(channelId)}/federation`, { peerId, memberIds }, signal),
  decideFederation: (id: string, decision: "approve" | "decline" | "disconnect", signal: AbortSignal) =>
    postNoContent(`${federationRelationshipPath(id)}/decision`, { decision }, signal),
  inviteFederationMember: (id: string, userId: string, signal: AbortSignal) =>
    postNoContent(`${federationRelationshipPath(id)}/members`, { userId }, signal),
  removeFederationMember: async (id: string, grantId: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(`${federationRelationshipPath(id)}/members/${encodeURIComponent(grantId)}`,
      { method: "DELETE", signal });
  },
  federationInvitations: (signal: AbortSignal) =>
    request<{ invitations: FederationInvitation[] }>(federationInvitations, { signal }),
  decideFederationInvitation: (id: string, decision: "accept" | "decline", signal: AbortSignal) =>
    postNoContent(`${federationInvitations}/${encodeURIComponent(id)}`, { decision }, signal),
  sharedChannels: (signal: AbortSignal) =>
    request<{ channels: FederationChannel[]; canJoin: boolean }>(federationChannels, { signal }),
  joinSharedChannel: (url: string, signal: AbortSignal) =>
    post<{ channel: FederationChannel }>(federationChannels, { url }, signal),
  sharedSnapshot: (id: string, signal: AbortSignal) =>
    request<{ channel: FederationChannel; messages: ChatMessage[]; pending: FederationPending[]; offline?: true }>(
      federationChannelPath(id), { signal }),
  sendSharedMessage: (id: string, input: SendMessageInput) => post<{ pending: boolean }>(`${federationChannelPath(id)}/messages`, input),
  retrySharedMessage: (id: string, idempotencyKey: string, signal: AbortSignal) =>
    request<{ pending: boolean }>(`${federationChannelPath(id)}/messages/${encodeURIComponent(idempotencyKey)}/retry`, { method: "POST", signal }),
  resolveLink: (kind: ConversationLinkKind, id: string, signal: AbortSignal) =>
    request<{ channelId: string }>(`/api/chat/resolve/${kind}/${encodeURIComponent(id)}`, { signal }),
  chatHistory: (channelId: string, signal: AbortSignal, input?: ConversationHistoryPage | ConversationHistoryTarget) =>
    request<ChatHistory>(chatHistoryPath("history", channelId, input), { signal }),
  chatThread: (channelId: string, threadId: string, signal: AbortSignal, page?: ConversationHistoryPage) =>
    request<ChatThreadHistory>(chatHistoryPath("thread", channelId, page, threadId), { signal }),
  chatChanges: (channelId: string, after: number, signal: AbortSignal) =>
    request<ChatHistoryChanges>(chatHistoryPath("changes", channelId, { after }), { signal }),
  chatPins: (channelId: string, signal: AbortSignal) =>
    request<{ messages: ChatMessage[] }>(inChannel("/api/chat/pins", channelId), { signal }),
  messageLinkPreview: (channelId: string, messageId: string, editVersion: number, signal: AbortSignal) =>
    request<{ preview: MessageLinkPreviewData | null }>(messageLinkPreviewPath(channelId, messageId, editVersion), { signal }),
  removeMessageLinkPreview: async (channelId: string, messageId: string, editVersion: number): Promise<void> => {
    await requestResponse(messageLinkPreviewPath(channelId, messageId, editVersion), { method: "DELETE" });
  },
  send: (channelId: string, input: SendMessageInput, signal?: AbortSignal) => post<{ message: ChatMessage }>(inChannel("/api/chat/messages", channelId), input, signal),
  editMessage: (channelId: string, messageId: string, input: EditMessageInput) =>
    request<{ message: ChatMessage }>(`${channelPath(channelId)}/messages/${encodeURIComponent(messageId)}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
    }),
  deleteMessage: async (channelId: string, messageId: string): Promise<void> => {
    await requestResponse(`${channelPath(channelId)}/messages/${encodeURIComponent(messageId)}`, { method: "DELETE" });
  },
  setMessagePinned: async (channelId: string, messageId: string, pinned: boolean): Promise<void> => {
    await requestResponse(`${channelPath(channelId)}/messages/${encodeURIComponent(messageId)}/pin`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pinned }),
    });
  },
  uploadAttachment,
  discardAttachment: async (channelId: string, attachmentId: string): Promise<void> => {
    await requestResponse(attachmentUrl(channelId, attachmentId), { method: "DELETE" });
  },
  markRead: (channelId: string, input: MarkReadInput) => post<{ through: number }>(inChannel("/api/chat/read", channelId), input),
  activity: (signal: AbortSignal) => request<{ threads: ThreadActivityEntry[]; mentions: MentionActivityEntry[]; handoffs: HandoffActivityEntry[]; scheduledTasks: PersonalAgentTaskActivity[] }>("/api/chat/activity", { signal }),
  activitySummary: (signal: AbortSignal) => request<ChatActivitySummary>("/api/chat/activity/summary", { signal }),
  markPersonalAgentTaskRead: async (id: string, signal: AbortSignal) => {
    await requestResponse(`/api/chat/activity/scheduled-tasks/${encodeURIComponent(id)}/read`, { method: "POST", signal });
  },
  markMentionRead: async (messageId: string, signal: AbortSignal) => {
    await requestResponse(`/api/chat/activity/mentions/${encodeURIComponent(messageId)}/read`, { method: "POST", signal });
  },
  markHandoffRead: async (handoffId: string, signal: AbortSignal) => {
    await requestResponse(`/api/chat/activity/handoffs/${encodeURIComponent(handoffId)}/read`, { method: "POST", signal });
  },
  followThread: (threadId: string, following: boolean) =>
    post<{ following: boolean }>(`/api/chat/threads/${encodeURIComponent(threadId)}/follow`, { following }),
  threadAgentRuns: (channelId: string, threadId: string, signal: AbortSignal) =>
    request<{ runs: BuiltInAgentRun[] }>(agentRunsPath(channelId, threadId), { signal }),
  updateThreadAgentRun: (channelId: string, threadId: string, runId: string, action: "cancel" | "retry", signal: AbortSignal) =>
    post<{ run: BuiltInAgentRun }>(`${agentRunsPath(channelId, threadId)}/${encodeURIComponent(runId)}/${action}`, {}, signal),
  decideThreadAgentApproval: (channelId: string, threadId: string, runId: string, approvalId: string,
    decision: AgentApprovalDecision, signal: AbortSignal, edits?: AgentApprovalDraftEdits) =>
    post<{ run: BuiltInAgentRun }>(`${agentRunsPath(channelId, threadId)}/${encodeURIComponent(runId)}/approval`,
      { approvalId, decision, edits: decision === "approve" ? edits : undefined }, signal),
  reviseThreadAgentApproval: (channelId: string, threadId: string, runId: string, approvalId: string,
    instructions: string, edits: AgentApprovalDraftEdits, signal: AbortSignal) =>
    post<{ edits: AgentApprovalDraftEdits }>(`${agentRunsPath(channelId, threadId)}/${encodeURIComponent(runId)}/approval/draft`,
      { approvalId, instructions, edits }, signal),
  react: (channelId: string, messageId: string, input: SetReactionInput) =>
    post<{ reactions: MessageReaction[] }>(`${channelPath(channelId)}/messages/${encodeURIComponent(messageId)}/reactions`, input),
  reactionPeople: (channelId: string, messageId: string, signal?: AbortSignal) =>
    request<{ reactions: MessageReactionPeople[] }>(`${channelPath(channelId)}/messages/${encodeURIComponent(messageId)}/reactions`, { signal }),
  savedMessages: (signal: AbortSignal) => request<{ messages: SavedMessage[] }>("/api/chat/saved-messages", { signal }),
  setMessageSaved: (channelId: string, messageId: string, saved: boolean) =>
    request<{ message: SavedMessage | null }>(`${channelPath(channelId)}/messages/${encodeURIComponent(messageId)}/saved`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ saved }),
    }),
  composerDrafts: (signal: AbortSignal) => request<{ drafts: SyncedComposerDraft[] }>("/api/chat/drafts", { signal }),
  saveComposerDraft: (scope: string, expectedRevision: number, content: ComposerDraftContent | null, signal: AbortSignal) =>
    request<{ draft: SyncedComposerDraft; conflict?: true }>("/api/chat/drafts", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scope, expectedRevision, content }), signal,
    }),
  markUnread: (channelId: string, messageId: string) =>
    post<{ scopeId: string; through: number }>(`${channelPath(channelId)}/unread`, { messageId }),
  webhooks: (channelId: string, signal: AbortSignal) => request<{ webhooks: ChannelWebhook[] }>(inChannel("/api/chat/webhooks", channelId), { signal }),
  createWebhook: (channelId: string, name: string, signal: AbortSignal) =>
    post<WebhookCredentials>(inChannel("/api/chat/webhooks", channelId), { name }, signal),
  rotateWebhook: (channelId: string, id: string, signal: AbortSignal) =>
    post<WebhookCredentials>(inChannel(`/api/chat/webhooks/${encodeURIComponent(id)}/rotate`, channelId), {}, signal),
  deleteWebhook: async (channelId: string, id: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(inChannel(`/api/chat/webhooks/${encodeURIComponent(id)}`, channelId), { method: "DELETE", signal });
  },
  agents: (signal: AbortSignal) => request<ManagedAgentDirectory>(agentsPath, { signal }),
  agentOAuthConsent: (consentRequest: string, signal: AbortSignal) =>
    request<AgentOAuthConsentResponse>(`${agentOAuthConsentPath}?request=${encodeURIComponent(consentRequest)}`, { signal }),
  decideAgentOAuthConsent: (decision: AgentOAuthConsentDecision, signal: AbortSignal) =>
    post<{ redirectTo: string }>(agentOAuthConsentPath, decision, signal),
  agentOAuthGrants: (signal: AbortSignal) => request<{ grants: AgentOAuthGrant[] }>(agentOAuthGrantsPath, { signal }),
  revokeAgentOAuthGrant: async (id: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(`${agentOAuthGrantsPath}/${encodeURIComponent(id)}`, { method: "DELETE", signal });
  },
  createAgent: (name: string, { channelIds, allPublicChannels }: AgentChannelSelection, signal: AbortSignal) =>
    post<ManagedAgentCredentials>(agentsPath, { name, channelIds, ...(allPublicChannels && { allPublicChannels }) }, signal),
  updateAgentChannels: (id: string, { channelIds, allPublicChannels }: AgentChannelSelection, signal: AbortSignal) =>
    request<{ agent: ManagedAgentConnection }>(`${agentPath(id)}/channels`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channelIds, ...(allPublicChannels && { allPublicChannels }) }), signal,
    }),
  rotateAgent: (id: string, signal: AbortSignal) => post<ManagedAgentCredentials>(`${agentPath(id)}/rotate`, {}, signal),
  revokeAgent: async (id: string, signal: AbortSignal): Promise<void> => {
    await requestResponse(agentPath(id), { method: "DELETE", signal });
  },
};

export function messageForError(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.status < 500) return error.message;
  return fallback;
}
