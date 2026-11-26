import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, MouseEvent, ReactNode, RefObject } from "react";
import { personalAgentQuestionLimit } from "@eldstad/protocol";
import type { ChatUser, PersonalAgentOrigin, PersonalAgentRun } from "@eldstad/protocol";
import { ActionMenu } from "./action-menu";
import { messageForError } from "./api";
import { Avatar } from "./avatar";
import { ChatIcon } from "./chat-icons";
import { MessageText } from "./message-text";
import { defaultPersonalAgentName } from "./personal-agent-data";
import type { usePersonalAgent } from "./personal-agent-data";
import { ReferenceTextarea } from "./reference-textarea";
import { SafeLink } from "./safe-link";
import "./personal-agent.css";

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const dateFormat = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });
const noRuns: PersonalAgentRun[] = [];

type AgentData = ReturnType<typeof usePersonalAgent>;

function runStatus(run: PersonalAgentRun) {
  if (run.status === "queued") return "Queued";
  if (run.status === "running") return "Working on your question…";
  return run.error || "Your agent couldn’t answer this question.";
}

function AgentAvatar() {
  return <span className="avatar personal-agent-avatar" aria-hidden="true"><ChatIcon name="sparkles" /></span>;
}

function PersonalAgentReply({ run }: { run: PersonalAgentRun }) {
  return run.status === "succeeded" && run.answer ? <>
    <MessageText body={run.answer} markdown />
    {Boolean(run.sources?.length) && <ul className="personal-agent-sources" aria-label="Sources">
      {run.sources?.map(({ href, label }) => <li key={href}><SafeLink href={href} text={label} /></li>)}
    </ul>}
  </> : <p className="personal-agent-status" role="status">{runStatus(run)}</p>;
}

export function PersonalAgentComposer({ label, placeholder, context, onAsk, onCancel, onSessionExpired, focus = false }: {
  label: string;
  placeholder: string;
  context?: string;
  onAsk: (question: string, idempotencyKey: string) => Promise<unknown>;
  onCancel?: () => void;
  onSessionExpired: () => void;
  focus?: boolean;
}) {
  const form = useRef<HTMLFormElement>(null);
  const attempt = useRef<{ question: string; id: string }>(undefined);
  const sending = useRef(false);
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    const question = text.trim();
    if (!question || sending.current) return;
    if (attempt.current?.question !== question) attempt.current = { question, id: crypto.randomUUID() };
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
      <div className="composer-row">
        <ReferenceTextarea label={label} placeholder={placeholder} text={text} readOnly={pending}
          onChange={setText} onSessionExpired={onSessionExpired} focusAtEnd={focus}
          maxLength={personalAgentQuestionLimit} onSubmit={() => form.current?.requestSubmit()} />
        {context ? <button type="submit" className="primary personal-agent-ask" disabled={pending || !text.trim()}>
          {pending ? "Sending…" : "Ask privately"}
        </button> : <button type="submit" className="send" disabled={pending || !text.trim()} aria-label="Send private message">
          <span aria-hidden="true">{pending ? "…" : "↑"}</span>
        </button>}
      </div>
      {onCancel && <button type="button" className="text-button personal-agent-cancel"
        disabled={pending} onClick={onCancel}>Back to channel draft</button>}
    </div>
  </form>;
}

export function PersonalAgentPreview({ run, name, allowDraft, draftError, onUseDraft, onOpen }: {
  run: PersonalAgentRun;
  name: string;
  allowDraft: boolean;
  draftError?: string;
  onUseDraft: (answer: string) => void;
  onOpen: () => void;
}) {
  return <aside className="personal-agent-preview" aria-label="Private agent answer">
    <p className="personal-agent-private"><ChatIcon name="lock" />Only visible to you</p>
    <strong>{name}</strong>
    <PersonalAgentReply run={run} />
    {draftError && <p className="form-error" role="alert">{draftError}</p>}
    <div className="personal-agent-buttons">
      {run.status === "succeeded" && run.answer && <button type="button" className="primary"
        disabled={!allowDraft} onClick={() => onUseDraft(run.answer!)}>Use as draft</button>}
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

function AgentExchange({ run, user, name, originLink }: {
  run: PersonalAgentRun;
  user: ChatUser;
  name: string;
  originLink: (origin: PersonalAgentOrigin) => { href: string; label: string; open: () => void };
}) {
  const origin = run.origin && originLink(run.origin);
  function openOrigin(event: MouseEvent<HTMLAnchorElement>) {
    if (!origin || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    origin.open();
  }

  return <div id={`personal-agent-run-${run.id}`} tabIndex={-1} className="personal-agent-exchange">
    <article className="message">
      <Avatar name={user.name} avatarId={user.avatarId} own />
      <div className="message-content">
        <div className="message-byline"><strong>{user.name}</strong>
          <time dateTime={run.createdAt}>{timeFormat.format(new Date(run.createdAt))}</time></div>
        {origin && <p className="personal-agent-origin">From <a href={origin.href} onClick={openOrigin}>{origin.label}</a></p>}
        <MessageText body={run.question} />
      </div>
    </article>
    <article className="message">
      <AgentAvatar />
      <div className="message-content">
        <div className="message-byline"><strong>{name}</strong></div>
        <PersonalAgentReply run={run} />
      </div>
    </article>
  </div>;
}

export function PersonalAgentPage({ agent, user, focusRun, sidebar, headingRef, search, sidebarSwipeRef, originLink,
  onStarted, onSessionExpired }: {
  agent: AgentData;
  user: ChatUser;
  focusRun?: string;
  sidebar: ReactNode;
  headingRef: RefObject<HTMLHeadingElement | null>;
  search: ReactNode;
  sidebarSwipeRef: (element: HTMLElement | null) => void | (() => void);
  originLink: (origin: PersonalAgentOrigin) => { href: string; label: string; open: () => void };
  onStarted: () => void;
  onSessionExpired: () => void;
}) {
  const { data, failed } = agent;
  const name = data?.agent?.name ?? defaultPersonalAgentName;
  const runs = data?.runs ?? noRuns;
  const [renaming, setRenaming] = useState(false);
  const options = useRef<HTMLElement>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const focused = useRef<string>(undefined);
  const targetExists = Boolean(focusRun && runs.some(({ id }) => id === focusRun));
  const latest = runs.at(-1);
  const canAsk = Boolean(data?.available && data.agent);

  useLayoutEffect(() => {
    if (!focusRun) focused.current = undefined;
    if (focusRun && targetExists && focusRun !== focused.current) {
      const target = document.getElementById(`personal-agent-run-${focusRun}`);
      if (!target) return;
      focused.current = focusRun;
      stickToBottom.current = false;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest" });
    } else if (timeline.current && stickToBottom.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [focusRun, targetExists, latest?.id, latest?.status, latest?.answer, renaming]);

  async function start(name: string) {
    await agent.saveName(name);
    onStarted();
  }

  function finishRename() {
    setRenaming(false);
    requestAnimationFrame(() => options.current?.focus({ preventScroll: true }));
  }

  return <main className="channel personal-agent-page" ref={sidebarSwipeRef} aria-labelledby="personal-agent-title">
    <header className="section-header room-header">
      {sidebar}
      <div className="section-title">
        <h1 id="personal-agent-title" ref={headingRef} tabIndex={-1} title={name}>{name}</h1>
        <p className="personal-agent-private"><ChatIcon name="lock" />Private to you</p>
      </div>
      {search}
      {canAsk && <ActionMenu kind="personalAgent" openerRef={options}>{(close) =>
        <button type="button" onClick={() => { close(); setRenaming(true); }}><ChatIcon name="edit" />Rename agent</button>
      }</ActionMenu>}
    </header>
    {failed && <div className="connection"><p role="alert">Could not load your agent.</p>
      <button type="button" className="text-button" onClick={agent.refresh}>Try again</button></div>}
    {data && !data.available && <div className="connection"><p>Your workspace operator needs to configure an AI model for personal agents.</p></div>}
    {!data && !failed && <p className="timeline empty" role="status">Opening your agent…</p>}
    {renaming && data?.agent ? <div className="timeline">
      <AgentNameForm current={data.agent.name} onCancel={finishRename} onSave={async (name) => {
        await agent.saveName(name);
        finishRename();
      }} />
    </div> : data?.available && !data.agent ? <div className="timeline">
      <AgentNameForm onSave={start} />
    </div> : data?.agent && <>
      <div className="timeline personal-agent-history" ref={timeline} role="log" aria-label="Private conversation"
        onScroll={(event) => {
          const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
          stickToBottom.current = scrollHeight - scrollTop - clientHeight < 40;
        }}>
        {!runs.length && <p className="empty">Start with a question about your workspace.</p>}
        {runs.map((run, index) => <Fragment key={run.id}>
          {(index === 0 || date(runs[index - 1].createdAt) !== date(run.createdAt)) && <div className="day-divider">{date(run.createdAt)}</div>}
          <AgentExchange run={run} user={user} name={name} originLink={originLink} />
        </Fragment>)}
      </div>
      {canAsk && <PersonalAgentComposer label="Message to your agent" placeholder={`Message ${name}`}
        onAsk={(question, key) => agent.ask(question, key)} onSessionExpired={onSessionExpired} />}
    </>}
  </main>;
}
