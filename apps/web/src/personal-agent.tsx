import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, MouseEvent, ReactNode, RefObject } from "react";
import { personalAgentQuestionLimit } from "@eldstad/protocol";
import type { ChatUser, PersonalAgentOrigin, PersonalAgentRun, PersonalAgentTask, PersonalAgentWritingDraft } from "@eldstad/protocol";
import { ActionMenu } from "./action-menu";
import { AgentRunControl, type AgentRunAction } from "./agent-run-controls";
import { ReviewAgentAction } from "./agent-tool-approval";
import { ApiError, messageForError } from "./api";
import { Avatar } from "./avatar";
import { ChatIcon } from "./chat-icons";
import { MessageText } from "./message-text";
import { PersonalAgentConnectors } from "./personal-agent-connectors";
import { defaultPersonalAgentName, sameAgentOrigin } from "./personal-agent-data";
import type { usePersonalAgent } from "./personal-agent-data";
import { proposePersonalAgentTask } from "./personal-agent-task-draft";
import type { PersonalAgentTaskChannel } from "./personal-agent-task-draft";
import { defaultTaskTimeZone, PersonalAgentTasks } from "./personal-agent-tasks";
import type { TaskPaneEntry } from "./personal-agent-tasks";
import { PersonalAgentWritingDraftEditor } from "./personal-agent-writing-draft";
import { ReferenceTextarea } from "./reference-textarea";
import { SafeLink } from "./safe-link";
import { useTimeFormatters } from "./time-format";
import "./personal-agent.css";

const dateFormat = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });
const noRuns: PersonalAgentRun[] = [];

type AgentData = ReturnType<typeof usePersonalAgent>;
type RunActions = { onDecision: AgentData["decide"]; onRevise: AgentData["revise"]; onRunChange: AgentData["changeRun"] };
type AgentOriginLink = { href: string; label: string; open: () => void };

function runStatus(run: PersonalAgentRun) {
  if (run.status === "queued") return "Queued";
  if (run.status === "running") return run.scheduled ? "Running the workflow…" : "Working on your question…";
  if (run.status === "waiting_approval") return "Awaiting approval";
  if (run.status === "cancelled") return run.error || "Stopped";
  return run.error || (run.scheduled ? "Your agent couldn’t complete this task." : "Your agent couldn’t answer this question.");
}

function AgentAvatar() {
  return <span className="avatar personal-agent-avatar" aria-hidden="true"><ChatIcon name="sparkles" /></span>;
}

function PersonalAgentReply({ run, onDecision, onRevise, onRunChange }: { run: PersonalAgentRun } & RunActions) {
  const changing = useRef(false);
  const [pending, setPending] = useState<"approval" | AgentRunAction>();
  const [error, setError] = useState("");

  async function change(action: NonNullable<typeof pending>, send: () => Promise<unknown>) {
    if (changing.current) throw new Error("Another change is in progress.");
    changing.current = true;
    setPending(action);
    setError("");
    try {
      await send();
    } finally {
      changing.current = false;
      setPending(undefined);
    }
  }

  function update(action: AgentRunAction) {
    void change(action, () => onRunChange(run.id, action)).catch((cause: unknown) => {
      if (cause instanceof Error && (cause.name === "AbortError" || cause instanceof ApiError && cause.status === 401)) return;
      setError(messageForError(cause, action === "retry" ? "Could not retry this run." : "Could not stop this run."));
    });
  }

  return run.status === "succeeded" && run.answer ? <>
    <MessageText body={run.answer} markdown />
    {Boolean(run.sources?.length) && <ul className="personal-agent-sources" aria-label="Sources">
      {run.sources?.map(({ href, label }) => <li key={href}><SafeLink href={href} text={label} /></li>)}
    </ul>}
  </> : <>
    <p className="personal-agent-status" data-status={run.status} role="status">{runStatus(run)}</p>
    <div className="personal-agent-buttons personal-agent-run-actions">
      {run.status === "waiting_approval" && run.approval &&
        <ReviewAgentAction key={run.approval.id} approval={run.approval} disabled={pending !== undefined}
          onDecision={(approvalId, decision, edits) => change("approval", () => onDecision(run.id, approvalId, decision, edits))}
          onRevise={(approvalId, instructions, edits, signal) => onRevise(run.id, approvalId, instructions, edits, signal)} />}
      {!run.scheduled && <AgentRunControl status={run.status} canRetry={run.retryable} disabled={pending === "approval"}
        pending={pending === "cancel" || pending === "retry"} onAction={update} />}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
  </>;
}

export function PersonalAgentComposer({ label, placeholder, context, attachment, requestScope, onAsk, onSchedule,
  onCancel, onSessionExpired, focus = false }: {
  label: string;
  placeholder: string;
  context?: string;
  attachment?: AgentOriginLink & { remove: () => void };
  requestScope?: string;
  onAsk: (question: string, idempotencyKey: string) => Promise<unknown>;
  onSchedule?: (question: string) => boolean;
  onCancel?: () => void;
  onSessionExpired: () => void;
  focus?: boolean;
}) {
  const form = useRef<HTMLFormElement>(null);
  const attempt = useRef<{ question: string; id: string; scope?: string }>(undefined);
  const sending = useRef(false);
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    const question = text.trim();
    if (!question || sending.current) return;
    if (onSchedule?.(question)) return;
    if (attempt.current?.question !== question || attempt.current.scope !== requestScope) {
      attempt.current = { question, id: crypto.randomUUID(), scope: requestScope };
    }
    sending.current = true;
    setPending(true);
    setError("");
    try {
      await onAsk(question, attempt.current.id);
      attempt.current = undefined;
      setText("");
    } catch (cause) {
      setError(messageForError(cause, "Could not ask your agent. Try again."));
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  return <form className="composer personal-agent-composer" ref={form} onSubmit={(event) => void submit(event)}>
    {error && <p className="composer-error" role="alert">{error}</p>}
    <div className="composer-box">
      {context && <p className="personal-agent-private"><ChatIcon name="lock" />{context}</p>}
      {attachment && <div className="personal-agent-context" role="group" aria-label="Attached conversation">
        <a href={attachment.href} title={attachment.label} onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
          event.preventDefault();
          attachment.open();
        }}><ChatIcon name="link" /><span>{attachment.label}</span></a>
        <button type="button" aria-label="Remove attached conversation" disabled={pending} onClick={() => {
          attachment.remove();
          requestAnimationFrame(() => form.current?.querySelector("textarea")?.focus({ preventScroll: true }));
        }}><ChatIcon name="close" /></button>
      </div>}
      <div className="composer-row">
        <ReferenceTextarea label={label} placeholder={placeholder} text={text} readOnly={pending}
          onChange={setText} onSessionExpired={onSessionExpired} focusAtEnd={focus}
          maxLength={personalAgentQuestionLimit} onSubmit={() => form.current?.requestSubmit()} />
        {context ? <button type="submit" className="primary personal-agent-ask" disabled={pending || !text.trim()}>
          {pending ? "Sending…" : "Ask privately"}
        </button> : <button type="submit" className="send" disabled={pending || !text.trim()} aria-label="Send private message">
          {pending ? <span aria-hidden="true">…</span> : <ChatIcon name="arrowUp" />}
        </button>}
      </div>
      {onCancel && <button type="button" className="text-button personal-agent-cancel"
        disabled={pending} onClick={onCancel}>Back to channel draft</button>}
    </div>
  </form>;
}

export function PersonalAgentPreview({ run, name, allowDraft, draftError, onUseDraft, onOpen, onDecision, onRevise, onRunChange }: {
  run: PersonalAgentRun;
  name: string;
  allowDraft: boolean;
  draftError?: string;
  onUseDraft: (answer: string) => void;
  onOpen: () => void;
} & RunActions) {
  const text = run.writingDraft?.text ?? run.answer;
  return <aside className="personal-agent-preview" aria-label="Private agent answer">
    <p className="personal-agent-private"><ChatIcon name="lock" />Only visible to you</p>
    <strong>{name}</strong>
    <PersonalAgentReply run={run} onDecision={onDecision} onRevise={onRevise} onRunChange={onRunChange} />
    {run.status === "succeeded" && run.writingDraft && <MessageText body={run.writingDraft.text} />}
    {draftError && <p className="form-error" role="alert">{draftError}</p>}
    <div className="personal-agent-buttons">
      {run.status === "succeeded" && text && <button type="button" className="primary"
        disabled={!allowDraft} onClick={() => onUseDraft(text)}>Use as draft</button>}
      <button type="button" className="secondary" onClick={onOpen}>Open private chat</button>
    </div>
  </aside>;
}

function AgentNameForm({ current, onSave, onCancel }: {
  current?: string;
  onSave: (name: string) => Promise<void>;
  onCancel?: () => void;
}) {
  const nameId = useId();
  const field = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(current === defaultPersonalAgentName ? "" : current ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useLayoutEffect(() => {
    if (current !== undefined) field.current?.focus();
  }, [current]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    setError("");
    setPending(true);
    try {
      await onSave(name.trim());
    } catch (cause) {
      setError(messageForError(cause, "Could not save your agent’s name."));
    } finally {
      setPending(false);
    }
  }

  const rename = current !== undefined;
  return <form className="personal-agent-setup channel-form" onSubmit={(event) => void submit(event)}>
    <AgentAvatar />
    <h2>{rename ? "Rename your agent" : "Meet your personal agent"}</h2>
    {!rename && <>
      <p>Ask about conversations you can see and get answers with links to the original messages.</p>
      <p className="personal-agent-status">Eldstad sends your question and relevant messages to the workspace’s configured AI provider.</p>
    </>}
    <label htmlFor={nameId}>Agent name (optional)</label>
    <input id={nameId} ref={field} maxLength={32} name="agentName" value={name} placeholder={defaultPersonalAgentName}
      autoComplete="off" disabled={pending} onChange={(event) => setName(event.currentTarget.value)} />
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="personal-agent-buttons">
      <button type="submit" className="primary" disabled={pending}>{pending ? "Saving…" : rename ? "Save name" : "Start chat"}</button>
      {onCancel && <button type="button" className="secondary" disabled={pending} onClick={onCancel}>Cancel</button>}
    </div>
  </form>;
}

function date(value: string) {
  return dateFormat.format(new Date(value));
}

function AgentExchange({ run, user, name, originLink, onOpenTask, onDecision, onRevise, onRunChange, time, renderDraft }: {
  run: PersonalAgentRun;
  user: ChatUser;
  name: string;
  originLink: (origin: PersonalAgentOrigin) => AgentOriginLink;
  onOpenTask: (taskId: string) => void;
  time: Intl.DateTimeFormat;
  renderDraft: (draft: PersonalAgentWritingDraft) => ReactNode;
} & RunActions) {
  const origin = run.origin && originLink(run.origin);
  const task = run.scheduled;
  const createdAt = time.format(new Date(run.createdAt));
  function openOrigin(event: MouseEvent<HTMLAnchorElement>) {
    if (!origin || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    origin.open();
  }

  return <div id={`personal-agent-run-${run.id}`} tabIndex={-1} className="personal-agent-exchange">
    {!task && <article className="message">
      <Avatar name={user.name} avatarId={user.avatarId} own />
      <div className="message-content">
        <div className="message-byline"><strong>{user.name}</strong>
          <time dateTime={run.createdAt}>{createdAt}</time></div>
        {origin && <p className="personal-agent-origin">From <a href={origin.href} onClick={openOrigin}>{origin.label}</a></p>}
        <MessageText body={run.question} />
      </div>
    </article>}
    <article className="message">
      <AgentAvatar />
      <div className="message-content">
        <div className="message-byline"><strong>{name}</strong>
          {task && <time dateTime={run.createdAt}>{createdAt}</time>}
        </div>
        {task && <button type="button" className="text-button personal-task-run"
          aria-label={`${task.trigger === "manual" ? "Manual workflow run" : "Scheduled workflow run"} · ${task.name}`}
          onClick={() => onOpenTask(task.taskId)}><ChatIcon name="clock" />{task.name}</button>}
        <PersonalAgentReply run={run} onDecision={onDecision} onRevise={onRevise} onRunChange={onRunChange} />
        {run.writingDraft && renderDraft(run.writingDraft)}
      </div>
    </article>
  </div>;
}

export function PersonalAgentPage({ agent, user, focusRun, sidebar, headingRef, search, sidebarSwipeRef, originLink,
  taskChannels, onOpenRun, onStarted, onSessionExpired, onSaveThreadDraft, agentContext, onClearAgentContext, demo,
  onOpenProviderSettings }: {
  agent: AgentData;
  user: ChatUser;
  demo: boolean;
  onOpenProviderSettings?: (opener: HTMLButtonElement) => void;
  focusRun?: string;
  sidebar: ReactNode;
  headingRef: RefObject<HTMLHeadingElement | null>;
  search: ReactNode;
  sidebarSwipeRef: (element: HTMLElement | null) => void | (() => void);
  originLink: (origin: PersonalAgentOrigin) => AgentOriginLink;
  taskChannels: PersonalAgentTaskChannel[];
  onOpenRun: (runId: string) => void;
  onStarted: () => void;
  onSessionExpired: () => void;
  onSaveThreadDraft: (draft: PersonalAgentWritingDraft) => Promise<void>;
  agentContext?: PersonalAgentOrigin;
  onClearAgentContext: () => void;
}) {
  const { time } = useTimeFormatters();
  const { data, failed } = agent;
  const name = data?.agent?.name ?? defaultPersonalAgentName;
  const runs = data?.runs ?? noRuns;
  const [renaming, setRenaming] = useState(false);
  const [showConnections, setShowConnections] = useState(false);
  const [taskPane, setTaskPane] = useState<TaskPaneEntry>();
  const [saved, setSaved] = useState("");
  const [composerRevision, setComposerRevision] = useState(0);
  const [draftSelection, setDraftSelection] = useState<{ id: string; latestId?: string }>();
  const options = useRef<HTMLElement>(null);
  const taskToggle = useRef<HTMLButtonElement>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const focused = useRef<string>(undefined);
  const targetExists = Boolean(focusRun && runs.some(({ id }) => id === focusRun));
  const latest = runs.at(-1);
  const draftsInContext = runs.filter(({ writingDraft, origin }) => writingDraft
    && (agentContext ? sameAgentOrigin(origin, agentContext) : origin?.surface !== "chat"));
  const latestDraft = draftsInContext.at(-1)?.writingDraft;
  const activeDraft = draftSelection?.latestId === latestDraft?.id
    ? draftsInContext.find(({ id }) => id === draftSelection?.id)?.writingDraft ?? latestDraft : latestDraft;
  const attachedOrigin = agentContext && originLink(agentContext);
  const attachment = attachedOrigin && {
    ...attachedOrigin,
    label: `${agentContext?.messageId ? "Message" : "Thread"} in ${attachedOrigin.label}`,
    remove: onClearAgentContext,
  };
  const canAsk = Boolean(data?.available && data.agent);

  useLayoutEffect(() => {
    if (taskPane) return;
    if (!focusRun) focused.current = undefined;
    if (focusRun && targetExists && focusRun !== focused.current) {
      const target = document.getElementById(`personal-agent-run-${focusRun}`);
      if (!target) return;
      focused.current = focusRun;
      stickToBottom.current = false;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest" });
    } else if (timeline.current && stickToBottom.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [focusRun, targetExists, latest?.id, latest?.status, latest?.answer, renaming, taskPane]);

  async function start(name: string) {
    await agent.saveName(name);
    onStarted();
  }

  function finishRename() {
    setRenaming(false);
    requestAnimationFrame(() => options.current?.focus({ preventScroll: true }));
  }

  function closeConnections() {
    setShowConnections(false);
    requestAnimationFrame(() => options.current?.focus({ preventScroll: true }));
  }

  function openTasks(taskId?: string) {
    setSaved("");
    setRenaming(false);
    setTaskPane({ view: "list", taskId });
  }

  function closeTasks() {
    setTaskPane(undefined);
    agent.refresh();
    requestAnimationFrame(() => taskToggle.current?.focus({ preventScroll: true }));
  }

  function suggestTask(question: string) {
    const proposal = proposePersonalAgentTask(question, taskChannels, defaultTaskTimeZone());
    if (!proposal) return false;
    setSaved("");
    setTaskPane({ view: "proposal", proposal });
    return true;
  }

  function savedProposal(task: PersonalAgentTask) {
    setSaved(`${task.name} scheduled.`);
    setComposerRevision((revision) => revision + 1);
    closeTasks();
  }

  function openTaskResult(runId: string) {
    focused.current = undefined;
    setTaskPane(undefined);
    agent.refresh();
    onOpenRun(runId);
  }

  return <main className="channel personal-agent-page" ref={sidebarSwipeRef} aria-labelledby="personal-agent-title">
    <header className="section-header room-header">
      {sidebar}
      <div className="section-title">
        <h1 id="personal-agent-title" ref={headingRef} tabIndex={-1} title={name}>{name}</h1>
        <p className="personal-agent-private"><ChatIcon name="lock" />Private to you</p>
      </div>
      {search}
      {data?.agent && <button type="button" className="secondary personal-task-toggle" ref={taskToggle}
        aria-label={taskPane ? "Back to Agent chat" : "Workflows"} title={taskPane ? "Back to Agent chat" : "Workflows"}
        onClick={() => taskPane ? closeTasks() : openTasks()}><ChatIcon name={taskPane ? "reply" : "clock"} />
        <span>{taskPane ? "Agent chat" : "Workflows"}</span>
      </button>}
      {canAsk && !taskPane && <ActionMenu kind="personalAgent" openerRef={options}>{(close) => <>
        <button type="button" onClick={() => { close(); setRenaming(true); }}><ChatIcon name="edit" />Rename agent</button>
        <button type="button" onClick={() => { close(); setShowConnections(true); }}><ChatIcon name="link" />MCP connections</button>
      </>}</ActionMenu>}
    </header>
    {showConnections && data?.agent && <PersonalAgentConnectors onClose={closeConnections} onSessionExpired={onSessionExpired}
      onSaved={() => { setSaved("MCP connections saved."); closeConnections(); }} />}
    {failed && <div className="connection"><p role="alert">Could not load your agent.</p>
      <button type="button" className="text-button" onClick={agent.refresh}>Try again</button></div>}
    {data && !data.available && <section className="personal-agent-unavailable" aria-labelledby="personal-agent-availability">
      <h2 id="personal-agent-availability">{onOpenProviderSettings ? "Set up the personal agent" : "Personal agent unavailable"}</h2>
      {onOpenProviderSettings ? <>
        <ol>
          <li>If no provider is configured, add its API key on the server and restart Eldstad.</li>
          <li>Choose a provider and save a personal agent model in AI providers.</li>
        </ol>
        <button type="button" className="primary" aria-haspopup="dialog"
          onClick={(event) => onOpenProviderSettings(event.currentTarget)}>Open AI providers</button>
      </> : <p>{demo ? "The personal agent isn’t set up in this demo."
        : "Ask a workspace owner to set up a provider and choose a model for your personal agent."}</p>}
    </section>}
    {!data && !failed && <p className="timeline empty" role="status">Opening your agent…</p>}
    {renaming && data?.agent ? <div className="timeline">
      <AgentNameForm current={data.agent.name} onCancel={finishRename} onSave={async (name) => {
        await agent.saveName(name);
        finishRename();
      }} />
    </div> : data?.available && !data.agent ? <div className="timeline">
      <AgentNameForm onSave={start} />
    </div> : data?.agent && <>
      {taskPane && <PersonalAgentTasks entry={taskPane} channels={taskChannels} available={data.available}
        onClose={closeTasks} onSaved={savedProposal}
        onOpenRun={openTaskResult} onSessionExpired={onSessionExpired} />}
      <div className="personal-task-chat" hidden={Boolean(taskPane)}>
        <div className="timeline personal-agent-history" ref={timeline} role="log" aria-label="Private conversation"
          onScroll={(event) => {
            const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
            stickToBottom.current = scrollHeight - scrollTop - clientHeight < 40;
          }}>
          {!runs.length && <div className="personal-agent-welcome">
            <AgentAvatar />
            <h2>What would you like to work on?</h2>
            <p>Ask for a summary of a conversation, a draft reply or a plan for your next meeting.</p>
          </div>}
          {runs.map((run, index) => <Fragment key={run.id}>
            {(index === 0 || date(runs[index - 1].createdAt) !== date(run.createdAt)) && <div className="day-divider">{date(run.createdAt)}</div>}
            <AgentExchange run={run} user={user} name={name} originLink={originLink} onOpenTask={openTasks}
              onDecision={agent.decide} onRevise={agent.revise} onRunChange={agent.changeRun} time={time} renderDraft={(draft) =>
                <PersonalAgentWritingDraftEditor draft={draft} drafts={agent.writingDrafts}
                  onActivate={() => setDraftSelection({ id: draft.id, latestId: latestDraft?.id })}
                  onSaveThread={onSaveThreadDraft} />} />
          </Fragment>)}
        </div>
        {saved && <p className="personal-task-saved" role="status">{saved}</p>}
        {canAsk && <PersonalAgentComposer key={composerRevision} label="Message to your agent" placeholder={`Message ${name}`}
          attachment={attachment} focus={Boolean(attachment)} requestScope={`${attachment?.href ?? ""}:${activeDraft?.id ?? ""}`}
          onAsk={async (question, key) => {
            setSaved("");
            if (activeDraft) await agent.writingDrafts.flush(activeDraft);
            return agent.ask(question, key, agentContext, activeDraft?.id);
          }}
          onSchedule={agentContext ? undefined : suggestTask} onSessionExpired={onSessionExpired} />}
      </div>
    </>}
  </main>;
}
