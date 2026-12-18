import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  ChatAuthor, ChatChannel, ChatMessage, ChatUser, EditMessageInput, SetReactionInput,
  PersonalAgentOrigin, PersonalAgentWritingDraft, SavedMessage, SendMessageInput,
} from "@eldstad/protocol";
import { personalAgentQuestionLimit } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import type { BrowserSession, CompanySsoResult } from "./api";
import { AccountSettings } from "./account-settings";
import type { SettingsEntry } from "./account-settings";
import { messageDestination } from "./copy-link";
import { ActionMenu, CopyLinkAction } from "./action-menu";
import { ActivityInbox } from "./activity-inbox";
import type { ActivityDestination } from "./activity-inbox";
import { Avatar } from "./avatar";
import { ChannelActionRibbon } from "./channel-action-ribbon";
import { ChannelWorkflowManager, StartChannelWorkflowDialog, useChannelAgentWorkflows } from "./channel-agent-workflow";
import { ChannelDetails } from "./channel-details";
import { ChannelTopicText } from "./channel-topic-text";
import { JoinSharedChannel } from "./channel-sharing";
import { SupportCaseCard, SupportCasesDialog, SupportCaseStatus, useChannelSupportCases } from "./channel-support-workflow";
import { ChannelWorkflowDialog } from "./channel-workflow-dialog";
import { Composer, DraftMarker } from "./chat-composer";
import { useActivity, useChannelDirectory, useChatData, useSavedMessages } from "./chat-data";
import { createConversationCache } from "./conversation-cache";
import type { TimelinePosition } from "./conversation-cache";
import { createWorkspaceLive } from "./workspace-live";
import { ChatIcon, GroupAvatar } from "./chat-icons";
import { Message, canChangeMessage, messageAnchor } from "./chat-message";
import { useChatViewport } from "./chat-viewport";
import { chatPath, currentRoute, linkedConversation, openModerationEvent, useChannelLinkResolution } from "./chat-navigation";
import type { ChatHistoryState, ChatLink, ChatRoute } from "./chat-navigation";
import { useOptimisticSend } from "./use-optimistic-send";
import { Timeline, splitConversationMessages } from "./chat-timeline";
import { relativeCalendarDay } from "./clock-format";
import { canSendDraft, EMPTY_DRAFT, useComposerDrafts } from "./composer-attachments";
import { draftScope } from "./composer-draft-storage";
import { threadReplyPreview } from "./conversation-timeline";
import { ConversationTyping } from "./conversation-typing";
import { GroupParticipants } from "./direct-participants";
import { useDraftDestinations } from "./draft-destinations";
import { ForumPinnedLabel, ForumPosts } from "./forum-posts";
import { EditForumPostTags, EditForumPostTitle, ForumTagLabels, ManageForumTags, useForumTags } from "./forum-tags";
import { MemberProfileCard } from "./member-profile-card";
import { ModerationReportDialog } from "./moderation";
import { clearMentionPushOnSignOut } from "./mention-notifications";
import { DeleteMessageDialog, MessageControls, MessageReactionsDialog, ReactionList } from "./message-actions";
import { MobileNavigation } from "./mobile-navigation";
import type { MobileTab } from "./mobile-navigation";
import { PersonalAgentComposer, PersonalAgentPage, PersonalAgentPreview } from "./personal-agent";
import { defaultPersonalAgentName, sameAgentOrigin, usePersonalAgent } from "./personal-agent-data";
import { useRecentConversations } from "./recent-conversations";
import { useReconnectNotice } from "./reconnect-notice";
import { ResizableColumn } from "./resizable-column";
import { SavedMessages } from "./saved-messages";
import { Search } from "./search";
import type { SearchDraft, SearchView } from "./search";
import type { SearchDestination } from "./search-destinations";
import { useSharedChatData, useSharedDirectory } from "./shared-chat-data";
import { SidebarChannels } from "./sidebar-channels";
import { DismissibleDirectMessage, useCollapsedChannelGroups } from "./sidebar-organization";
import { phoneLayoutQuery, useSidebarSwipe } from "./sidebar-swipe";
import { ThreadAgentRuns } from "./thread-agent-runs";
import { useLocalCalendarDays, useTimeFormatters } from "./time-format";
import { WorkspaceLogo } from "./workspace-logo";
import { MessagePreviewCacheContext } from "./message-link-preview";
import type { ModerationReportInput } from "@eldstad/protocol";

type ConversationTarget = { kind: "channels" | "shared"; id: string };
type DeleteTarget = { messageId: string; threadId: string | null; channelId: string; opener?: HTMLElement };
type WorkflowDialogSelection = { kind: "configure" | "cases" } | { kind: "start"; workflowId: string };

function PendingComposer() {
  return <div className="composer" aria-hidden="true">
    <div className="composer-box"><div className="composer-row"><span className="send" style={{ visibility: "hidden" }} /></div></div>
  </div>;
}

function OpeningConversation() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 400);
    return () => window.clearTimeout(timer);
  }, []);
  return visible ? <p className="opening-conversation" role="status">Opening conversation…</p> : null;
}

export function Brand() {
  return <div className="brand"><span className="brand-mark" aria-hidden="true" />Eldstad</div>;
}

export function Chat({ user, googleSignIn, passkeySignIn, openSettingsSection, googleLinkError, demo, companySsoResult,
  onSignInOptionsChanged, onProfileUpdated, onSignOut }: {
  user: ChatUser; onProfileUpdated: (user: ChatUser) => void; onSignOut: () => void;
  googleSignIn: boolean; passkeySignIn: boolean; openSettingsSection?: "security" | "signin" | "moderation"; googleLinkError?: string;
  demo: boolean; companySsoResult?: CompanySsoResult;
  onSignInOptionsChanged: (session: BrowserSession) => void;
}) {
  const { time, dateTime, date, relativeDate } = useTimeFormatters();
  const calendarDays = useLocalCalendarDays();
  useChatViewport();
  const [workspaceLive] = useState(createWorkspaceLive);
  const [cache] = useState(() => createConversationCache(user.id));
  const { directory, failed: directoryFailed, refresh: refreshDirectory } = useChannelDirectory(onSignOut, workspaceLive, cache);
  const { directory: sharedDirectory, refresh: refreshSharedDirectory } = useSharedDirectory(onSignOut);
  const [route, setRoute] = useState(currentRoute);
  const { resolution, retry: retryLinkResolution } = useChannelLinkResolution(route, onSignOut);
  const { link, knownChannelId } = route;
  const [phoneLayout, setPhoneLayout] = useState(() => window.matchMedia(phoneLayoutQuery).matches);
  const mobileHome = phoneLayout && !link;
  const directsOpen = link?.kind === "dms";
  const activityOpen = link?.kind === "activity";
  const mobileList = mobileHome ? "home" : phoneLayout && directsOpen ? "dms" : undefined;
  const savedOpen = link?.kind === "saved";
  const personalAgentLink = link?.kind === "personal-agent" ? link : null;
  const personalAgent = usePersonalAgent(Boolean(personalAgentLink), onSignOut, personalAgentLink?.runId);
  const personalAgentName = personalAgent.data?.agent?.name ?? defaultPersonalAgentName;
  const [personalPrompt, setPersonalPrompt] = useState<PersonalAgentOrigin>();
  const [agentSetupOrigin, setAgentSetupOrigin] = useState<PersonalAgentOrigin>();
  const [usedAgentRuns, setUsedAgentRuns] = useState<ReadonlySet<string>>(() => new Set());
  const [personalDraftFeedback, setPersonalDraftFeedback] = useState<{ scope: string; message?: string; error?: string }>();
  const sharedLink = link?.kind === "shared" ? link : null;
  const selectedLocalId = sharedLink || mobileHome || directsOpen || activityOpen || savedOpen || personalAgentLink ? undefined : link?.kind === "channels" ? link.id
    : link ? knownChannelId ?? resolution?.channelId : directory?.defaultChannelId;
  const selectedChannelId = sharedLink?.id ?? selectedLocalId;
  const localTarget = link?.kind === "messages" || link?.kind === "threads" || link?.kind === "handoffs"
    ? { kind: link.kind, id: link.id } : undefined;
  const local = useChatData(selectedLocalId, localTarget,
    localTarget ? route : undefined, onSignOut, refreshDirectory, workspaceLive, cache);
  const saveChannelPosition = useCallback((position: TimelinePosition | undefined) => {
    if (selectedLocalId) cache.savePosition(selectedLocalId, position);
  }, [cache, selectedLocalId]);
  const shared = useSharedChatData(sharedLink?.id, onSignOut, refreshSharedDirectory);
  const { data: activityData, summary: activitySummary, failed: activityFailed, refresh: refreshActivity,
    refreshFeed: refreshActivityFeed } = useActivity(activityOpen, onSignOut, workspaceLive);
  const { data: savedData, failed: savedFailed, refresh: refreshSaved } = useSavedMessages(onSignOut);
  const savedMessageIds = new Set(savedData?.messages.map(({ messageId }) => messageId));
  const directMessages = directory?.directMessages ?? [];
  const archivedChannels = directory?.archivedChannels ?? [];
  const visibleChannelIds = new Set([...(directory?.channels ?? []), ...archivedChannels, ...directMessages].map(({ id }) => id));
  const unreadDirectCount = directMessages.filter(({ direct }) => !direct?.sidebarClosed && direct?.unread).length;
  const activityThreads = directory && activityData?.threads.filter(({ channelId }) => visibleChannelIds.has(channelId));
  const activityMentions = directory && activityData?.mentions?.filter(({ channelId }) => visibleChannelIds.has(channelId));
  const activityHandoffs = directory && activityData?.handoffs?.filter(({ channelId }) => visibleChannelIds.has(channelId));
  const scheduledActivity = activityData?.scheduledTasks;
  const focusedRun = personalAgentLink?.runId ? personalAgent.data?.runs.find(({ id }) => id === personalAgentLink.runId) : undefined;
  const scheduledToAcknowledge = focusedRun && activitySummary?.unreadScheduledRunIds.includes(focusedRun.id) ? focusedRun.id : undefined;
  const unreadActivityCount = activitySummary?.unreadCount ?? 0;
  const activityBadgeLabel = `${unreadActivityCount} unread ${unreadActivityCount === 1 ? "item" : "items"}`;
  const workspace = directory?.workspace;
  const canModerate = workspace?.canManageMembers;
  const openReportCount = activitySummary?.openModerationReports ?? 0;
  const communityMode = Boolean(workspace?.communityMode);
  const channelAgentsAvailable = !communityMode || workspace?.communityChannelAgentsEnabled;
  const communityMember = communityMode && workspace?.role === "member";
  const { collapsedGroups, toggleGroup } = useCollapsedChannelGroups(user.id, workspace?.id);
  const [ownershipChange, setOwnershipChange] = useState<{
    route: ChatRoute; previous: ChatChannel; channel: ChatChannel; newOwnerName?: string;
  }>();
  const currentOwnershipChange = ownershipChange?.route === route ? ownershipChange : undefined;
  const localChannel = local.snapshot?.channel;
  const updatedChannel = currentOwnershipChange?.previous === localChannel ? currentOwnershipChange?.channel : undefined;
  const channel = sharedLink ? shared.snapshot && {
    ...shared.snapshot.channel, visibility: "private" as const, canManageSettings: false,
    canManageWebhooks: false, canManageMembers: false, canShare: false,
  } : updatedChannel ?? localChannel;
  const forumChannel = !sharedLink && localChannel?.kind === "forum";
  const forumTags = useForumTags(forumChannel ? local.snapshot?.channel : undefined, onSignOut);
  const [forumDialog, setForumDialog] = useState<
    { route: ChatRoute; kind: "manage-tags" } | { route: ChatRoute; kind: "edit-tags" | "edit-title"; postId: string }
  >();
  const threadMenuButton = useRef<HTMLElement>(null);
  const canPost = channel?.canPost !== false;
  const postingRole = localChannel?.postingPolicy === "moderators" ? workspace?.role : undefined;
  const snapshotRole = local.snapshot?.workspace.role;
  const workspaceRole = workspace?.role ?? snapshotRole;
  const canDeleteAnyPost = workspaceRole === "owner" || workspaceRole === "admin";
  useEffect(() => {
    if (postingRole && postingRole !== snapshotRole) local.reload();
  }, [postingRole, snapshotRole, local.reload]);
  const direct = sharedLink ? undefined : local.snapshot?.channel.direct;
  const groupParticipants = direct && "participants" in direct ? direct.participants : undefined;
  const retainedThread = local.snapshot?.thread;
  const localThread = local.targetStatus === "ready" ? retainedThread : undefined;
  const messages = sharedLink ? shared.snapshot?.messages : local.snapshot?.page.messages;
  const status = sharedLink ? shared.status : local.status;
  const peerOffline = shared.snapshot?.offline;
  const reconnectNotice = useReconnectNotice(status === "offline" && !peerOffline ? channel?.id : undefined);
  const workflowChannel = !demo && !communityMode && !sharedLink && !direct && !forumChannel && localChannel && !localChannel.archivedAt && !localChannel.sharedWith
    ? localChannel : undefined;
  const support = useChannelSupportCases(workflowChannel, local.snapshot?.cursor, onSignOut);
  const workflows = useChannelAgentWorkflows(workflowChannel, onSignOut);
  const workflowActions = canPost ? workflows.data?.workflows.filter(({ canStart }) => canStart) ?? [] : [];
  const supportCases = new Map(support.data?.cases.map((supportCase) => [supportCase.threadId, supportCase]));
  const canOpenWorkflowBuilder = workflows.data?.canManage ?? Boolean(workflowChannel && channel?.canManageSettings
    && (workspace?.role === "admin" || workspace?.role === "owner"));
  const channels = (directory?.channels ?? []).filter(({ id }) => local.status !== "unavailable" || id !== selectedLocalId);
  const sharedChannels = (sharedDirectory?.channels ?? []).filter(({ id }) => status !== "unavailable" || id !== sharedLink?.id);
  const refresh = sharedLink ? shared.refresh : local.refresh;
  const loadedChannelId = local.snapshot?.channel.id;
  const listedChannel = loadedChannelId && visibleChannelIds.has(loadedChannelId);
  const emptyDirectMessage = Boolean(local.snapshot?.channel.direct && !local.snapshot.page.messages.length);
  let recentKey: string | undefined;
  if (!activityOpen && channel && status !== "unavailable") {
    if (sharedLink) recentKey = "shared:" + sharedLink.id;
    else if (listedChannel) {
      if (groupParticipants) recentKey = "group:" + channel.id;
      else recentKey = direct && "peerId" in direct ? "person:" + direct.peerId : "channel:" + channel.id;
    }
  }
  const recentKeys = useRecentConversations(user.id, recentKey);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchRecipients, setSearchRecipients] = useState<readonly string[]>();
  const [searchChannelId, setSearchChannelId] = useState<string>();
  const [searchRestore, setSearchRestore] = useState<SearchView>();
  const [accountPanel, setAccountPanel] = useState<SettingsEntry | undefined>(() => openSettingsSection && openSettingsSection !== "moderation"
    ? { section: openSettingsSection } : undefined);
  const [accountPanelRevision, setAccountPanelRevision] = useState(0);
  const openModerationOnLoad = useRef(openSettingsSection === "moderation");
  const moderationButton = useRef<HTMLButtonElement>(null);
  const [securityError, setSecurityError] = useState(googleLinkError);
  const [ssoResult, setSsoResult] = useState(companySsoResult);
  const [closingDirect, setClosingDirect] = useState<string>();
  const [sidebarError, setSidebarError] = useState("");
  const [joinOpen, setJoinOpen] = useState(false);
  const [detailsRoute, setDetailsRoute] = useState<ChatRoute>();
  const [workflowDialog, setWorkflowDialog] = useState<{ visit: ChatRoute; selection: WorkflowDialogSelection }>();
  const activeWorkflowDialog = workflowChannel && workflowDialog?.visit === route ? workflowDialog.selection : undefined;
  const workflowDialogKind = activeWorkflowDialog?.kind;
  const activeWorkflowAction = activeWorkflowDialog?.kind === "start"
    ? workflowActions.find(({ id }) => id === activeWorkflowDialog.workflowId) : undefined;
  const workflowOpener = useRef<HTMLElement>(null);
  const currentWorkflowVisit = useRef(route);
  useLayoutEffect(() => { currentWorkflowVisit.current = route; }, [route]);
  const canOpenDetails = !sharedLink || shared.status === "online";
  const detailsOpen = canOpenDetails && detailsRoute === route;
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget>();
  const [reportTarget, setReportTarget] = useState<{ target: ModerationReportInput["target"]; opener: HTMLElement; visit: ChatRoute }>();
  const activeReport = reportTarget?.visit === route ? reportTarget : undefined;
  const [reactionTarget, setReactionTarget] = useState<{
    channelId: string; messageId: string; opener: HTMLElement; visit: ChatRoute;
  }>();
  const activeReactionTarget = reactionTarget?.visit === route ? reactionTarget : undefined;
  const [profileTarget, setProfileTarget] = useState<{ person: ChatAuthor; opener: HTMLElement; visit: ChatRoute }>();
  const activeProfile = profileTarget?.visit === route ? profileTarget : undefined;
  const mobileBack = useRef<() => void>(undefined);
  const swipeBack = useCallback(() => mobileBack.current?.(), []);
  const canSwipeBack = phoneLayout && !(mobileList || activityOpen || searchOpen || accountPanel || joinOpen || deleteTarget
    || detailsOpen || workflowDialogKind || activeReactionTarget || activeProfile || activeReport);
  const sidebarSwipeRef = useSidebarSwipe(canSwipeBack, swipeBack);
  const workspaceSurface = !phoneLayout ? "desktop" : mobileHome ? "list" : canSwipeBack ? "detail" : "workspace";
  const workspaceName = workspace?.name;
  const { drafts, getDraft, updateDraft, clearDraft, addAttachments, removeAttachment, retryAttachment,
    resolveDraft, syncState, acceptAgentThreadDraft } = useComposerDrafts(onSignOut, user.id);
  const [forumComposerChannel, setForumComposerChannel] = useState<string>();
  const { destinations: draftDestinations, unlistedDirectMessages } = useDraftDestinations(
    drafts, directory, sharedChannels, directsOpen || (searchOpen && searchRecipients === undefined), onSignOut);
  const draftConversations = new Set([...draftDestinations.values()].map(({ kind, channelId }) => draftScope(kind, channelId)));
  const [actionError, setActionError] = useState("");
  const [actionNotice, setActionNotice] = useState("");
  const [actionsInFlight, setActionsInFlight] = useState<string[]>([]);
  const [explicitUnread, setExplicitUnread] = useState<{ visit: ChatRoute; scope: string }>();
  const outbox = useOptimisticSend(user, local.snapshot, () => {
    local.refresh();
    refreshActivity();
    if (direct) refreshDirectory();
  }, onSignOut);
  const outgoing = useRef(new Set<string>());
  const actionRequests = useRef(new Set<string>());
  const backButton = useRef<HTMLButtonElement>(null);
  const threadHeading = useRef<HTMLHeadingElement>(null);
  const returnThreadFocus = useRef<string>(undefined);
  const mobileSearchButton = useRef<HTMLButtonElement>(null);
  const mobileListHeading = useRef<HTMLHeadingElement>(null);
  const mobileListScroll = useRef<HTMLDivElement>(null);
  const [unreadExpanded, setUnreadExpanded] = useState(false);
  const mobileListPositions = useRef({ home: 0, dms: 0 });
  const mobileListReturn = useRef<Partial<Record<"home" | "dms", string>>>({});
  const activeChannel = useRef<HTMLButtonElement>(null);
  const searchOpener = useRef<HTMLElement>(null);
  const railSearch = useRef<HTMLButtonElement>(null);
  const searchVisits = useRef(new Map<string, SearchView>());
  const searchDestination = useRef<string>(undefined);
  const directMessageButton = useRef<HTMLButtonElement>(null);
  const conversationHeading = useRef<HTMLHeadingElement>(null);
  const focusConversation = useRef<ConversationTarget>(undefined);
  const activityHeading = useRef<HTMLHeadingElement>(null);
  const savedHeading = useRef<HTMLHeadingElement>(null);
  const agentHeading = useRef<HTMLHeadingElement>(null);
  const accountButton = useRef<HTMLElement>(null);
  const signOutRequest = useRef(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState("");
  const settingsOpener = useRef<HTMLElement>(null);

  useEffect(() => {
    if (canModerate === undefined) return;
    function openQueue() {
      settingsOpener.current = moderationButton.current;
      setAccountPanel({ section: "moderation" });
      setAccountPanelRevision((revision) => revision + 1);
      refreshActivity();
    }
    if (openModerationOnLoad.current) {
      openModerationOnLoad.current = false;
      if (canModerate) openQueue();
    }
    if (!canModerate) return;
    function handleNotification(event: Event) {
      event.preventDefault();
      openQueue();
    }
    window.addEventListener(openModerationEvent, handleNotification);
    return () => window.removeEventListener(openModerationEvent, handleNotification);
  }, [canModerate, refreshActivity]);
  const channelMenuButton = useRef<HTMLElement>(null);
  const channelDetailsButton = useRef<HTMLButtonElement>(null);
  const joinButton = useRef<HTMLButtonElement>(null);
  const focusAfterDelete = useRef<{ target: DeleteTarget; route: ChatRoute }>(undefined);
  const profileVersion = useRef<string>(undefined);
  const profileEdits = useRef(0);
  useEffect(() => {
    if (!canOpenDetails) setDetailsRoute(undefined);
  }, [canOpenDetails]);
  const anchorMessages = localTarget ? local.targetMessage ? [local.targetMessage] : undefined : messages;
  const { messageLink, linkedMessage, linkedSharedMessage, unavailableLink: missingLink, threadId } = linkedConversation(link, anchorMessages, forumChannel);
  const targetPending = local.targetStatus === "loading";
  const targetOffline = local.targetStatus === "offline";
  const unavailableLink = !targetPending && !targetOffline && missingLink;
  const offlineSharedThreadId = shared.snapshot?.offline ? sharedLink?.threadId : undefined;
  const openingRoot = targetPending && localTarget?.kind === "threads"
    ? local.snapshot?.page.messages.find(({ id }) => id === localTarget.id) : undefined;
  const openThreadId = threadId ?? offlineSharedThreadId ?? openingRoot?.id;
  const focusId = linkedSharedMessage ? messageAnchor(threadId ? "thread" : "channel", linkedSharedMessage.id)
    : linkedMessage && (messageLink?.kind === "handoffs" ? `handoff-${messageLink.id}`
      : messageLink?.kind === "messages" ? messageAnchor(threadId ? "thread" : "channel", linkedMessage.id) : null);
  // The acknowledgment endpoint checks the stored audience, including recipients captured for role mentions.
  const mentionToAcknowledge = messageLink?.kind === "messages" && linkedMessage && !linkedMessage.deleted && linkedMessage.author.id !== user.id
    && linkedMessage.references?.some(({ kind, id }) => kind === "role" || (kind === "user" && id === user.id)) ? linkedMessage.id : undefined;
  const mentionEditVersion = mentionToAcknowledge ? linkedMessage?.editVersion : undefined;
  const handoffToAcknowledge = messageLink?.kind === "handoffs" && linkedMessage && !linkedMessage.deleted
    && linkedMessage.handoff?.recipient.id === user.id ? messageLink.id : undefined;
  const agentRunAnchor = focusedRun && `personal-agent-run-${focusedRun.id}`;
  const activityAnchor = route.fromActivity && (focusId || agentRunAnchor);
  const fromSearch = route.fromSearch !== undefined && searchVisits.current.has(route.fromSearch);
  const screenBackLabel = route.fromSaved ? "Saved" : route.fromActivity ? "Activity" : undefined;
  const centeredAnchor = (fromSearch || route.fromSaved) && focusId;
  const acknowledgedId = mentionToAcknowledge ?? handoffToAcknowledge ?? scheduledToAcknowledge;
  const acknowledgeTarget = scheduledToAcknowledge ? agentRunAnchor : focusId;
  const acknowledgeActivity = mentionToAcknowledge ? api.markMentionRead
    : handoffToAcknowledge ? api.markHandoffRead : api.markPersonalAgentTaskRead;
  const activityCovered = searchOpen || Boolean(accountPanel) || joinOpen || Boolean(deleteTarget) || Boolean(activeReport) || detailsOpen
    || Boolean(activeReactionTarget) || Boolean(activeProfile)
    || Boolean(workflowDialogKind) || explicitUnread?.visit === route;

  const loadReactionPeople = useCallback(async (channelId: string, messageId: string, signal?: AbortSignal) => {
    try {
      return (await api.reactionPeople(channelId, messageId, signal)).reactions;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onSignOut();
      throw error;
    }
  }, [onSignOut]);

  const loadSelectedReactionPeople = useCallback((signal?: AbortSignal) => activeReactionTarget
    ? loadReactionPeople(activeReactionTarget.channelId, activeReactionTarget.messageId, signal)
    : Promise.resolve([]), [activeReactionTarget, loadReactionPeople]);

  const openSearch = useCallback((opener = document.activeElement, recipients?: readonly string[], channelId?: string) => {
    searchOpener.current = opener instanceof HTMLElement ? opener : null;
    setSearchRecipients(recipients);
    setSearchChannelId(channelId);
    setSearchRestore(undefined);
    setSearchOpen(true);
  }, []);

  const closeSearch = useCallback(() => {
    const opener = searchOpener.current;
    setSearchOpen(false);
    setSearchRestore(undefined);
    requestAnimationFrame(() => {
      const fallback = window.matchMedia(phoneLayoutQuery).matches
        ? mobileSearchButton.current ?? threadHeading.current ?? conversationHeading.current ?? activityHeading.current ?? savedHeading.current ?? agentHeading.current
        : railSearch.current;
      (opener?.isConnected && opener.getClientRects().length ? opener : fallback)?.focus({ preventScroll: true });
    });
  }, []);

  const directoryReady = Boolean(directory);
  useEffect(() => {
    if (!directoryReady) return;
    function handleShortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey
        || (!event.metaKey && !event.ctrlKey) || event.key.toLowerCase() !== "k") return;
      if (!searchOpen && document.querySelector("dialog[open]")) return;
      event.preventDefault();
      if (searchOpen) closeSearch();
      else openSearch();
    }
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [directoryReady, searchOpen, openSearch, closeSearch]);

  useEffect(() => {
    const next = directory?.profileVersion;
    if (next === undefined || next === profileVersion.current) return;
    const firstLoad = profileVersion.current === undefined;
    profileVersion.current = next;
    if (firstLoad) return;
    local.reload();
    void refreshActivityFeed();
    const controller = new AbortController();
    const edits = profileEdits.current;
    void api.session(controller.signal).then(({ user: updated }) => {
      if (!controller.signal.aborted && edits === profileEdits.current && updated?.id === user.id) onProfileUpdated(updated);
    }).catch(() => {});
    return () => controller.abort();
  }, [directory?.profileVersion, local.reload, refreshActivityFeed, onProfileUpdated, user.id]);

  useEffect(() => {
    if (activityOpen && directory && !route.activityReturn) activityHeading.current?.focus({ preventScroll: true });
  }, [activityOpen, Boolean(directory), route.activityReturn]);

  useEffect(() => {
    if (!savedOpen || !directoryReady) return;
    savedHeading.current?.focus({ preventScroll: true });
    void refreshSaved();
  }, [savedOpen, directoryReady, refreshSaved]);

  useEffect(() => {
    if (personalAgentLink && directory && !personalAgentLink.runId && !route.agentContext) agentHeading.current?.focus({ preventScroll: true });
  }, [personalAgentLink, Boolean(directory), route.agentContext]);

  useEffect(() => {
    if (loadedChannelId && directory && !listedChannel && !emptyDirectMessage) local.refresh();
  }, [directory, loadedChannelId, listedChannel, emptyDirectMessage, local.refresh]);

  const sharedChannel = shared.snapshot?.channel;
  const listedSharedChannel = sharedDirectory?.channels.find(({ id }) => id === sharedLink?.id);
  useEffect(() => {
    if (sharedChannel && listedSharedChannel && (sharedChannel.name !== listedSharedChannel.name
      || sharedChannel.workspaceName !== listedSharedChannel.workspaceName)) refreshSharedDirectory();
  }, [sharedChannel?.name, sharedChannel?.workspaceName, listedSharedChannel?.name, listedSharedChannel?.workspaceName, refreshSharedDirectory]);

  useEffect(() => {
    const target = focusConversation.current;
    const visibleId = target?.kind === "shared" ? shared.snapshot?.channel.id : loadedChannelId;
    const heading = conversationHeading.current;
    if (!target || target.id !== visibleId || !heading || activityOpen || searchOpen) return;
    focusConversation.current = undefined;
    heading.focus({ preventScroll: true });
  }, [loadedChannelId, shared.snapshot?.channel.id, activityOpen, searchOpen]);

  useLayoutEffect(() => {
    const id = directory?.defaultChannelId;
    if (phoneLayout || link || !id || window.location.pathname !== "/") return;
    // Keep an open conversation anchored when the workspace default changes.
    const destination = { kind: "channels" as const, id };
    window.history.replaceState(null, "", chatPath(destination));
    setRoute({ link: destination });
  }, [directory?.defaultChannelId, link, phoneLayout]);

  useLayoutEffect(() => {
    const updateLink = () => {
      const next = currentRoute();
      const historyState = window.history.state as ChatHistoryState | null;
      const returnId = historyState?.eldstadSearchReturn;
      const restore = returnId && returnId === searchDestination.current ? searchVisits.current.get(returnId) : undefined;
      searchDestination.current = next.fromSearch;
      setRoute(next);
      setSearchRecipients(undefined);
      setSearchRestore(restore);
      setSearchOpen(Boolean(restore));
      setSearchChannelId(undefined);
      setAccountPanel(undefined);
      setJoinOpen(false);
      setDeleteTarget(undefined);
      setActionError("");
      setActionNotice("");
    };
    window.addEventListener("popstate", updateLink);
    return () => window.removeEventListener("popstate", updateLink);
  }, []);

  useLayoutEffect(() => {
    // Linked history can load while the channel directory still owns the loading screen.
    if (!directoryReady || searchRestore) return;
    if (route.resumeDraft && !unavailableLink && selectedChannelId
      && draftScope(sharedLink ? "shared" : forumChannel && !threadId ? "forum" : "local", selectedChannelId, threadId) === route.resumeDraft) return;
    if (focusId) {
      const target = document.getElementById(focusId);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: route.fromActivity ? "start" : centeredAnchor ? "center" : "nearest" });
      return;
    }
    if (!threadId) return;
    if (window.matchMedia(phoneLayoutQuery).matches) backButton.current?.focus({ preventScroll: true });
    else threadHeading.current?.focus({ preventScroll: true });
  }, [directoryReady, focusId, threadId, route, selectedChannelId, sharedLink, unavailableLink, centeredAnchor, searchRestore]);

  useLayoutEffect(() => {
    const anchor = centeredAnchor || activityAnchor;
    if (!directoryReady || !anchor) return;
    const attribute = centeredAnchor ? "data-search-target" : "data-activity-target";
    const target = document.getElementById(anchor);
    target?.setAttribute(attribute, "");
    return () => target?.removeAttribute(attribute);
  }, [directoryReady, activityAnchor, centeredAnchor, route]);

  useEffect(() => {
    if (!directoryReady || !acknowledgedId || !acknowledgeTarget || activityCovered) return;
    const target = document.getElementById(acknowledgeTarget);
    if (!target) return;
    const id = acknowledgedId;
    const controller = new AbortController();
    let visible = false;
    let requested = false;
    function acknowledge() {
      if (requested || !visible || document.visibilityState !== "visible" || !document.hasFocus() || document.querySelector("dialog:modal")) return;
      requested = true;
      void acknowledgeActivity(id, controller.signal).then(() => {
        if (!controller.signal.aborted) refreshActivity();
      }).catch((error: unknown) => {
        if (controller.signal.aborted) return;
        requested = false;
        if (error instanceof ApiError && error.status === 401) onSignOut();
      });
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting && entry.intersectionRect.height > 0;
      acknowledge();
    });
    observer.observe(target);
    document.addEventListener("visibilitychange", acknowledge);
    document.addEventListener("close", acknowledge, true);
    window.addEventListener("focus", acknowledge);
    window.addEventListener("online", acknowledge);
    return () => {
      // Let the acknowledgement finish after the viewer returns to Activity.
      if (!requested) controller.abort();
      observer.disconnect();
      document.removeEventListener("visibilitychange", acknowledge);
      document.removeEventListener("close", acknowledge, true);
      window.removeEventListener("focus", acknowledge);
      window.removeEventListener("online", acknowledge);
    };
  }, [directoryReady, acknowledgedId, acknowledgeTarget, acknowledgeActivity, activityCovered, mentionEditVersion, route, refreshActivity, onSignOut]);

  useEffect(() => {
    const deletion = focusAfterDelete.current;
    if (!deletion || deleteTarget) return;
    if (deletion.route !== route || status === "unavailable") {
      focusAfterDelete.current = undefined;
      return;
    }
    const { messageId, threadId: parentId, channelId } = deletion.target;
    const findMessage = (id: string) => messages?.find((message) => message.id === id)
      ?? (retainedThread?.root.id === id ? retainedThread.root : retainedThread?.page.messages.find((message) => message.id === id));
    const remaining = findMessage(messageId);
    if (!messages || (remaining && !remaining.deleted)) return;
    focusAfterDelete.current = undefined;

    if (unavailableLink) {
      const parent = parentId && findMessage(parentId);
      const next = parent ? { kind: "threads" as const, id: parent.id }
        : { kind: "channels" as const, id: channelId };
      window.history.replaceState(null, "", chatPath(next));
      setRoute({ link: next, knownChannelId: channelId });
      if (parent) return;
    }

    requestAnimationFrame(() => {
      const placeholder = remaining && document.getElementById(messageAnchor("channel", remaining.id));
      (threadHeading.current ?? placeholder ?? conversationHeading.current)?.focus({ preventScroll: true });
    });
  }, [deleteTarget, messages, retainedThread, route, status, unavailableLink]);

  useLayoutEffect(() => {
    if (!mobileList || !directoryReady) return;
    const scroll = mobileListScroll.current;
    if (!scroll) return;
    scroll.scrollTop = mobileListPositions.current[mobileList];
    const id = mobileListReturn.current[mobileList];
    const bounds = scroll.getBoundingClientRect();
    const trigger = id && [...scroll.querySelectorAll<HTMLButtonElement>("[data-conversation-id]")]
      .find((entry) => {
        if (entry.dataset.conversationId !== id) return false;
        const row = entry.getBoundingClientRect();
        return row.height > 0 && row.bottom > bounds.top && row.top < bounds.bottom;
      });
    (trigger || mobileListHeading.current)?.focus({ preventScroll: true });
    delete mobileListReturn.current[mobileList];
  }, [mobileList, directoryReady]);

  useLayoutEffect(() => {
    const id = returnThreadFocus.current;
    if (!id || openThreadId || !messages) return;
    returnThreadFocus.current = undefined;
    (document.getElementById(`thread-trigger-${id}`) ?? conversationHeading.current)?.focus({ preventScroll: true });
  }, [messages, openThreadId]);

  useEffect(() => {
    const phoneLayout = window.matchMedia(phoneLayoutQuery);
    const onChange = () => setPhoneLayout(phoneLayout.matches);
    phoneLayout.addEventListener("change", onChange);
    onChange();
    return () => phoneLayout.removeEventListener("change", onChange);
  }, []);

  useLayoutEffect(() => {
    mobileBack.current = openThreadId && !fromSearch && !route.fromActivity && !route.fromSaved ? closeThread : backFromDetail;
  });

  useLayoutEffect(() => {
    if (!workspaceName) return;
    // Let the iOS workspace shell place its own rail alongside the channel list.
    const root = document.documentElement;
    root.dataset.eldstadWorkspaceSurface = workspaceSurface;
    root.dataset.eldstadWorkspaceName = workspaceName;
    function onEdgeBack() {
      if (document.querySelector("dialog[open]") || window.getSelection()?.isCollapsed === false) return;
      swipeBack();
    }
    if (workspaceSurface === "detail") window.addEventListener("eldstad:edge-back", onEdgeBack);
    return () => {
      delete root.dataset.eldstadWorkspaceSurface;
      delete root.dataset.eldstadWorkspaceName;
      window.removeEventListener("eldstad:edge-back", onEdgeBack);
    };
  }, [workspaceName, workspaceSurface, swipeBack]);

  function openLink(next: ChatLink | null, channelId?: string,
    { fromActivity, fromSaved, resumeDraft, fromSearch, agentContext, fromConversation }:
    Pick<ChatRoute, "fromActivity" | "fromSaved" | "resumeDraft" | "fromSearch" | "agentContext" | "fromConversation"> = {}) {
    const path = chatPath(next);
    const samePath = window.location.pathname + window.location.search === path;
    if (samePath && !resumeDraft && !fromSearch && !agentContext) return;
    const preserveVisit = samePath && !fromSearch && !agentContext;
    const fromMobileList = preserveVisit ? route.fromMobileList
      : next && next.kind !== "activity" && next.kind !== "dms" ? mobileList : undefined;
    if (mobileList && mobileListScroll.current) mobileListPositions.current[mobileList] = mobileListScroll.current.scrollTop;
    if (!preserveVisit) {
      const state: ChatHistoryState = {
        eldstadFromSearch: fromSearch, eldstadFromActivity: fromActivity ? true : undefined,
        eldstadFromSaved: fromSaved ? true : undefined, eldstadAgentContext: agentContext,
        eldstadFromMobileList: fromMobileList, eldstadFromConversation: fromConversation ? true : undefined,
      };
      window.history.pushState(state, "", path);
    }
    searchDestination.current = preserveVisit ? route.fromSearch : fromSearch;
    setRoute({ link: next, knownChannelId: channelId, fromActivity: preserveVisit ? route.fromActivity : fromActivity,
      fromSaved: preserveVisit ? route.fromSaved : fromSaved,
      resumeDraft, fromSearch: searchDestination.current, agentContext, fromMobileList,
      fromConversation: preserveVisit ? route.fromConversation : fromConversation });
    setSearchOpen(false);
    setSearchRestore(undefined);
    setAccountPanel(undefined);
    setDeleteTarget(undefined);
    setActionError("");
    setActionNotice("");
  }

  function recordSearchVisit(restore: SearchView) {
    const visit = crypto.randomUUID();
    searchVisits.current.set(visit, restore);
    const state = window.history.state as ChatHistoryState | null;
    window.history.replaceState({ ...state, eldstadSearchReturn: visit }, "");
    return visit;
  }

  function resumeDraft({ key }: SearchDraft, { restore, fromConversation }: { restore?: SearchView; fromConversation?: boolean } = {}) {
    const target = draftDestinations.get(key);
    if (!target) return;
    const { kind, channelId, threadId } = target;
    const next = kind === "shared" ? { kind: "shared" as const, id: channelId, threadId }
      : threadId ? { kind: "threads" as const, id: threadId } : { kind: "channels" as const, id: channelId };
    focusConversation.current = undefined;
    setPersonalPrompt(undefined);
    if (kind === "forum") setForumComposerChannel(channelId);
    openLink(next, kind === "shared" ? undefined : channelId, {
      resumeDraft: key, fromSearch: phoneLayout && restore ? recordSearchVisit(restore) : undefined,
      fromConversation: phoneLayout && fromConversation,
    });
    if (kind === "local" && directMessages.find(({ id }) => id === channelId)?.direct?.sidebarClosed) reopenDirectMessage(channelId);
  }

  function selectChannel(channelId: string) {
    if (mobileList) {
      mobileListReturn.current[mobileList] = channelId;
      focusConversation.current = { kind: "channels", id: channelId };
    }
    openLink({ kind: "channels", id: channelId });
  }

  function selectActivity() {
    openLink({ kind: "activity" });
  }

  function selectMobileTab(tab: MobileTab) {
    if (tab === "home") openLink(null);
    else if (tab === "activity") selectActivity();
    else openLink({ kind: "dms" });
  }

  function openActivityItem(destination: ActivityDestination, key: string, scrollTop: number) {
    window.history.replaceState({ ...window.history.state, eldstadActivityReturn: { key, scrollTop } }, "");
    openLink(destination, "channelId" in destination ? destination.channelId : undefined, { fromActivity: true });
  }

  function selectSaved() {
    openLink({ kind: "saved" });
  }

  function openSavedMessage({ messageId, channelId }: SavedMessage) {
    openLink({ kind: "messages", id: messageId }, channelId, { fromSaved: true });
  }

  function backToPreviousPage() {
    window.history.back();
  }

  function backFromDetail() {
    if (fromSearch || route.fromActivity || route.fromSaved || route.fromMobileList) backToPreviousPage();
    else selectMobileTab(direct || directMessages.some(({ id }) => id === selectedLocalId) ? "dms" : "home");
  }

  function selectPersonalAgent(runId?: string) {
    setAgentSetupOrigin(undefined);
    openLink({ kind: "personal-agent", runId });
  }

  function clearAgentContext() {
    const state: ChatHistoryState = { ...window.history.state };
    delete state.eldstadAgentContext;
    window.history.replaceState(state, "");
    setRoute((current) => ({ ...current, agentContext: undefined }));
  }

  function personalAgentOriginLink(origin: PersonalAgentOrigin) {
    const { kind, channelId, threadId, messageId } = origin;
    const destination: ChatLink = kind === "shared"
      ? { kind: "shared", id: channelId, threadId: messageId === threadId ? undefined : threadId, messageId }
      : messageId ? { kind: "messages", id: messageId }
        : threadId ? { kind: "threads", id: threadId } : { kind: "channels", id: channelId };
    const room = kind === "shared" ? sharedDirectory?.channels.find(({ id }) => id === channelId)
      : [...(directory?.channels ?? []), ...archivedChannels, ...directMessages].find(({ id }) => id === channelId);
    const label = room ? `${"direct" in room && room.direct ? "" : "#"}${room.name}` : origin.label ?? "conversation";
    return { href: chatPath(destination), label, open: () => openLink(destination, channelId) };
  }

  async function saveAgentThreadDraft(draft: PersonalAgentWritingDraft) {
    if (!draft.thread) throw new ApiError(409, "This draft no longer has a reply destination.");
    const { channelId, threadId } = draft.thread;
    const scope = draftScope("local", channelId, threadId);
    const localDraft = getDraft(scope);
    if (localDraft.attempt || localDraft.sending || localDraft.attachments.length || localDraft.references?.length
      || (localDraft.text.trim() && localDraft.text !== draft.text)) {
      throw new ApiError(409, "You already have a draft in this thread. Open the thread to finish it first.");
    }
    const result = await personalAgent.saveWritingThreadDraft(draft.id, draft.revision);
    acceptAgentThreadDraft(result.draft);
    openLink({ kind: "threads", id: result.thread.threadId }, result.thread.channelId, { resumeDraft: result.draft.scope });
  }

  function resumeAgentSetup() {
    if (!agentSetupOrigin || window.location.pathname !== "/personal-agent") return;
    setAgentSetupOrigin(undefined);
    setPersonalPrompt(agentSetupOrigin);
    personalAgentOriginLink(agentSetupOrigin).open();
  }

  function closeThread() {
    if (phoneLayout && (fromSearch || route.fromActivity || route.fromSaved || route.fromMobileList || route.fromConversation)) {
      if (route.fromConversation && openThreadId) returnThreadFocus.current = openThreadId;
      backToPreviousPage();
      return;
    }
    if (sharedLink && status !== "unavailable") openLink({ kind: "shared", id: sharedLink.id });
    else if (selectedLocalId && status !== "unavailable") selectChannel(selectedLocalId);
    else openLink(null);
    if (openThreadId) requestAnimationFrame(() => {
      (document.getElementById(`thread-trigger-${openThreadId}`) ?? conversationHeading.current)?.focus({ preventScroll: true });
    });
  }

  function openSettings(entry: SettingsEntry, opener: HTMLElement | null) {
    settingsOpener.current = opener;
    setAccountPanel(entry);
  }

  function openMemberProfile(person: ChatAuthor, opener: HTMLElement) {
    setProfileTarget({ person, opener, visit: route });
  }

  function renderMemberDialogs() {
    if (activeReport) return <ModerationReportDialog target={activeReport.target} opener={activeReport.opener}
      onClose={() => setReportTarget(undefined)} onSessionExpired={onSignOut} />;
    if (!activeProfile) return null;
    const { person, opener } = activeProfile;
    const localMember = !person.guest && !person.workspaceName && (!person.kind || person.kind === "person");
    const ownProfile = localMember && person.id === user.id;
    function leaveProfile() {
      setProfileTarget(undefined);
      setDetailsRoute(undefined);
      setReactionTarget(undefined);
    }
    return <MemberProfileCard key={person.id} person={person} opener={opener} allowDetails={localMember} onSessionExpired={onSignOut}
      onClose={() => setProfileTarget(undefined)} onEdit={ownProfile ? () => {
        leaveProfile();
        openSettings({ section: "profile" }, activeReactionTarget?.opener ?? opener);
      } : undefined} onReport={!demo && localMember && !ownProfile ? () => {
        setProfileTarget(undefined);
        setReportTarget({ target: { kind: "profile", memberId: person.id }, opener, visit: route });
      } : undefined} onMessage={localMember && !ownProfile && !communityMember ? async (signal) => {
        const { channel } = await api.openDirectMessage(person.id, signal);
        if (signal.aborted) return;
        leaveProfile();
        focusConversation.current = { kind: "channels", id: channel.id };
        openLink({ kind: "channels", id: channel.id });
        if (directMessages.find((entry) => entry.id === channel.id)?.direct?.sidebarClosed) reopenDirectMessage(channel.id);
      } : undefined} onOpenOwner={person.owner && !person.workspaceName ? (owner) => openMemberProfile(owner, opener) : undefined} />;
  }

  function closeAccountPanel() {
    const opener = settingsOpener.current;
    setAccountPanel(undefined);
    setSecurityError(undefined);
    setSsoResult(undefined);
    requestAnimationFrame(() => {
      const fallback = personalAgentLink ? agentHeading.current : accountButton.current;
      (opener?.isConnected ? opener : fallback)?.focus({ preventScroll: true });
    });
  }

  async function signOut() {
    if (signOutRequest.current) return;
    signOutRequest.current = true;
    setSigningOut(true);
    setSignOutError("");
    try {
      await clearMentionPushOnSignOut(user.id);
      await api.signOut();
      onSignOut();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onSignOut();
      else setSignOutError(messageForError(error, "Could not sign out. Try again."));
    } finally {
      signOutRequest.current = false;
      setSigningOut(false);
    }
  }

  async function closeDirectMessage(id: string) {
    if (closingDirect) return;
    const path = window.location.pathname + window.location.search;
    setClosingDirect(id);
    setSidebarError("");
    try {
      await api.setDirectMessageSidebarClosed(id, true);
      if (selectedLocalId === id && window.location.pathname + window.location.search === path) openLink(null);
      refreshDirectory();
      requestAnimationFrame(() => directMessageButton.current?.focus({ preventScroll: true }));
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onSignOut();
      else setSidebarError(messageForError(error, "Could not close this direct message."));
    } finally {
      setClosingDirect(undefined);
    }
  }

  function reopenDirectMessage(id: string) {
    void api.setDirectMessageSidebarClosed(id, false).then(refreshDirectory).catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 401) onSignOut();
      else setSidebarError(messageForError(error, "Could not put this direct message back in the sidebar."));
    });
  }

  async function send(scope: string, parent: string | null) {
    if (!selectedChannelId || (parent === null && !canPost)) return;
    const draft = getDraft(scope);
    if (!canSendDraft(draft, Boolean(selectedLocalId && !local.snapshot?.channel.sharedWith)) || outgoing.current.has(scope)) return;
    const newForumPost = forumChannel && parent === null;
    const title = newForumPost ? draft.title?.trim() : undefined;
    if (newForumPost && !title) return;
    const tagIds = newForumPost ? draft.tagIds?.filter((id) => !forumTags.tags || forumTags.tags.some((tag) => tag.id === id)) : undefined;
    const body = draft.text.trim();
    const leadingSpace = draft.text.length - draft.text.trimStart().length;
    const references = selectedLocalId ? draft.references?.map((reference) => ({
      ...reference, start: reference.start - leadingSpace, end: reference.end - leadingSpace,
    })) : undefined;
    const attempt: SendMessageInput = draft.attempt ?? {
      idempotencyKey: crypto.randomUUID(),
      body,
      threadId: parent,
      ...(title && { title }),
      ...(tagIds?.length && { tagIds }),
      ...(draft.attachments.length && { attachmentIds: draft.attachments.map(({ id }) => id) }),
      ...(references?.length && { references }),
    };
    // Keep uploads, federation and sends that open another view on their existing confirmation path.
    const page = parent ? local.snapshot?.thread?.page : local.snapshot?.page;
    if (page && page.after === undefined && !sharedLink && !localChannel?.sharedWith && !newForumPost && !draft.attempt && !attempt.attachmentIds
      && (parent || !references?.some(({ kind }) => kind === "agent"))) {
      outbox.start(selectedChannelId, attempt);
      clearDraft(scope);
      return;
    }
    outgoing.current.add(scope);
    updateDraft(scope, (previous) => ({ ...previous, attempt, sending: true, error: undefined,
      ...(newForumPost && !draft.attempt && { tagIds: attempt.tagIds }),
    }));
    const originalLocation = window.location.pathname + window.location.search;
    try {
      if (sharedLink) await api.sendSharedMessage(selectedChannelId, attempt);
      else {
        const { message } = await api.send(selectedChannelId, attempt);
        if (newForumPost) setForumComposerChannel((current) => current === selectedChannelId ? undefined : current);
        if (!parent && (newForumPost || message.references?.some(({ kind }) => kind === "agent"))
          && window.location.pathname + window.location.search === originalLocation
          && !document.querySelector("dialog[open]")) {
          openLink({ kind: "threads", id: message.id }, selectedChannelId, { fromConversation: phoneLayout });
        }
      }
      clearDraft(scope);
      refresh();
      if (!sharedLink) refreshActivity();
      if (direct) refreshDirectory();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onSignOut();
        return;
      }
      if (error instanceof ApiError && ([403, 404].includes(error.status) || (forumChannel && error.status === 409))) refresh();
      const unconfirmed = !(error instanceof ApiError) || error.status >= 500 || error.status === 408 || error.status === 429;
      const attachmentsNeedReplacing = error instanceof ApiError && error.status === 404
        && Boolean(draft.attempt?.attachmentIds?.length) && !draft.attachments.length;
      updateDraft(scope, (previous) => ({
        ...previous,
        attempt: unconfirmed ? attempt : undefined,
        sending: false,
        error: unconfirmed ? "Could not confirm delivery. Retry to send safely."
          : attachmentsNeedReplacing ? "Could not send these attachments. Add the files again to retry." : error.message,
      }));
    } finally {
      outgoing.current.delete(scope);
    }
  }

  function markRead(scope: string, parent: string | null, through: number, automatic?: boolean) {
    if (!selectedLocalId) return;
    void runChatAction("read:" + scope, async () => {
      await api.markRead(selectedLocalId, { threadId: parent, through });
      const live = local.hasLiveDeltas();
      if (!live) local.refresh();
      // The open room row follows its live read position. DMs also count unread replies outside the loaded timeline.
      if (automatic && (!live || direct)) refreshDirectory();
    }, {
      error: "Could not mark as read. Try again.", activity: !automatic, quiet: automatic, refreshChannel: false,
    });
  }

  async function runChatAction(key: string, action: () => Promise<unknown>,
    options: { error: string; notice?: string; activity?: boolean; quiet?: boolean; refreshChannel?: boolean }) {
    if (actionRequests.current.has(key)) return;
    actionRequests.current.add(key);
    setActionsInFlight((previous) => [...previous, key]);
    if (!options.quiet) {
      setActionError("");
      setActionNotice("");
    }
    try {
      await action();
      if (options.refreshChannel !== false) refresh();
      if (options.activity) {
        refreshActivity();
        refreshDirectory();
      }
      if (options.notice) setActionNotice(options.notice);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onSignOut();
      else {
        if (error instanceof ApiError && [403, 404].includes(error.status)) {
          refresh();
          refreshActivity();
        }
        if (!options.quiet) setActionError(messageForError(error, options.error));
      }
    } finally {
      actionRequests.current.delete(key);
      setActionsInFlight((previous) => previous.filter((entry) => entry !== key));
    }
  }

  function setMessageSaved(channelId: string, messageId: string, saved: boolean) {
    return runChatAction("save:" + messageId, async () => {
      await api.setMessageSaved(channelId, messageId, saved);
      await refreshSaved();
    }, {
      error: saved ? "Could not save this message. Try again." : "Could not remove this message from Saved. Try again.",
      notice: saved ? "Message saved." : "Message removed from Saved.",
      refreshChannel: false,
    });
  }

  function renderListBack() {
    const list = route.fromMobileList ?? (direct || directMessages.some(({ id }) => id === selectedLocalId) ? "dms" : "home");
    return <button className="icon-button mobile-only mobile-list-back" type="button"
      aria-label={list === "dms" ? "Back to Messages" : "Back to Home"} onClick={backFromDetail}>
      <ChatIcon name="chevronLeft" />
    </button>;
  }

  function renderSearchButton(location?: "channel" | "thread") {
    const room = location && channel && selectedLocalId === channel.id && visibleChannelIds.has(channel.id) ? channel : undefined;
    const label = room ? `Search in ${direct ? room.name : "#" + room.name}` : "Search";
    return <button type="button" className={room && location === "channel" ? "icon-button" : "icon-button mobile-only"}
      aria-label={label} title={label} aria-haspopup="dialog"
      onClick={(event) => openSearch(event.currentTarget, undefined, room?.id)}>
      <ChatIcon name="search" />
    </button>;
  }

  function renderSearchBack() {
    return <button type="button" className="text-button search-back" aria-label="Back to Search" aria-haspopup="dialog"
      ref={backButton} onClick={backToPreviousPage}>
      <ChatIcon name="chevronLeft" /> Search
    </button>;
  }

  function renderDestinationBack(showSearch = true) {
    if (fromSearch && showSearch) return renderSearchBack();
    return renderScreenBack(showSearch) ?? renderListBack();
  }

  function renderScreenBack(focusable = true) {
    if (!screenBackLabel) return null;
    return <button type="button" className="text-button mobile-only activity-back" aria-label={`Back to ${screenBackLabel}`}
      ref={focusable ? backButton : undefined} onClick={backToPreviousPage}>
      <ChatIcon name="chevronLeft" /> {screenBackLabel}
    </button>;
  }

  function renderChannelSections(unreadChannel?: boolean) {
    return <SidebarChannels directory={directory} channels={channels} sharedChannels={sharedChannels}
      canJoinShared={sharedDirectory?.canJoin} selectedLocalId={selectedLocalId} selectedSharedId={sharedLink?.id}
      unreadChannel={unreadChannel} unreadList={mobileHome ? {
        expanded: unreadExpanded, toggle: () => setUnreadExpanded(expanded => !expanded),
      } : undefined} draftConversations={draftConversations} collapsedGroups={collapsedGroups}
      activeChannel={activeChannel} joinButton={joinButton} toggleGroup={toggleGroup} selectChannel={selectChannel}
      selectSharedChannel={(id) => {
        if (mobileList) {
          mobileListReturn.current[mobileList] = id;
          focusConversation.current = { kind: "shared", id };
        }
        openLink({ kind: "shared", id });
      }} openSettings={openSettings} openJoin={() => setJoinOpen(true)} />;
  }

  function renderDirectMessages(showPreviews = false) {
    const entries = showPreviews ? [...(unlistedDirectMessages?.values() ?? []), ...directMessages] : directMessages;
    const visible = entries.filter(({ id, direct }) => !direct?.sidebarClosed && (local.status !== "unavailable" || id !== selectedLocalId));
    if (showPreviews && !visible.length) return <p className="mobile-list-empty">No direct messages yet.</p>;
    const today = new Date().toDateString();
    return visible.map((entry) => {
      const selected = entry.id === selectedLocalId;
      const scope = draftScope("local", entry.id);
      const hasDraft = draftConversations.has(scope);
      const draftText = showPreviews && hasDraft ? getDraft(scope).text.trim() : "";
      const latest = showPreviews ? entry.direct?.latestMessage : undefined;
      const latestDate = latest && new Date(latest.createdAt);
      const listed = !showPreviews || !unlistedDirectMessages?.has(entry.id);
      return <DismissibleDirectMessage name={entry.name} key={entry.id} pending={Boolean(closingDirect)}
        onDismiss={listed ? () => void closeDirectMessage(entry.id) : undefined}>
        <button type="button" className="channel-entry direct-message-entry" data-conversation-id={entry.id}
          aria-current={selected ? "page" : undefined} data-unread={entry.direct?.unread}
          ref={selected ? activeChannel : undefined} onClick={() => selectChannel(entry.id)}>
          {entry.direct && "participants" in entry.direct ? <GroupAvatar /> : <Avatar name={entry.name} avatarId={entry.direct?.avatarId} />}
          {showPreviews ? <span className="mobile-dm-copy">
            <span className="channel-label" title={entry.name}>{entry.name}</span>
            {(draftText || latest) && <span className="channel-label mobile-dm-preview">
              {draftText ? <><span className="mobile-draft-label">Draft</span> · {draftText}</> : latest?.body || "Attachment"}
            </span>}
          </span> : <span className="channel-label" title={entry.name}>{entry.name}</span>}
          {hasDraft && !draftText && <DraftMarker />}
          {showPreviews && <span className="mobile-dm-status">
            {latestDate && <time dateTime={latest.createdAt} title={dateTime.format(latestDate)}>
              {(latestDate.toDateString() === today ? time : date).format(latestDate)}
            </time>}
            {renderDirectUnread(entry)}
          </span>}
          {!showPreviews && renderDirectUnread(entry)}
        </button>
      </DismissibleDirectMessage>;
    });
  }

  function renderDirectUnread(entry: ChatChannel) {
    return entry.direct?.unread && <span className="unread-dot"><span className="sr-only">Unread messages</span></span>;
  }

  function renderAccountMenu(compact = false) {
    return <ActionMenu kind="account" triggerLabel={`${user.name}, Account menu`} openerRef={accountButton} trigger={<>
      <Avatar name={user.name} avatarId={user.avatarId} own />
      {!compact && <><strong title={user.name}>{user.name}</strong><ChatIcon name="chevronDown" /></>}
    </>}>{(close) => <>
      <button type="button" aria-haspopup="dialog" disabled={signingOut} onClick={() => {
        close();
        if (accountButton.current) openMemberProfile({ id: user.id, name: user.name, avatarId: user.avatarId }, accountButton.current);
      }}><ChatIcon name="people" /> View profile</button>
      <button type="button" aria-haspopup="dialog" disabled={signingOut} onClick={() => {
        close();
        openSettings({ section: "profile", showDirectory: true }, accountButton.current);
      }}><ChatIcon name="settings" /> Settings</button>
      <button type="button" aria-disabled={signingOut} onClick={() => void signOut()}>
        <ChatIcon name="signOut" /> {signingOut ? "Signing out…" : "Sign out"}
      </button>
      {signingOut && <span className="sr-only" role="status">Signing out…</span>}
      {signOutError && <p className="account-menu-error form-error" role="alert">{signOutError}</p>}
    </>}</ActionMenu>;
  }

  function renderMobileNavigation(active: MobileTab) {
    return phoneLayout && <MobileNavigation active={active} unreadDirect={unreadDirectCount} unreadActivity={unreadActivityCount}
      onSelect={selectMobileTab} onSearch={openSearch} searchButton={mobileSearchButton} />;
  }

  function rememberMobileScroll(scrollTop: number) {
    if (mobileList) mobileListPositions.current[mobileList] = scrollTop;
  }

  function renderModerationShortcut() {
    if (!canModerate) return null;
    const label = openReportCount ? `Moderation, ${openReportCount} open ${openReportCount === 1 ? "report" : "reports"}` : "Moderation";
    return <button type="button" className="channel-entry" aria-label={label} aria-haspopup="dialog" ref={moderationButton}
      onClick={(event) => openSettings({ section: "moderation" }, event.currentTarget)}>
      <span className="channel-entry-mark"><ChatIcon name="shield" /></span><span className="channel-label">Moderation</span>
      {openReportCount > 0 && <span className="activity-badge" aria-hidden="true" data-count={openReportCount} />}
    </button>;
  }

  function renderRail(unreadChannel?: boolean) {
    const workspaceName = workspace?.name ?? "Eldstad";
    const searchShortcut = /Mac/.test(navigator.userAgent) ? "⌘K" : "Ctrl K";
    return (
      <div className="rail" id="channel-list">
        <div className="rail-header">
          <WorkspaceLogo logoId={workspace?.logoId} />
          <h2 className="rail-workspace-name" title={workspaceName}>{workspaceName}</h2>
        </div>
        <button type="button" className="rail-search" aria-haspopup="dialog"
          title={`Search (${searchShortcut})`} ref={railSearch}
          aria-keyshortcuts="Meta+K Control+K" onClick={(event) => openSearch(event.currentTarget)}>
          <ChatIcon name="search" /> Search
          <kbd aria-hidden="true" className="search-shortcut">{searchShortcut}</kbd>
        </button>
        <div className="rail-scroll">
          <nav className="channel-nav" aria-label="Workspace shortcuts">
            <button type="button" className="channel-entry" aria-current={activityOpen ? "page" : undefined}
              aria-label={unreadActivityCount ? "Activity, " + activityBadgeLabel : "Activity"} ref={activityOpen ? activeChannel : undefined}
              onClick={selectActivity}>
              <span className="channel-entry-mark"><ChatIcon name="inbox" /></span><span className="channel-label">Activity</span>
              {unreadActivityCount > 0 && <span className="activity-badge" aria-hidden="true" data-count={unreadActivityCount} />}
            </button>
            <button type="button" className="channel-entry" aria-current={savedOpen ? "page" : undefined}
              ref={savedOpen ? activeChannel : undefined} onClick={selectSaved}>
              <span className="channel-entry-mark"><ChatIcon name="bookmark" /></span><span className="channel-label">Saved</span>
            </button>
            {renderModerationShortcut()}
            {!communityMode && <button type="button" className="channel-entry" aria-current={personalAgentLink ? "page" : undefined}
              ref={personalAgentLink ? activeChannel : undefined} onClick={() => selectPersonalAgent()}>
              <span className="channel-entry-mark"><ChatIcon name="sparkles" /></span>
              <span className="channel-label" title={personalAgentName}>{personalAgentName}</span>
            </button>}
          </nav>
          {renderChannelSections(unreadChannel)}
          {directory?.directMessages && <nav aria-labelledby="rail-messages-title" className="channel-nav">
            <div className="channel-nav-heading">
              <h2 id="rail-messages-title">Messages</h2>
              {!communityMember && <button type="button" className="text-button add-channel" aria-label="New direct message"
                title="New direct message" aria-haspopup="dialog" ref={directMessageButton}
                onClick={(event) => openSearch(event.currentTarget, [])}><ChatIcon name="plus" /></button>}
            </div>
            {sidebarError && <p className="form-error" role="alert">{sidebarError}</p>}
            {renderDirectMessages()}
          </nav>}
        </div>
        <div className="account">{renderAccountMenu()}</div>
      </div>
    );
  }

  function renderAccountPanel() {
    if (!accountPanel) return null;
    return <AccountSettings key={accountPanelRevision} entry={accountPanel} user={user} directory={directory} sharedChannels={sharedChannels}
      googleSignIn={googleSignIn} passkeySignIn={passkeySignIn} googleLinkError={securityError}
      demo={demo} signingOut={signingOut} companySsoResult={ssoResult} onSignInOptionsChanged={onSignInOptionsChanged}
      refreshFailed={directoryFailed} onRefresh={refreshDirectory} onSignedOut={onSignOut} onClose={closeAccountPanel}
      onProfileUpdated={(profile) => {
        profileEdits.current += 1;
        onProfileUpdated(profile);
        local.refresh();
        refreshDirectory();
      }} onWorkspaceChanged={() => {
        refreshDirectory();
        local.refresh();
        refreshActivity();
        personalAgent.refresh();
      }} onFederationChanged={() => {
        refreshDirectory();
        refreshSharedDirectory();
        local.refresh();
        shared.refresh();
      }} onOpenArchivedChannel={(id) => {
        if (link?.kind === "channels" && link.id === id) {
          setAccountPanel(undefined);
          requestAnimationFrame(() => conversationHeading.current?.focus({ preventScroll: true }));
        } else {
          focusConversation.current = { kind: "channels", id };
          selectChannel(id);
        }
      }} onChannelCreated={(created) => {
        selectChannel(created.id);
        refreshDirectory();
      }} onChannelSaved={() => {
        local.refresh();
        refreshDirectory();
      }} onChannelLifecycle={(changed, action) => {
        if (action === "deleted" && changed.id === selectedLocalId) {
          openLink(null);
          setActionNotice("Channel deleted.");
        } else if (changed.id === selectedLocalId) local.refresh();
        refreshDirectory();
        refreshActivity();
      }} onOwnershipTransferred={(previous, result, newOwner) => {
        if (previous.id === localChannel?.id) {
          setOwnershipChange({ route, previous: localChannel, channel: result, newOwnerName: newOwner.name });
          local.refresh();
        }
        refreshDirectory();
      }} />;
  }

  function renderSearch() {
    if (!searchOpen || !directory) return null;
    const channels = [...directory.channels, ...archivedChannels, ...directMessages].filter(({ id }) => local.status !== "unavailable" || id !== selectedLocalId);
    const targets: SearchDestination[] = [];
    for (const room of [...directory.channels, ...archivedChannels]) {
      if (status === "unavailable" && room.id === selectedLocalId) continue;
      const detail = room.archivedAt ? "Archived" : room.sharedWith ? "Shared with " + room.sharedWith : room.visibility === "private" ? "Private channel" : undefined;
      targets.push({ kind: "channel", id: room.id, name: room.name, detail, federated: Boolean(room.sharedWith),
        forum: room.kind === "forum", unread: !room.archivedAt && room.unread });
    }
    for (const room of sharedDirectory?.channels ?? []) {
      if (status === "unavailable" && room.id === sharedLink?.id) continue;
      targets.push({ kind: "shared", id: room.id, name: room.name, detail: room.workspaceName });
    }
    for (const room of directMessages) {
      if (!room.direct || (status === "unavailable" && room.id === selectedLocalId)) continue;
      if ("peerId" in room.direct) targets.push({
        kind: "person", id: room.direct.peerId, name: room.name, avatarId: room.direct.avatarId, conversationId: room.id, unread: room.direct.unread,
      });
      else targets.push({ kind: "group", id: room.id, name: room.name, detail: "Group DM", unread: room.direct.unread });
    }
    return <Search channels={channels} targets={targets} recentKeys={recentKeys}
      currentKey={mobileHome || directsOpen || savedOpen || personalAgentLink ? undefined : recentKey}
      initialRecipients={searchRecipients} viewer={user}
      restore={searchRestore} initialChannelId={searchChannelId}
      onOpenProfile={communityMember ? openMemberProfile : undefined}
      drafts={[...draftDestinations.values()]} onOpenDraft={(draft, restore) => resumeDraft(draft, { restore })}
      onClose={closeSearch} onSessionExpired={onSignOut}
      onOpenConversation={(kind, id, restore) => {
        focusConversation.current = { kind, id };
        if (window.location.pathname + window.location.search === chatPath({ kind, id }) && (!phoneLayout || !restore)) closeSearch();
        else openLink({ kind, id }, undefined, { fromSearch: phoneLayout && restore ? recordSearchVisit(restore) : undefined });
        if (kind === "channels" && directMessages.find((entry) => entry.id === id)?.direct?.sidebarClosed) reopenDirectMessage(id);
      }} onOpenMessage={(id, restore) => openLink({ kind: "messages", id }, undefined, { fromSearch: recordSearchVisit(restore) })} />;
  }

  function renderJoinChannel() {
    if (!joinOpen || !sharedDirectory?.canJoin) return null;
    return <JoinSharedChannel onSessionExpired={onSignOut} onClose={() => {
      setJoinOpen(false);
      requestAnimationFrame(() => joinButton.current?.focus({ preventScroll: true }));
    }} onJoined={(joined) => {
      setJoinOpen(false);
      openLink({ kind: "shared", id: joined.id });
      refreshSharedDirectory();
    }} />;
  }

  if (!directory) {
    return (
      <main className="gate">
        <div className="sign-in">
          <Brand />
          {directoryFailed ? <><p role="alert">Could not load your channels.</p><button className="secondary" onClick={refreshDirectory}>Try again</button></>
            : <p role="status">Opening your channels…</p>}
        </div>
      </main>
    );
  }

  if (mobileHome || directsOpen) {
    return <div className={mobileHome ? "workspace mobile-overview mobile-home" : "workspace mobile-overview"}>
      {!phoneLayout && <ResizableColumn pane="sidebar">{renderRail()}</ResizableColumn>}
      <main className="mobile-list" aria-labelledby="mobile-list-title">
        <header className="section-header mobile-list-header">
          {mobileHome && <WorkspaceLogo logoId={workspace?.logoId} />}
          <div className="section-title">
            <h1 id="mobile-list-title" tabIndex={-1} ref={mobileListHeading}>{mobileHome ? directory.workspace.name : "Messages"}</h1>
          </div>
          {mobileHome ? renderAccountMenu(true) : !communityMember && <button type="button" className="text-button mobile-new-message"
            aria-haspopup="dialog" ref={phoneLayout ? directMessageButton : undefined}
            onClick={(event) => openSearch(event.currentTarget, [])}><ChatIcon name="edit" /> New message</button>}
        </header>
        <div className="mobile-list-scroll" ref={mobileListScroll} onScroll={(event) => rememberMobileScroll(event.currentTarget.scrollTop)}>
          {mobileHome ? <>
            <nav className="channel-nav mobile-home-shortcuts" aria-label="Workspace shortcuts">
              {!communityMode && <button type="button" className="channel-entry" onClick={() => selectPersonalAgent()}>
                <span className="channel-entry-mark"><ChatIcon name="sparkles" /></span>
                <span className="channel-label" title={personalAgentName}>{personalAgentName}</span>
              </button>}
              <button type="button" className="channel-entry" onClick={selectSaved}>
                <span className="channel-entry-mark"><ChatIcon name="bookmark" /></span>
                <span className="channel-label">Saved</span>
              </button>
              {renderModerationShortcut()}
            </nav>
            {renderChannelSections()}
          </> : <>
            {sidebarError && <p className="form-error" role="alert">{sidebarError}</p>}
            {renderDirectMessages(true)}
          </>}
        </div>
      </main>
      {renderMobileNavigation(mobileHome ? "home" : "dms")}
      {renderJoinChannel()}
      {renderSearch()}
      {renderAccountPanel()}
      {renderMemberDialogs()}
    </div>;
  }

  if (activityOpen || savedOpen || personalAgentLink) {
    return (
      <div className={`workspace${activityOpen ? " mobile-overview" : ""}`}>
        {!phoneLayout && <ResizableColumn pane="sidebar">{renderRail()}</ResizableColumn>}
        {personalAgentLink ? <PersonalAgentPage agent={personalAgent} user={user} focusRun={personalAgentLink.runId} demo={demo}
          onOpenProviderSettings={workspace?.role === "owner" && workspace.canManageMembers && !workspace.communityMode
            ? (opener) => openSettings({ section: "ai-providers" }, opener) : undefined}
          sidebar={renderDestinationBack()} headingRef={agentHeading} search={renderSearchButton()} sidebarSwipeRef={sidebarSwipeRef}
          originLink={personalAgentOriginLink} onStarted={resumeAgentSetup} onSessionExpired={onSignOut}
          taskChannels={directory?.channels ?? []} onOpenRun={selectPersonalAgent} onSaveThreadDraft={saveAgentThreadDraft}
          agentContext={route.agentContext} onClearAgentContext={clearAgentContext} />
        : <main className="activity" aria-labelledby={savedOpen ? "saved-title" : "activity-title"} ref={sidebarSwipeRef}>
          <header className="section-header activity-header">
            {savedOpen && renderListBack()}
            <div className="section-title">
              {savedOpen ? <h1 id="saved-title" tabIndex={-1} ref={savedHeading}>Saved</h1>
                : <h1 id="activity-title" tabIndex={-1} ref={activityHeading}>Activity</h1>}
            </div>
            {savedOpen && renderSearchButton()}
          </header>
          {savedOpen ? <SavedMessages messages={savedData?.messages ?? []} status={savedFailed ? "error" : savedData ? "ready" : "loading"}
            removing={new Set(actionsInFlight.filter((id) => id.startsWith("save:")).map((id) => id.slice("save:".length)))}
            ownId={user.id} removeError={actionError} onRetry={refreshSaved} onOpen={openSavedMessage}
            onRemove={({ channelId, messageId }) => void setMessageSaved(channelId, messageId, false)} />
          : <ActivityInbox threads={activityThreads} mentions={activityMentions} handoffs={activityHandoffs}
            scheduledTasks={scheduledActivity} agentName={personalAgentName} restore={route.activityReturn}
            failed={activityFailed} onRetry={refreshActivity} ownId={user.id}
            onOpen={openActivityItem} />}
          {savedOpen && <div className="sr-only" role="status">{actionNotice}</div>}
        </main>}
        {activityOpen && renderMobileNavigation("activity")}
        {renderJoinChannel()}
        {renderSearch()}
        {renderAccountPanel()}
        {renderMemberDialogs()}
      </div>
    );
  }

  // The directory can supply the destination header while cached messages await
  // a fresh authorization and reconciliation. Never reuse a previous room's body.
  const unavailable = status === "unavailable" || resolution?.error === "unavailable";
  const offline = status === "offline" || resolution?.error === "offline";
  const destination = !channel && !offline && !unavailable && !sharedLink
    ? [...channels, ...archivedChannels, ...directMessages].find(({ id }) => id === selectedLocalId) : undefined;
  const headingRoom = channel ?? destination;
  const headingDirect = direct ?? destination?.direct;
  const headingGroup = headingDirect && "participants" in headingDirect ? headingDirect.participants : undefined;
  const directAvatarId = headingDirect && "peerId" in headingDirect ? headingDirect.avatarId : undefined;
  const headingForum = forumChannel || destination?.kind === "forum";
  const privateChannel = !headingDirect && !sharedLink && headingRoom?.visibility === "private";
  const sharedWith = local.snapshot?.channel.sharedWith ?? destination?.sharedWith;
  const sharingLabel = shared.snapshot ? `Shared from ${shared.snapshot.channel.workspaceName}`
    : sharedWith ? `Shared with ${sharedWith}` : "";
  const hasChannelDetail = !headingDirect && Boolean(headingRoom?.description || sharingLabel);
  const topicOnOwnRow = phoneLayout && !headingForum && hasChannelDetail;
  const headerClass = `section-header room-header${topicOnOwnRow ? " room-header-with-topic" : ""}`;
  const topic = topicOnOwnRow && headingRoom && <ChannelTopicText text={headingRoom.description} context={sharingLabel} className="room-header-topic" preview />;
  const roomTitle = headingRoom && <div className="section-title">
    <h1 id="channel-title" className="conversation-title" title={headingRoom.name}
      tabIndex={-1} ref={conversationHeading}>
      {headingGroup ? <GroupAvatar /> : headingDirect ? <Avatar name={headingRoom.name} avatarId={directAvatarId} />
        : sharedLink || sharedWith ? <span className="federated-mark" title="Shared channel"><ChatIcon name="link" />
          <span className="sr-only">Shared channel </span></span> : privateChannel ? <>
        <span className="private-lock" aria-hidden="true" title="Private channel" />
        <span className="sr-only">{headingForum ? "Private forum " : "Private channel "}</span>
      </> : headingForum ? <span className="federated-mark" title="Forum"><ChatIcon name="messages" />
        <span className="sr-only">Forum </span></span> : <span className="hash"># </span>}
      {headingGroup ? <span className="group-conversation-name" title={headingRoom.name}>{headingRoom.name}</span>
        : <span className="channel-title-name">{headingRoom.name}</span>}
    </h1>
    {headingGroup && channel && <GroupParticipants key={headingRoom.id} participants={headingGroup} ownId={user.id}
      onAddPeople={communityMember ? undefined : (recipients, opener) => openSearch(opener, recipients)} />}
    {hasChannelDetail && !topicOnOwnRow && <ChannelTopicText text={headingRoom.description} context={sharingLabel} preview />}
  </div>;

  if (!channel || !messages) {
    const unavailableMessage = link?.kind === "handoffs" ? "This handoff is unavailable."
      : messageLink ? "This conversation link is unavailable." : sharedLink ? "This shared channel is unavailable." : "This channel is unavailable.";
    return (
      <div className="workspace">
        {!phoneLayout && <ResizableColumn pane="sidebar">{renderRail()}</ResizableColumn>}
        <main className="channel" ref={sidebarSwipeRef}>
          <header className={headerClass}>
            {renderDestinationBack()}
            {roomTitle ?? <div className="section-title"><h1>{sharedLink ? "Shared channel" : "Channel"}</h1></div>}
            {!headingForum && renderSearchButton()}
            {topic}
          </header>
          {unavailable ? <div className="connection"><p role="alert">{unavailableMessage}</p>
            <button type="button" className="text-button" onClick={() => selectChannel(directory.defaultChannelId)}>Back to channel</button></div>
            : offline ? <div className="connection"><p role="alert">Could not load the channel.</p>
              <button type="button" className="text-button" onClick={() => {
                if (resolution?.error === "offline") retryLinkResolution();
                else refresh();
              }}>Try again</button></div>
              : <>
                <div className="conversation-timeline" aria-busy="true"><OpeningConversation key={window.location.pathname} /></div>
                {destination?.canPost && destination.kind !== "forum" && !destination.archivedAt && <PendingComposer />}
              </>}
        </main>
        {renderJoinChannel()}
        {renderSearch()}
        {renderAccountPanel()}
        {renderMemberDialogs()}
      </div>
    );
  }

  const publicOrigin = local.snapshot?.publicOrigin ?? window.location.origin;
  const sharedTimelines = sharedLink ? splitConversationMessages(messages, shared.snapshot?.pending ?? []) : undefined;
  const roots = sharedTimelines?.roots ?? local.snapshot?.page.messages ?? [];
  const pendingRoots = sharedTimelines?.pendingRoots;
  const parentMessage = sharedTimelines ? roots.find((message) => message.id === threadId) : localThread?.root ?? openingRoot;
  const threadSupportCase = parentMessage && !parentMessage.deleted ? supportCases.get(parentMessage.id) : undefined;
  const activeReplies = sharedTimelines && parentMessage ? sharedTimelines.replies.get(parentMessage.id) ?? [] : localThread?.page.messages ?? [];
  const followed = localThread?.summary.following ?? false;
  const channelReadThrough = local.snapshot?.readThrough ?? 0;
  const threadReadThrough = localThread?.summary.readThrough ?? 0;
  const threadSummary = (rootId: string) => localThread?.root.id === rootId ? localThread.summary : local.snapshot?.threads[rootId];
  const replyCount = (rootId: string) => sharedTimelines?.replies.get(rootId)?.length ?? threadSummary(rootId)?.replyCount ?? 0;
  const firstUnread = (entries: ChatMessage[], through: number) => sharedLink ? undefined
    : entries.find((message) => !message.deleted && message.author.id !== user.id && message.sequence > through);
  const unreadChannel = firstUnread(roots, channelReadThrough);
  const autoReadScope = parentMessage?.id ?? channel.id;
  const autoRead = !sharedLink && !unavailableLink && !targetPending && !targetOffline && !searchOpen
    && !accountPanel && !joinOpen && !deleteTarget && !detailsOpen && !activeReactionTarget && !activeProfile && !activeReport
    && !(explicitUnread?.visit === route && explicitUnread.scope === autoReadScope);
  const archived = Boolean(!sharedLink && local.snapshot?.channel.archivedAt);
  const canAskAgent = Boolean(!communityMode && personalAgent.data?.available && !archived);
  const pinsSupported = Boolean(selectedLocalId && !direct && !sharedWith);
  const attachmentChannelId = selectedLocalId;
  const allowAttachments = Boolean(!communityMember && attachmentChannelId && !sharedWith);
  const channelSharing = shared.snapshot ? "incoming" : sharedWith ? "outgoing" : undefined;
  const channelUrl = new URL(chatPath({ kind: sharedLink ? "shared" : "channels", id: channel.id }), publicOrigin).href;
  const conversationName = direct ? channel.name : "#" + channel.name;
  const threadBackScreen = fromSearch ? "Search" : screenBackLabel;
  const forumDraft = forumChannel ? drafts[draftScope("forum", channel.id)] : undefined;
  const canSearchForumMessages = forumChannel && channel.id === selectedLocalId && visibleChannelIds.has(channel.id);
  const forumComposerOpen = forumComposerChannel === channel.id && canPost && !archived;
  const canManageForum = Boolean(forumChannel && localChannel?.canManageForum && !archived);
  const canPinForumPost = Boolean(forumChannel && parentMessage?.title && pinsSupported && !archived);
  const canEditForumPostTitle = Boolean(forumChannel && parentMessage?.title && parentMessage.author.id === user.id && !archived);
  const canEditForumPostTags = Boolean(forumChannel && parentMessage?.title && forumTags.tags?.length && !archived
    && (canManageForum || parentMessage.author.id === user.id));
  const activeForumDialog = forumDialog?.route === route ? forumDialog : undefined;
  const offlineNotice = peerOffline ? "The other workspace is unreachable. New messages will be queued."
    : reconnectNotice === "offline" ? "Offline. Check your internet connection."
    : reconnectNotice === "reconnecting" ? "Connection lost. Reconnecting…" : undefined;

  function timelineHistory(scope: "channel" | "thread") {
    if (sharedLink) return;
    const page = scope === "channel" ? local.snapshot?.page : localThread?.page;
    if (!page) return;
    return {
      earlier: page.before !== undefined,
      newer: page.after !== undefined,
      busy: local.paging?.status === "loading",
      error: local.paging?.scope === scope && local.paging.status === "error",
      load: (direction: "before" | "after" | "latest") => local.loadPage(scope, direction),
    };
  }

  async function retrySharedDelivery(idempotencyKey: string, signal: AbortSignal) {
    if (!sharedLink) return;
    try {
      await api.retrySharedMessage(sharedLink.id, idempotencyKey, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof ApiError && error.status === 401) {
        onSignOut();
        return;
      }
      throw error;
    } finally {
      if (!signal.aborted) shared.refresh();
    }
  }

  function composer(parent: string | null, label: string, placeholder: string, describedBy: string) {
    const channelId = channel?.id;
    if (!channelId) return null;
    if (archived) return <p className="channel-posting-notice">This channel is archived.</p>;
    if (parent && parentMessage?.forumClosed) return <p className="channel-posting-notice forum-closed-notice">
      <ChatIcon name="lock" /> This post is closed to replies.
    </p>;
    const newForumPost = forumChannel && parent === null;
    const typing = selectedLocalId && !sharedWith && (!newForumPost || canPost) ? {
      channelId, threadId: parent, live: workspaceLive, ownId: user.id, canPublish: local.supportsTyping,
    } : undefined;
    if (parent === null && !canPost) return <Fragment key={`posting-notice:${channelId}`}>
      <p className="channel-posting-notice">
        Only the channel owner, workspace owners and admins can start new posts. You can still {sharedLink ? "reply in threads" : "react and reply in threads"}.
      </p>
      {typing && <div className="composer composer-with-typing"><ConversationTyping {...typing} /></div>}
    </Fragment>;
    const origin: PersonalAgentOrigin = { kind: sharedLink ? "shared" : "local", channelId, threadId: parent ?? undefined };
    const scope = draftScope(newForumPost ? "forum" : origin.kind, channelId, parent);
    const draft = drafts[scope] ?? EMPTY_DRAFT;
    const feedback = personalDraftFeedback?.scope === scope ? personalDraftFeedback : undefined;
    const privateOpen = !newForumPost && !communityMode && personalAgent.data?.available && sameAgentOrigin(personalPrompt, origin);
    const recentRun = [...(personalAgent.data?.runs ?? [])].reverse().find((run) => sameAgentOrigin(run.origin, origin));
    const preview = !newForumPost && !communityMode && recentRun && !usedAgentRuns.has(recentRun.id) ? recentRun : undefined;

    function startPrompt() {
      setPersonalDraftFeedback(undefined);
      if (personalAgent.data?.agent) setPersonalPrompt(origin);
      else {
        selectPersonalAgent();
        setAgentSetupOrigin(origin);
      }
    }

    function closePrompt() {
      setPersonalPrompt((current) => sameAgentOrigin(current, origin) ? undefined : current);
    }

    function useAsDraft(answer: string) {
      if (!preview) return;
      const current = getDraft(scope);
      if (current.sending || current.attempt) return;
      const next = current.text.trim() ? `${current.text}\n\n${answer}` : answer;
      if (next.length > personalAgentQuestionLimit) {
        setPersonalDraftFeedback({ scope, error: "This reply doesn’t fit in the draft. Copy the part you want from the private chat." });
        return;
      }
      updateDraft(scope, (previous) => ({ ...previous, text: next, error: undefined }));
      setUsedAgentRuns((previous) => new Set([...previous, preview.id]));
      setPersonalDraftFeedback({ scope, message: "Draft added. You can edit it before sending." });
    }

    return <Fragment key={scope}>
      {preview && !privateOpen && <PersonalAgentPreview run={preview} name={personalAgentName}
        allowDraft={!draft.sending && !draft.attempt} draftError={feedback?.error} onUseDraft={useAsDraft}
        onOpen={() => selectPersonalAgent(preview.id)} onDecision={personalAgent.decide} onRevise={personalAgent.revise}
        onRunChange={personalAgent.changeRun} />}
      {privateOpen ? <PersonalAgentComposer label="Private question for your agent" placeholder="Help me write a reply…"
        context={`Asking ${personalAgentName} privately in ${conversationName}`} focus onCancel={closePrompt}
        onAsk={async (question, key) => { await personalAgent.ask(question, key, origin); closePrompt(); }}
        onSessionExpired={onSignOut} />
      : <Composer label={label} describedBy={describedBy} placeholder={placeholder} draft={draft} typing={typing}
        onPostTitleChange={newForumPost ? (title) => updateDraft(scope, (previous) => ({ ...previous, title, error: undefined })) : undefined}
        postTags={newForumPost && forumTags.tags?.length ? { available: forumTags.tags,
          onChange: (tagIds) => updateDraft(scope, (previous) => ({ ...previous, tagIds, error: undefined })),
        } : undefined}
        reply={parent !== null} allowAttachments={allowAttachments} onSend={() => {
          if (feedback) setPersonalDraftFeedback(undefined);
          void send(scope, parent);
        }}
        channelId={selectedLocalId} onSessionExpired={onSignOut} draftNotice={feedback?.message} conflict={syncState(scope)?.conflict}
        onResolveDraft={(useOtherDevice) => resolveDraft(scope, useOtherDevice)}
        focusAtEnd={route.resumeDraft === scope ? route : Boolean(feedback?.message)}
        personalAgent={!newForumPost && !communityMode && personalAgent.data?.available ? { name: personalAgentName, onSelect: startPrompt } : undefined}
        onChange={(text, references) => {
          if (feedback) setPersonalDraftFeedback(undefined);
          updateDraft(scope, (previous) => ({ ...previous, text, references, error: undefined }));
        }}
        onAdd={(files) => { if (allowAttachments) addAttachments(scope, channelId, files); }}
        onRemove={(id) => removeAttachment(scope, channelId, id)}
        onRetry={(id) => { if (allowAttachments) retryAttachment(scope, channelId, id); }} />}
    </Fragment>;
  }

  function openThread(rootId: string) {
    if (!channel) return;
    if (sharedLink) openLink({ kind: "shared", id: channel.id, threadId: rootId }, undefined, { fromConversation: phoneLayout });
    else openLink({ kind: "threads", id: rootId }, channel.id, { fromConversation: phoneLayout });
  }

  function openWorkflowDialog(selection: WorkflowDialogSelection, opener: HTMLElement | null) {
    workflowOpener.current = opener;
    if (workflows.error) workflows.refresh();
    setWorkflowDialog({ visit: route, selection });
  }

  function closeWorkflowDialog() {
    setWorkflowDialog(undefined);
    requestAnimationFrame(() => {
      const opener = workflowOpener.current;
      (opener?.isConnected ? opener : channelMenuButton.current ?? conversationHeading.current)?.focus({ preventScroll: true });
    });
  }

  function reactTo(message: ChatMessage, input: SetReactionInput) {
    if (!selectedLocalId) return;
    void runChatAction("react:" + message.id, () => api.react(selectedLocalId, message.id, input),
      { error: "Could not update the reaction. Try again." });
  }

  async function saveMessageEdit(messageId: string, edit: EditMessageInput) {
    if (!selectedLocalId) throw new Error("This message cannot be edited here.");
    try {
      const { message } = await api.editMessage(selectedLocalId, messageId, edit);
      local.refresh();
      return message;
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401) onSignOut();
        else if ([403, 404, 409].includes(error.status)) local.refresh();
      }
      throw error;
    }
  }

  async function removeLinkPreview(messageId: string, editVersion: number) {
    if (!selectedLocalId) throw new Error("This link preview cannot be removed here.");
    try {
      await api.removeMessageLinkPreview(selectedLocalId, messageId, editVersion);
      local.refresh();
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401) onSignOut();
        else if ([403, 404, 409].includes(error.status)) local.refresh();
      }
      throw error;
    }
  }

  async function deleteMessage(target: DeleteTarget) {
    try {
      await api.deleteMessage(target.channelId, target.messageId);
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401) onSignOut();
        else if ([403, 404].includes(error.status)) local.refresh();
      }
      throw error;
    }
    focusAfterDelete.current = { target, route };
    setDeleteTarget((current) => current === target ? undefined : current);
    setActionNotice("Message deleted.");
    local.refresh();
    refreshActivity();
    refreshDirectory();
  }

  function askAgent(threadId: string, messageId?: string) {
    if (!channel) return;
    const origin: PersonalAgentOrigin = { kind: sharedLink ? "shared" : "local", channelId: channel.id, threadId, messageId, surface: "chat" };
    setAgentSetupOrigin(undefined);
    openLink({ kind: "personal-agent" }, undefined, { agentContext: origin });
  }

  function messageThreadDetails(message: ChatMessage) {
    const count = replyCount(message.id);
    const supportCase = !message.deleted ? supportCases.get(message.id) : undefined;
    const threadDraft = channel && draftDestinations.get(draftScope(sharedLink ? "shared" : "local", channel.id, message.id));
    const queuedReplies = sharedTimelines?.pendingReplies.get(message.id);
    const hasThread = count > 0 || Boolean(supportCase || threadDraft || (!archived && queuedReplies?.length));
    return { count, supportCase, threadDraft, queuedReplies, hasThread };
  }

  function toggleMessagePin(message: ChatMessage) {
    if (!selectedLocalId) return;
    const pinned = !message.pinnedAt;
    const label = message.title ? "post" : "message";
    void runChatAction("pin:" + message.id, () => api.setMessagePinned(selectedLocalId, message.id, pinned), {
      error: `Could not ${pinned ? "pin" : "unpin"} this ${label}. Try again.`,
      notice: `${message.title ? "Post" : "Message"} ${pinned ? "pinned" : "unpinned"}.`,
    });
  }

  function renderMessageControls(message: ChatMessage, onEdit?: () => void, inThread = false) {
    const permalink = chatPath(messageDestination(message, inThread, sharedLink?.id));
    const scopeId = message.threadId ?? channel?.id;
    const scope = "read:" + scopeId;
    const markUnread = selectedLocalId && scopeId && message.author.id !== user.id ? () => {
      if (scopeId === autoReadScope) setExplicitUnread({ visit: route, scope: scopeId });
      void runChatAction(scope, () => api.markUnread(selectedLocalId, message.id), {
        error: "Could not mark as unread. Try again.", notice: "Marked unread.", activity: true,
      });
    } : undefined;
    const canDelete = !message.deleted && !message.handoff && (canDeleteAnyPost || canChangeMessage(message, user.id));
    const onDelete = selectedLocalId && !archived && canDelete ? () => {
      const opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
      setActionNotice("");
      setDeleteTarget({ messageId: message.id, threadId: message.threadId, channelId: selectedLocalId, opener });
    } : undefined;
    const onReport = !demo && selectedLocalId && !message.deleted && message.author.id !== user.id
      && !message.author.workspaceName && (!message.author.kind || message.author.kind === "person") ? (opener: HTMLElement) => {
        setReportTarget({ target: { kind: "message", channelId: selectedLocalId, messageId: message.id }, opener, visit: route });
      } : undefined;
    const onAskAgent = canAskAgent && !message.deleted && !message.handoff ? () => askAgent(message.threadId ?? message.id, message.id) : undefined;
    const pinKey = "pin:" + message.id;
    const saved = savedMessageIds.has(message.id);
    const onTogglePin = pinsSupported && selectedLocalId && !archived && !message.deleted ? () => toggleMessagePin(message) : undefined;
    const reply = !inThread && !archived && !message.deleted && !messageThreadDetails(message).hasThread
      ? { id: `thread-trigger-${message.id}`, expanded: parentMessage?.id === message.id, onOpen: () => openThread(message.id) }
      : undefined;
    const reactionPicker = selectedLocalId && !archived && !message.deleted ? {
      reactions: message.reactions ?? [],
      disabled: actionsInFlight.includes("react:" + message.id),
      canUseCustomEmoji: !demo && !user.guest,
      onReaction: (input: SetReactionInput) => reactTo(message, input),
    } : undefined;
    return <MessageControls key={message.id} url={new URL(permalink, publicOrigin).href} unreadDisabled={actionsInFlight.includes(scope)}
      pinned={Boolean(message.pinnedAt)} pinDisabled={actionsInFlight.includes(pinKey)} onTogglePin={onTogglePin}
      saved={saved} saveDisabled={actionsInFlight.includes("save:" + message.id)}
      onToggleSave={selectedLocalId && !message.deleted ? () => void setMessageSaved(selectedLocalId, message.id, !saved) : undefined}
      onViewReactions={selectedLocalId && message.reactions?.length ? (opener) => {
        setReactionTarget({ channelId: selectedLocalId, messageId: message.id, opener, visit: route });
      } : undefined}
      onMarkUnread={markUnread} reactionPicker={reactionPicker} reply={reply} onEdit={onEdit} onDelete={onDelete}
      onReport={onReport} onAskAgent={onAskAgent} />;
  }

  function renderReactions(message: ChatMessage) {
    if (message.deleted || !message.reactions?.length) return null;
    return <ReactionList reactions={message.reactions} disabled={archived || actionsInFlight.includes("react:" + message.id)}
      loadPeople={selectedLocalId ? (signal) => loadReactionPeople(selectedLocalId, message.id, signal) : undefined}
      onReaction={(input) => reactTo(message, input)} />;
  }

  function closeForumDialog() {
    const opener = activeForumDialog?.kind === "manage-tags" ? channelMenuButton : threadMenuButton;
    setForumDialog(undefined);
    requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
  }

  function renderForumMessageSearch(close: () => void, opener: HTMLElement | null) {
    if (!canSearchForumMessages || !channel) return null;
    return <button type="button" aria-haspopup="dialog" onClick={() => {
      close();
      openSearch(opener ?? undefined, undefined, channel.id);
    }}><ChatIcon name="search" /> Search messages in this channel</button>;
  }

  const view = (
    <div className={`workspace${parentMessage ? " has-thread" : ""}`}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !openThreadId || event.defaultPrevented) return;
        if (!event.currentTarget.querySelector(":is(dialog[open], :popover-open)")) closeThread();
      }}>
      {!phoneLayout && <ResizableColumn pane="sidebar">{renderRail(Boolean(unreadChannel))}</ResizableColumn>}
      <main className="channel" ref={sidebarSwipeRef}>
        <header className={headerClass}>
          {renderDestinationBack(!parentMessage)}
          {roomTitle}
          {!forumChannel && renderSearchButton("channel")}
          {!direct && <button type="button" className="icon-button" aria-label="Channel details" title="Channel details" aria-haspopup="dialog"
            disabled={!canOpenDetails} ref={channelDetailsButton} onClick={() => setDetailsRoute(route)}><ChatIcon name="info" /></button>}
          {!direct && <div className="channel-actions">
            <ActionMenu key={channel.id} kind="channel" openerRef={channelMenuButton}>{(close) => <>
              {renderForumMessageSearch(close, channelMenuButton.current)}
              <CopyLinkAction url={channelUrl} target="channel" />
              {canManageForum && <button type="button" aria-haspopup="dialog" disabled={status !== "online"}
                onClick={() => { close(); setForumDialog({ route, kind: "manage-tags" }); }}><ChatIcon name="tag" /> Manage tags</button>}
              {workflowActions.filter(({ placement }) => placement === "menu").map((action) =>
                <button key={action.id} type="button" aria-haspopup="dialog" disabled={status !== "online"}
                  onClick={() => { close(); openWorkflowDialog({ kind: "start", workflowId: action.id }, channelMenuButton.current); }}>
                  <ChatIcon name="plus" /> {action.label}
                </button>)}
              {supportCases.size > 0 && <button type="button" aria-haspopup="dialog"
                onClick={() => { close(); openWorkflowDialog({ kind: "cases" }, channelMenuButton.current); }}>
                <ChatIcon name="inbox" /> Support cases
              </button>}
              {canOpenWorkflowBuilder && <button type="button" aria-haspopup="dialog" disabled={status !== "online"}
                onClick={() => { close(); openWorkflowDialog({ kind: "configure" }, channelMenuButton.current); }}>
                <ChatIcon name="agent" /> Workflows
              </button>}
              {(channel.canManageSettings || channel.canShare) && <button type="button" aria-haspopup="dialog" onClick={() => {
                close();
                openSettings({ section: "channels", channelView: { kind: "details", id: channel.id } }, channelMenuButton.current);
              }}><ChatIcon name="edit" /> Channel settings</button>}
            </>}</ActionMenu>
          </div>}
          {topic}
        </header>
        <ChannelActionRibbon key={`actions:${channel.id}`} actions={workflowActions.filter(({ placement }) => placement === "header")} disabled={status !== "online"}
          onSelect={(action, opener) => openWorkflowDialog({ kind: "start", workflowId: action.id }, opener)} />
        {offlineNotice && <div className="connection"><span aria-hidden="true">{offlineNotice}</span>
          <button type="button" className="text-button" onClick={refresh}>Retry</button>
          {offlineSharedThreadId && <button type="button" className="text-button" onClick={closeThread}>Back to channel</button>}
        </div>}
        {currentOwnershipChange?.channel.id === channel.id && currentOwnershipChange.newOwnerName && <div className="connection">
          <p className="channel-ownership-notice">{currentOwnershipChange.newOwnerName} now owns #{channel.name}.</p>
          <button type="button" className="text-button" aria-label="Dismiss ownership notice" onClick={() => {
            setOwnershipChange({ ...currentOwnershipChange, newOwnerName: undefined });
            channelMenuButton.current?.focus({ preventScroll: true });
          }}>Dismiss</button>
        </div>}
        {actionError && <p className="connection" role="alert">{actionError}</p>}
        {targetPending && !openingRoot && <OpeningConversation key={window.location.pathname} />}
        {targetOffline && <div className="connection"><p role="alert">Could not load the conversation link.</p>
          <button type="button" className="text-button" onClick={local.refresh}>Try again</button></div>}
        {unavailableLink && (status !== "offline" || !sharedLink) && <div className="connection"><p role="alert">{messageLink?.kind === "handoffs" ? "This handoff is unavailable." : "This conversation link is unavailable."}</p>
          <button type="button" className="text-button" onClick={closeThread}>Back to channel</button></div>}
        {forumChannel ? <ForumPosts key={channel.id} channelId={channel.id} revision={local.snapshot?.cursor}
          activePost={parentMessage?.id} archived={archived} canPost={canPost} composerOpen={forumComposerOpen} tags={forumTags.tags}
          hasDraft={Boolean(forumDraft && (forumDraft.title?.trim() || forumDraft.text.trim() || forumDraft.tagIds?.length || forumDraft.attachments.length || forumDraft.attempt))}
          unreadThrough={autoRead && !parentMessage && unreadChannel && status !== "offline" && local.snapshot?.page.after === undefined
            && !actionsInFlight.includes("read:" + channel.id)
            ? roots.at(-1)?.sequence : undefined}
          onToggleComposer={() => setForumComposerChannel(forumComposerOpen ? undefined : channel.id)} onOpen={openThread}
          onRead={(through) => markRead(channel.id, null, through, true)} onSessionExpired={onSignOut} renderReactions={renderReactions} />
        : <Timeline key={channel.id} scope="channel" {...outbox.timeline(channel.id, null, roots)}
          messages={roots} ownId={user.id} publicOrigin={publicOrigin} attachmentChannelId={attachmentChannelId} firstUnread={unreadChannel?.id}
          activeThreadId={parentMessage?.id} calendarDays={calendarDays}
          position={local.position} onPositionChange={selectedLocalId && !localTarget && local.snapshot?.page.after === undefined ? saveChannelPosition : undefined}
          onOpenProfile={openMemberProfile} onSessionExpired={onSignOut}
          autoRead={autoRead && !parentMessage && local.snapshot?.page.after === undefined} readPosition={channelReadThrough} readVisit={route} offline={status === "offline"}
          history={timelineHistory("channel")}
          emptyLabel={offlineSharedThreadId ? "Thread history will load when the other workspace reconnects."
            : shared.snapshot?.offline ? "Messages will load when the other workspace reconnects."
            : archived || !canPost ? "No posts yet."
            : <div className="channel-intro">
              <ChatIcon name={sharingLabel ? "link" : direct ? "messages" : privateChannel ? "lock" : "conversation"} />
              <strong>{direct ? "Start a conversation" : `Welcome to ${conversationName}`}</strong>
              <p>{sharingLabel || (direct ? `Send your first message to ${conversationName}.`
                : demo && channel.name === "general" ? "Say hello, then open a private window with the other demo account to reply in a thread."
                : "Start the conversation with a question or an update.")}</p>
            </div>}
          pending={pendingRoots} sharedOffline={shared.snapshot?.offline}
          onRetryDelivery={sharedLink && canPost ? retrySharedDelivery : undefined}
          markingRead={actionsInFlight.includes("read:" + channel.id)} onRead={(through, automatic) => markRead(channel.id, null, through, automatic)}
          renderControls={renderMessageControls} onSaveEdit={selectedLocalId && !archived ? saveMessageEdit : undefined}
          onRemoveLinkPreview={selectedLocalId && !archived ? removeLinkPreview : undefined} onOpenChannel={selectChannel}
          renderActions={(message) => {
            const entries = sharedTimelines?.replies.get(message.id) ?? [];
            const { count, supportCase, threadDraft, queuedReplies, hasThread } = messageThreadDetails(message);
            const reactions = renderReactions(message);
            if (!hasThread && !reactions) return null;
            const deliveryIssue = parentMessage?.id !== message.id
              && queuedReplies?.some((entry) => entry.status === "rejected" || entry.delayed || shared.snapshot?.offline);
            const summary = threadSummary(message.id);
            const unread = sharedLink ? 0 : summary?.unreadCount ?? 0;
            const { people, latest } = summary ?? threadReplyPreview(entries);
            const lastReply = latest && new Date(latest);
            const lastReplyTimestamp = lastReply && dateTime.format(lastReply);
            const lastReplyDay = lastReply ? relativeCalendarDay(lastReply.toDateString(), calendarDays) : undefined;
            const lastReplyLabel = lastReply && lastReplyDay !== undefined
              ? `${relativeDate(lastReplyDay)}, ${time.format(lastReply)}` : lastReplyTimestamp;
            return <div className="message-thread-details">
              {reactions}
              {supportCase && <SupportCaseStatus supportCase={supportCase} />}
              {hasThread && <button type="button" id={`thread-trigger-${message.id}`} className="thread-trigger"
                aria-controls={parentMessage?.id === message.id ? "thread-view" : undefined}
                aria-expanded={parentMessage?.id === message.id}
                onClick={() => threadDraft ? resumeDraft(threadDraft, { fromConversation: true }) : openThread(message.id)}>
                {people.length > 0 && <span className="thread-reply-people" aria-hidden="true">
                  {people.map((author) => <span key={JSON.stringify([author.workspaceName, author.kind, author.id])} title={author.name}>
                    <Avatar name={author.name} avatarId={author.workspaceName ? undefined : author.avatarId}
                      own={(author.owner?.id ?? author.id) === user.id && !author.workspaceName} kind={author.kind} />
                  </span>)}
                </span>}
                <span>{count ? `${count} ${count === 1 ? "reply" : "replies"}`
                  : threadDraft ? "Resume draft" : "Open thread"}</span>
                {threadDraft && count > 0 && <DraftMarker />}
                {people.length > 0 && <span className="sr-only">From {people.map(({ name }) => name).join(", ")}</span>}
                {unread > 0 && <span className="new-count">{unread} new</span>}
                {deliveryIssue && <span className="new-count thread-delivery-warning">Delivery issue</span>}
                {lastReplyLabel ? <time className="thread-reply-time" dateTime={latest} title={lastReplyTimestamp}>Last reply {lastReplyLabel}</time>
                  : <span aria-hidden="true">›</span>}
              </button>}
            </div>;
          }} />}
        {forumChannel ? (forumComposerOpen || archived || !canPost) && composer(null, "Post body", "Write your post", "channel-title")
          : offlineSharedThreadId ? composer(offlineSharedThreadId, "Reply to thread", "Reply to thread", "channel-title")
          : composer(null, groupParticipants ? "Message group" : direct ? `Message ${channel.name}` : "Message to channel",
            direct ? "Write a message" : `Message ${conversationName}`, "channel-title")}
      </main>
      {parentMessage && (
        <ResizableColumn pane="thread" fullScreen={phoneLayout}>
          <section className="thread" id="thread-view" ref={sidebarSwipeRef}>
            <header className="section-header thread-header" data-forum-post={forumChannel || undefined}>
              {phoneLayout ? <button type="button" className="icon-button mobile-only mobile-list-back"
                aria-label={`Back to ${threadBackScreen ?? (groupParticipants ? "conversation" : conversationName)}`}
                aria-haspopup={fromSearch ? "dialog" : undefined} ref={backButton}
                onClick={threadBackScreen ? backToPreviousPage : closeThread}>
                <ChatIcon name="chevronLeft" />
              </button> : fromSearch && renderSearchBack()}
              <div className="section-title">
                <h2 id="thread-title" aria-level={phoneLayout ? 1 : undefined} tabIndex={-1} ref={threadHeading}>{parentMessage.title ?? "Thread"}</h2>
                <p id="thread-location" title={conversationName}>{direct ? `With ${conversationName}` : `In ${conversationName}`}</p>
              </div>
              <div className="thread-tools">
                {!forumChannel && renderSearchButton("thread")}
                {!openingRoot && selectedLocalId && !archived && <button type="button" className="follow-thread" aria-pressed={followed}
                  aria-label={followed ? "Following" : "Follow"} title={followed ? "Unfollow thread" : "Follow thread"}
                  disabled={actionsInFlight.includes("follow:" + parentMessage.id)} onClick={() => void runChatAction("follow:" + parentMessage.id,
                    () => api.followThread(parentMessage.id, !followed), { error: "Could not update this thread. Try again.", activity: true })}>
                  <ChatIcon name="bell" /> <span>{followed ? "Following" : "Follow"}</span>
                </button>}
                {!openingRoot && (canAskAgent || canPinForumPost || canEditForumPostTitle || canEditForumPostTags || (canManageForum && parentMessage.title)
                  || (phoneLayout && canSearchForumMessages)) &&
                  <ActionMenu key={parentMessage.id} kind="thread" openerRef={threadMenuButton}>{(close) => <>
                  {phoneLayout && renderForumMessageSearch(close, threadMenuButton.current)}
                  {canAskAgent && <button type="button" onClick={() => { close(); askAgent(parentMessage.id); }}>
                    <ChatIcon name="sparkles" /> Ask Agent
                  </button>}
                  {canEditForumPostTitle && <button type="button" aria-haspopup="dialog" disabled={status !== "online"}
                    onClick={() => { close(); setForumDialog({ route, kind: "edit-title", postId: parentMessage.id }); }}>
                    <ChatIcon name="edit" /> Edit post title
                  </button>}
                  {canEditForumPostTags && <button type="button" aria-haspopup="dialog" disabled={status !== "online"}
                    onClick={() => { close(); setForumDialog({ route, kind: "edit-tags", postId: parentMessage.id }); }}>
                    <ChatIcon name="tag" /> Edit post tags
                  </button>}
                  {canPinForumPost && <button type="button"
                    disabled={status !== "online" || actionsInFlight.includes("pin:" + parentMessage.id)}
                    onClick={() => { close(); toggleMessagePin(parentMessage); }}>
                    <ChatIcon name="pin" /> {parentMessage.pinnedAt ? "Unpin post" : "Pin post"}
                  </button>}
                  {canManageForum && parentMessage.title && <button type="button"
                    disabled={status !== "online" || actionsInFlight.includes("forum-close:" + parentMessage.id)} onClick={() => {
                      close();
                      void runChatAction("forum-close:" + parentMessage.id,
                        () => api.updateForumPost(channel.id, parentMessage.id, { closed: !parentMessage.forumClosed }),
                        { error: "Could not update this post. Try again." });
                    }}><ChatIcon name={parentMessage.forumClosed ? "reply" : "lock"} /> {parentMessage.forumClosed ? "Reopen post" : "Close post"}</button>}
                </>}</ActionMenu>}
                <button type="button" className="icon-button desktop-only" aria-label="Close thread" title="Close thread" onClick={closeThread}><ChatIcon name="close" /></button>
              </div>
            </header>
            {Boolean(parentMessage.forumTags?.length || parentMessage.forumClosed || (forumChannel && parentMessage.pinnedAt)) && <div className="thread-forum-details">
              {forumChannel && parentMessage.pinnedAt && <ForumPinnedLabel />}
              {parentMessage.forumClosed && <span className="forum-closed"><ChatIcon name="lock" /> Closed</span>}
              <ForumTagLabels tags={parentMessage.forumTags} />
            </div>}
            {reconnectNotice === "connecting" && <div className="connection mobile-only thread-connecting">Connecting…</div>}
            {offlineNotice && <div className="connection mobile-only" aria-hidden="true">{offlineNotice}</div>}
            {actionError && <p className="connection mobile-only" role="alert">{actionError}</p>}
            {threadSupportCase && <SupportCaseCard key={`support-case-${parentMessage.id}`} supportCase={threadSupportCase}
              canManage={Boolean(status === "online" && (threadSupportCase.canManage ?? support.data?.canManage))}
              onTransition={(action) => support.transitionCase(parentMessage.id, action)}
              onSessionExpired={onSignOut} onReload={support.refresh} />}
            {/* Mount the final timeline with its real unread anchor once replies arrive. */}
            <Timeline key={openingRoot ? "loading-" + openingRoot.id : parentMessage.id} scope="thread"
              {...(!openingRoot && outbox.timeline(channel.id, parentMessage.id, activeReplies))}
              messages={activeReplies} ownId={user.id} publicOrigin={publicOrigin} attachmentChannelId={attachmentChannelId}
              emptyLabel={openingRoot ? <OpeningConversation /> : "No replies yet."}
              threadParent={<div inert={Boolean(openingRoot)}><Message message={parentMessage} ownId={user.id} publicOrigin={publicOrigin} attachmentChannelId={attachmentChannelId}
                anchor={messageAnchor("thread", parentMessage.id)} controls={(onEdit) => renderMessageControls(parentMessage, onEdit, true)}
                onSaveEdit={selectedLocalId && !archived ? saveMessageEdit : undefined}
                onRemoveLinkPreview={selectedLocalId && !archived ? removeLinkPreview : undefined} onOpenChannel={selectChannel}
                onOpenProfile={openMemberProfile} onSessionExpired={onSignOut}>
                {renderReactions(parentMessage)}</Message></div>}
              onOpenProfile={openMemberProfile} onSessionExpired={onSignOut}
              autoRead={autoRead && localThread?.page.after === undefined} readPosition={threadReadThrough} readVisit={route} offline={status === "offline"}
              history={timelineHistory("thread")} replyCount={replyCount(parentMessage.id)} calendarDays={calendarDays}
              pending={sharedTimelines?.pendingReplies.get(parentMessage.id)} sharedOffline={shared.snapshot?.offline}
              onRetryDelivery={sharedLink ? retrySharedDelivery : undefined}
              firstUnread={firstUnread(activeReplies, threadReadThrough)?.id} markingRead={actionsInFlight.includes("read:" + parentMessage.id)}
              renderControls={(message, onEdit) => renderMessageControls(message, onEdit, true)} renderActions={renderReactions}
              onSaveEdit={selectedLocalId && !archived ? saveMessageEdit : undefined}
              onRemoveLinkPreview={selectedLocalId && !archived ? removeLinkPreview : undefined} onOpenChannel={selectChannel}
              onRead={(through, automatic) => markRead(parentMessage.id, parentMessage.id, through, automatic)} />
            {!openingRoot && channelAgentsAvailable && selectedLocalId && !direct && <ThreadAgentRuns key={`${selectedLocalId}:${parentMessage.id}`}
              channelId={selectedLocalId} threadId={parentMessage.id}
              latestReply={localThread ? `${localThread.summary.replyCount}:${localThread.summary.latest ?? ""}` : parentMessage.id}
              onSessionExpired={onSignOut} />}
            {openingRoot ? <PendingComposer /> : composer(parentMessage.id, "Reply to thread", "Reply to thread", "thread-location")}
          </section>
        </ResizableColumn>
      )}
      {renderJoinChannel()}
      {renderSearch()}
      {renderAccountPanel()}
      {activeForumDialog?.kind === "manage-tags" && canManageForum && <ManageForumTags key={channel.id} channelId={channel.id}
        channelName={channel.name} tags={forumTags.tags} failed={forumTags.failed} onReload={forumTags.refresh}
        onClose={closeForumDialog} onSessionExpired={onSignOut} />}
      {activeForumDialog?.kind === "edit-tags" && canEditForumPostTags && parentMessage?.id === activeForumDialog.postId &&
        <EditForumPostTags key={parentMessage.id} channelName={channel.name} postTags={parentMessage.forumTags} tags={forumTags.tags ?? []}
          onClose={closeForumDialog} onSessionExpired={onSignOut} onSave={async (tagIds, signal) => {
            await api.updateForumPost(channel.id, parentMessage.id, { tagIds }, signal);
            if (!signal.aborted) refresh();
          }} />}
      {activeForumDialog?.kind === "edit-title" && canEditForumPostTitle && parentMessage?.id === activeForumDialog.postId && parentMessage.title &&
        <EditForumPostTitle key={parentMessage.id} channelName={channel.name} currentTitle={parentMessage.title}
          onClose={closeForumDialog} onSessionExpired={onSignOut} onSave={async (title, expectedTitle, signal) => {
            try {
              await api.updateForumPost(channel.id, parentMessage.id, { title, expectedTitle }, signal);
              if (!signal.aborted) refresh();
            } catch (error) {
              if (!signal.aborted && error instanceof ApiError && error.status === 409) refresh();
              throw error;
            }
          }} />}
      {workflowDialogKind === "configure" && (workflows.data?.canManage
        ? <ChannelWorkflowManager key={channel.id} snapshot={workflows.data} channelName={channel.name} onSave={workflows.saveWorkflow}
          onSessionExpired={onSignOut} onClose={closeWorkflowDialog} onOpenAgents={() => {
            setWorkflowDialog(undefined);
            openSettings({ section: "built-in-agent" }, workflowOpener.current);
          }} />
        : <ChannelWorkflowDialog title="Workflows" channelName={channel.name} onClose={closeWorkflowDialog}>
          {workflows.error ? <><p className="form-error" role="alert">{workflows.error}</p>
            <button type="button" className="secondary" onClick={workflows.refresh}>Try again</button></>
            : workflows.data ? <p>Workflow settings are unavailable in this channel.</p>
              : <p role="status">Loading workflows…</p>}
        </ChannelWorkflowDialog>)}
      {workflowDialogKind === "start" && (activeWorkflowAction
        ? <StartChannelWorkflowDialog key={activeWorkflowAction.id} channelName={channel.name} workflow={activeWorkflowAction}
          onClose={closeWorkflowDialog} onSessionExpired={onSignOut} onStart={async (input) => {
            const run = await workflows.startWorkflow(activeWorkflowAction.id, input);
            if (currentWorkflowVisit.current === route) {
              setWorkflowDialog(undefined);
              openThread(run.threadId);
            }
          }} />
        : <ChannelWorkflowDialog title="Workflow" channelName={channel.name} onClose={closeWorkflowDialog}>
          <p>This workflow is unavailable.</p>
        </ChannelWorkflowDialog>)}
      {workflowDialogKind === "cases" && <SupportCasesDialog channelName={channel.name} cases={support.data?.cases ?? []}
        onClose={closeWorkflowDialog} onOpenThread={(rootId) => { setWorkflowDialog(undefined); openThread(rootId); }} />}
      {detailsOpen && !direct && <ChannelDetails channel={channel} workspace={directory.workspace.name} sharing={channelSharing}
        url={channelUrl} onOpenProfile={openMemberProfile} onSessionExpired={onSignOut}
        pinsCursor={pinsSupported ? local.snapshot?.cursor : undefined} onOpenPin={(id) => {
          setDetailsRoute(undefined);
          const destination = { kind: "messages" as const, id };
          if (window.location.pathname + window.location.search === chatPath(destination)) setRoute({ ...route });
          else openLink(destination, selectedLocalId);
        }} onClose={() => {
          setDetailsRoute(undefined);
          requestAnimationFrame(() => channelDetailsButton.current?.focus({ preventScroll: true }));
        }} />}
      {activeReactionTarget && <MessageReactionsDialog opener={activeReactionTarget.opener} loadPeople={loadSelectedReactionPeople}
        onClose={() => setReactionTarget(undefined)} onOpenProfile={openMemberProfile} />}
      {renderMemberDialogs()}
      {deleteTarget && <DeleteMessageDialog
        hasReplies={replyCount(deleteTarget.messageId) > 0} onConfirm={() => deleteMessage(deleteTarget)}
        onCancel={() => {
          const { opener } = deleteTarget;
          setDeleteTarget(undefined);
          requestAnimationFrame(() => {
            (opener?.isConnected ? opener : threadHeading.current ?? conversationHeading.current)?.focus({ preventScroll: true });
          });
        }} />}
      <div className="sr-only" role="status">{offlineNotice}</div>
      <div className="sr-only" role="status">{actionNotice}</div>
    </div>
  );
  return <MessagePreviewCacheContext value={sharedLink ? undefined : cache}>{view}</MessagePreviewCacheContext>;
}
