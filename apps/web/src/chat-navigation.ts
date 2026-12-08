import { useEffect, useState } from "react";
import type { ChatMessage, PersonalAgentOrigin } from "@eldstad/protocol";
import type { ActivityReturn } from "./activity-inbox";
import { api, ApiError } from "./api";
import type { ConversationLinkKind } from "./api";

export const moderationNotificationPath = "/?settings=moderation";
export const openModerationEvent = "eldstad-open-moderation";

export type ChatLink = { kind: "activity" }
  | { kind: "dms" }
  | { kind: "saved" }
  | { kind: "personal-agent"; runId?: string }
  | { kind: "channels" | ConversationLinkKind; id: string }
  | { kind: "shared"; id: string; threadId?: string; messageId?: string };
export type ChatRoute = {
  link: ChatLink | null;
  knownChannelId?: string;
  fromActivity?: boolean;
  fromSaved?: boolean;
  activityReturn?: ActivityReturn;
  resumeDraft?: string;
  fromSearch?: string;
  fromMobileList?: "home" | "dms";
  fromConversation?: boolean;
  agentContext?: PersonalAgentOrigin;
};
export type ChatHistoryState = {
  eldstadFromActivity?: true;
  eldstadFromSaved?: true;
  eldstadActivityReturn?: ActivityReturn;
  eldstadFromSearch?: string;
  eldstadSearchReturn?: string;
  eldstadFromMobileList?: ChatRoute["fromMobileList"];
  eldstadFromConversation?: true;
  eldstadAgentContext?: PersonalAgentOrigin;
};
type LinkResolution = { route: ChatRoute; channelId?: string; error?: "unavailable" | "offline" };

function currentLink(): ChatLink | null {
  if (/^\/activity\/?$/.test(window.location.pathname)) return { kind: "activity" };
  if (/^\/dms\/?$/.test(window.location.pathname)) return { kind: "dms" };
  if (/^\/saved\/?$/.test(window.location.pathname)) return { kind: "saved" };
  if (/^\/personal-agent\/?$/.test(window.location.pathname)) {
    const runId = new URLSearchParams(window.location.search).get("run")?.toLowerCase();
    return { kind: "personal-agent", runId: runId && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(runId) ? runId : undefined };
  }
  const shared = /^\/shared\/([^/]+)(?:\/threads\/([^/]+))?\/?$/.exec(window.location.pathname);
  if (shared?.[1]) return {
    kind: "shared", id: shared[1].toLowerCase(), threadId: shared[2]?.toLowerCase(),
    messageId: new URLSearchParams(window.location.search).get("message")?.toLowerCase(),
  };
  const match = /^\/(channels|threads|messages|handoffs)\/([^/]+)\/?$/.exec(window.location.pathname);
  if (!match) return null;
  const [, kind, id] = match;
  if (!(kind === "channels" || kind === "threads" || kind === "messages" || kind === "handoffs") || !id) return null;
  return { kind, id: id.toLowerCase() };
}

export function currentRoute(): ChatRoute {
  const link = currentLink();
  const state = window.history.state as ChatHistoryState | null;
  const activityReturn = link?.kind === "activity" && state?.eldstadActivityReturn;
  return {
    link,
    fromActivity: link?.kind !== "activity" && state?.eldstadFromActivity === true,
    fromSaved: link?.kind === "messages" && state?.eldstadFromSaved === true,
    activityReturn: activityReturn || undefined,
    fromSearch: link ? state?.eldstadFromSearch : undefined,
    fromMobileList: state?.eldstadFromMobileList,
    fromConversation: state?.eldstadFromConversation,
    agentContext: link?.kind === "personal-agent" ? state?.eldstadAgentContext : undefined,
  };
}

export function chatPath(link: ChatLink | null) {
  if (!link) return "/";
  if (link.kind === "activity" || link.kind === "dms" || link.kind === "saved") return `/${link.kind}`;
  if (link.kind === "personal-agent") return link.runId ? `/personal-agent?run=${encodeURIComponent(link.runId)}` : "/personal-agent";
  const base = "/" + link.kind + "/" + encodeURIComponent(link.id);
  if (link.kind !== "shared") return base;
  const thread = link.threadId ? "/threads/" + encodeURIComponent(link.threadId) : "";
  const message = link.messageId ? "?message=" + encodeURIComponent(link.messageId) : "";
  return base + thread + message;
}

export function useChannelLinkResolution(route: ChatRoute, onSignOut: () => void) {
  const [linkResolution, setLinkResolution] = useState<LinkResolution>();
  const [linkAttempt, setLinkAttempt] = useState(0);

  useEffect(() => {
    const target = route.link;
    if (!target || target.kind === "activity" || target.kind === "dms" || target.kind === "saved" || target.kind === "personal-agent" || target.kind === "channels"
      || target.kind === "shared" || route.knownChannelId) return;
    const controller = new AbortController();
    api.resolveLink(target.kind, target.id, controller.signal).then(({ channelId }) => {
      if (!controller.signal.aborted) setLinkResolution({ route, channelId });
    }).catch((error) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSignOut();
      else setLinkResolution({ route, error: error instanceof ApiError && [400, 403, 404].includes(error.status) ? "unavailable" : "offline" });
    });
    return () => controller.abort();
  }, [route, linkAttempt, onSignOut]);

  function retry() {
    setLinkResolution(undefined);
    setLinkAttempt((attempt) => attempt + 1);
  }

  return { resolution: linkResolution?.route === route ? linkResolution : undefined, retry };
}

export function linkedConversation(link: ChatLink | null, messages?: ChatMessage[], forumChannel = false) {
  const sharedLink = link?.kind === "shared" ? link : null;
  const messageLink = link && link.kind !== "channels" && link.kind !== "shared" && link.kind !== "activity" && link.kind !== "dms" && link.kind !== "saved"
    && link.kind !== "personal-agent" ? link : null;
  const linkedMessage = messageLink && messages?.find((message) => messageLink.kind === "handoffs"
    ? message.handoff?.id === messageLink.id : message.id === messageLink.id);
  const missingSharedThread = Boolean(sharedLink?.threadId && !messages?.some(({ id, threadId }) => id === sharedLink.threadId && threadId === null));
  const linkedSharedMessage = sharedLink?.messageId && messages?.find((message) => message.id === sharedLink.messageId
    && message.threadId === (sharedLink.threadId ?? null));
  const unavailableLink = missingSharedThread || Boolean(sharedLink?.messageId && !linkedSharedMessage)
    || (messageLink && (!linkedMessage || (messageLink.kind === "threads" && linkedMessage.threadId !== null)));
  const postLink = forumChannel && messageLink?.kind === "messages" && linkedMessage?.threadId === null;
  const threadId = unavailableLink ? null : sharedLink ? sharedLink.threadId ?? null
    : messageLink?.kind === "threads" || postLink ? linkedMessage?.id ?? null : linkedMessage?.threadId ?? null;

  return { messageLink, linkedMessage, linkedSharedMessage, unavailableLink, threadId };
}
