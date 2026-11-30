import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { maxWorkspaceInviteDays, maxWorkspaceInviteJoins, maxWorkspaceSignupDomains } from "@eldstad/protocol";
import type { WorkspaceInviteLink, WorkspaceSignupMode } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { ShareInviteLink } from "./channel-sharing";
import { useTimeFormatters } from "./time-format";
import "./workspace-joining.css";

type JoiningSettings = Awaited<ReturnType<typeof api.workspaceJoining>>;
type IssuedLink = { link: WorkspaceInviteLink; url: string };

const modes = [
  { id: "invite", label: "Invite only", detail: "People need an email invitation or a valid invite link." },
  { id: "domains", label: "Approved email domains", detail: "People with a verified email address on an approved domain can join." },
  { id: "open", label: "Open sign-up", detail: "Anyone with the workspace address can join after verifying their email." },
] as const;
function linkStatus(link: WorkspaceInviteLink) {
  if (link.revokedAt) return "Revoked";
  if (Date.parse(link.expiresAt) <= Date.now()) return "Expired";
  if (link.joinCount >= link.maxJoins) return "Used up";
  return "Active";
}

type JoiningProps = {
  active: boolean;
  blocked: boolean;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
};

function useJoiningSettings({ active, blocked, onPendingChange, onSessionExpired }: JoiningProps, revision = 0) {
  const lifetime = useRef<AbortController>(null);
  const readRequest = useRef<AbortController>(null);
  const changing = useRef(false);
  const [settings, setSettings] = useState<JoiningSettings>();
  const [attempt, setAttempt] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [pending, setPending] = useState(false);
  const busy = pending || blocked;
  const canVerifyEmail = Boolean(settings?.emailConfigured || settings?.googleConfigured || settings?.companySsoConfigured);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
      if (changing.current) onPendingChange(false);
    };
  }, [onPendingChange]);

  useEffect(() => {
    if (!active) return;
    function refresh() {
      if (changing.current) return;
      readRequest.current?.abort();
      const controller = new AbortController();
      readRequest.current = controller;
      api.workspaceJoining(controller.signal).then((data) => {
        if (controller.signal.aborted || changing.current) return;
        setLoadError("");
        setSettings(data);
      }).catch((cause: unknown) => {
        if (controller.signal.aborted || changing.current) return;
        if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
        else setLoadError(messageForError(cause, "Could not load joining settings. Try again."));
      });
    }
    const refreshWhenVisible = () => { if (document.visibilityState === "visible") refresh(); };
    refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      readRequest.current?.abort();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [active, attempt, onSessionExpired, revision]);

  async function update(run: (signal: AbortSignal) => Promise<void>, onError: (message: string) => void, fallback: string) {
    const signal = lifetime.current?.signal;
    if (!signal || blocked || changing.current) return;
    changing.current = true;
    readRequest.current?.abort();
    setPending(true);
    onPendingChange(true);
    onError("");
    try {
      await run(signal);
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else onError(messageForError(cause, fallback));
    } finally {
      changing.current = false;
      if (!signal.aborted) {
        setPending(false);
        onPendingChange(false);
      }
    }
  }

  function retry() {
    setLoadError("");
    setAttempt((current) => current + 1);
  }

  return { settings, setSettings, loadError, busy, canVerifyEmail, retry, update };
}

export function WorkspaceJoiningPolicy({ revision, ...props }: JoiningProps & { revision: number }) {
  const id = useId();
  const modeForm = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState<WorkspaceSignupMode>();
  const [domainDraft, setDomainDraft] = useState<string>();
  const [modeError, setModeError] = useState("");
  const [modeSaved, setModeSaved] = useState(false);
  const { settings, setSettings, loadError, busy, canVerifyEmail, retry, update } = useJoiningSettings(props, revision);
  const mode = draft ?? settings?.mode;
  const savedDomains = settings?.allowedDomains ?? [];
  const domainEntry = domainDraft ?? savedDomains.join("\n");
  const domains = [...new Set(domainEntry.split(/[,\n]/).map((entry) => entry.trim().toLowerCase()).filter(Boolean))];
  const domainsChanged = mode === "domains" && (domains.length !== savedDomains.length
    || domains.some((domain) => !savedDomains.includes(domain)));
  const changed = mode !== settings?.mode || domainsChanged;
  const tooManyDomains = mode === "domains" && domains.length > maxWorkspaceSignupDomains;
  const canSave = !busy && changed && (mode === "invite" || canVerifyEmail) && (mode !== "domains" || domains.length > 0 && !tooManyDomains);

  function changeMode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!mode || !settings?.canChangeMode || !canSave) return;
    setModeSaved(false);
    void update(async (signal) => {
      const allowedDomains = mode === "domains" ? domains : undefined;
      await api.updateWorkspaceJoining({ mode, allowedDomains }, signal);
      if (signal.aborted) return;
      setSettings((current) => current && { ...current, mode, ...(allowedDomains && { allowedDomains }) });
      setDraft(undefined);
      setDomainDraft(undefined);
      setModeSaved(true);
      retry();
      requestAnimationFrame(() => modeForm.current?.querySelector<HTMLInputElement>("input:checked")?.focus());
    }, setModeError, "Could not save the joining mode. Try again.");
  }

  return <section className="security-section workspace-joining" aria-labelledby={`${id}-joining`}>
    <h4 id={`${id}-joining`}>Who can join?</h4>
    {loadError ? <div className="members-list-error">
      <p className="form-error" role="alert">{loadError}</p>
      <button className="secondary" type="button" disabled={busy} onClick={retry}>Retry joining settings</button>
    </div> : settings ? <>
      {settings.canChangeMode ? <form className="members-form" ref={modeForm} onSubmit={changeMode}>
        <fieldset className="workspace-joining-options" disabled={busy}>
          <legend className="sr-only">Who can join?</legend>
          {modes.map(({ id: value, label, detail }) => <label className="workspace-joining-option" key={value}>
            <input type="radio" name={`${id}-joining-mode`} value={value} checked={mode === value}
              disabled={value !== "invite" && !canVerifyEmail}
              onChange={() => { setDraft(value); setModeError(""); setModeSaved(false); }} />
            <span>{label}<small>{detail}</small></span>
          </label>)}
        </fieldset>
        {mode === "domains" && <div className="workspace-join-domains">
          <label htmlFor={`${id}-domains`}>Allowed domains</label>
          <textarea id={`${id}-domains`} value={domainEntry} rows={3} required readOnly={busy}
            autoCapitalize="none" spellCheck={false} placeholder={"example.com\nexample.org"}
            aria-describedby={`${id}-domains-hint${tooManyDomains ? ` ${id}-domains-limit` : ""}`} aria-invalid={tooManyDomains || undefined} onChange={(event) => {
              setDomainDraft(event.currentTarget.value);
              setModeError("");
              setModeSaved(false);
            }} />
          <p className="members-notice" id={`${id}-domains-hint`}>Enter one domain per line or separate them with commas. Guests can still join with an email invitation.</p>
          {tooManyDomains && <p className="form-error" role="alert" id={`${id}-domains-limit`}>Enter no more than {maxWorkspaceSignupDomains} domains.</p>}
        </div>}
        {mode !== "invite" && <p className="members-notice">New members can read workspace channels and their existing history.</p>}
        {modeError && <p className="form-error" role="alert">{modeError}</p>}
        {modeSaved && <p className="members-notice" role="status">Joining mode saved.</p>}
        {changed && <button className="primary" disabled={!canSave}>Save joining mode</button>}
      </form> : <div>
        <strong>{modes.find((option) => option.id === settings.mode)?.label}</strong>
        {settings.mode === "domains" && <p className="members-notice">{savedDomains.join(", ")}</p>}
        <p className="members-notice">Workspace owners can change how people join.</p>
      </div>}
      {!canVerifyEmail && <p className="members-notice">Configure email delivery, Google sign-in, or company SSO to allow sign-ups without an invitation.</p>}
      {mode !== "invite" && settings.googleConfigured && !settings.emailConfigured && !settings.companySsoConfigured && <p className="members-notice">People verify their address with Google when they sign up.</p>}
      {mode !== "invite" && settings.companySsoConfigured && !settings.emailConfigured && !settings.googleConfigured && <p className="members-notice">People use their company accounts when they sign up.</p>}
    </> : <p className="members-notice" role="status">Loading joining settings…</p>}
  </section>;
}

export function WorkspaceInviteSettings(props: JoiningProps) {
  const { dateTime } = useTimeFormatters();
  const id = useId();
  const linksHeading = useRef<HTMLHeadingElement>(null);
  const startLink = useRef<HTMLButtonElement>(null);
  const daysField = useRef<HTMLInputElement>(null);
  const issuedHeading = useRef<HTMLHeadingElement>(null);
  const revokeTrigger = useRef<HTMLButtonElement>(null);
  const cancelRevoke = useRef<HTMLButtonElement>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [issued, setIssued] = useState<IssuedLink>();
  const [revokeId, setRevokeId] = useState<string>();
  const [linkError, setLinkError] = useState("");
  const [linkNotice, setLinkNotice] = useState("");
  const [announcementDraft, setAnnouncementDraft] = useState<string>();
  const [announcementError, setAnnouncementError] = useState("");
  const [announcementSaved, setAnnouncementSaved] = useState(false);

  const { settings, setSettings, loadError, busy, canVerifyEmail, retry, update } = useJoiningSettings(props);
  const activeIssued = issued && settings?.links.some((link) => link.id === issued.link.id && linkStatus(link) === "Active")
    ? issued : undefined;
  const announcement = settings?.joinAnnouncements;
  const announcementChannel = announcementDraft ?? announcement?.channelId ?? "";
  const announcementChanged = (announcement?.channelId ?? "") !== announcementChannel;

  useEffect(() => { if (showCreate) daysField.current?.focus(); }, [showCreate]);
  useEffect(() => { if (activeIssued) issuedHeading.current?.focus(); }, [activeIssued]);
  useEffect(() => { if (revokeId) cancelRevoke.current?.focus(); }, [revokeId]);

  function createLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canVerifyEmail) return;
    const fields = new FormData(event.currentTarget);
    const expiresInDays = Number(fields.get("expiresInDays"));
    const maxJoins = Number(fields.get("maxJoins"));
    setLinkNotice("");
    void update(async (signal) => {
      const result = await api.createWorkspaceInviteLink({ expiresInDays, maxJoins }, signal);
      if (signal.aborted) return;
      setSettings((current) => current && { ...current, links: [result.link, ...current.links.filter((link) => link.id !== result.link.id)] });
      setIssued(result);
      setShowCreate(false);
    }, setLinkError, "Could not create the invite link. Try again.");
  }

  function dismissCreate() {
    setShowCreate(false);
    setLinkError("");
    startLink.current?.focus();
  }

  function dismissRevoke() {
    setRevokeId(undefined);
    setLinkError("");
    revokeTrigger.current?.focus();
  }

  function revokeLink(link: WorkspaceInviteLink) {
    setLinkNotice("");
    void update(async (signal) => {
      await api.revokeWorkspaceInviteLink(link.id, signal);
      if (signal.aborted) return;
      const revokedAt = new Date().toISOString();
      setSettings((current) => current && { ...current, links: current.links.map((item) => item.id === link.id ? { ...item, revokedAt } : item) });
      setIssued((current) => current?.link.id === link.id ? undefined : current);
      setRevokeId(undefined);
      setLinkNotice("Invite link revoked.");
      requestAnimationFrame(() => linksHeading.current?.focus());
    }, setLinkError, "Could not revoke the invite link. Try again.");
  }

  function changeAnnouncementChannel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!announcementChanged || showCreate || revokeId) return;
    const channelId = announcementChannel || null;
    void update(async (signal) => {
      await api.setJoinAnnouncementChannel(channelId, signal);
      if (signal.aborted) return;
      setSettings((current) => current && { ...current, joinAnnouncements: { ...current.joinAnnouncements, channelId } });
      setAnnouncementDraft(undefined);
      setAnnouncementSaved(true);
    }, setAnnouncementError, "Could not save join announcements. Try again.");
  }

  if (loadError || !settings) return <section className="members-group" aria-labelledby={`${id}-links`}>
    <header className="people-section-header"><h3 id={`${id}-links`}>Shareable invite links</h3></header>
    {loadError ? <div className="members-list-error">
      <p className="form-error" role="alert">{loadError}</p>
      <button className="secondary" type="button" disabled={busy} onClick={retry}>Retry invite links</button>
    </div> : <p className="members-notice" role="status">Loading invite links…</p>}
  </section>;

  return <><section className="members-group workspace-invite-links" aria-labelledby={`${id}-links`}
    onKeyDown={(event) => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing || (!revokeId && !showCreate)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!busy) {
        if (revokeId) dismissRevoke();
        else dismissCreate();
      }
    }}>
    <header className="people-section-header">
      <h3 id={`${id}-links`} ref={linksHeading} tabIndex={-1}>Shareable invite links</h3>
      <button type="button" className="secondary" ref={startLink} disabled={busy || !canVerifyEmail || Boolean(revokeId)}
        aria-expanded={showCreate} aria-controls={`${id}-new-link`} onClick={() => {
          if (showCreate) dismissCreate();
          else { setLinkError(""); setLinkNotice(""); setShowCreate(true); }
        }}>New invite link</button>
    </header>
    {!canVerifyEmail && <p className="members-notice">Shareable links require email delivery, Google sign-in, or company SSO.</p>}
    {settings.mode === "domains" && <p className="members-notice">Shareable links require a verified address on an approved domain.</p>}
    {showCreate && <form className="members-form people-invite-editor" id={`${id}-new-link`} onSubmit={createLink}>
      <div className="workspace-invite-limits">
        <label>Expires after (days)<input ref={daysField} type="number" name="expiresInDays" min={1} max={maxWorkspaceInviteDays}
          step={1} defaultValue={7} required readOnly={busy} /></label>
        <label>Maximum joins<input type="number" name="maxJoins" min={1} max={maxWorkspaceInviteJoins}
          step={1} defaultValue={10} required readOnly={busy} /></label>
      </div>
      <div className="members-row-actions">
        <button className="primary" disabled={busy || !canVerifyEmail}>Create invite link</button>
        <button type="button" className="secondary" disabled={busy} onClick={dismissCreate}>Cancel</button>
      </div>
    </form>}
    {linkError && <p className="form-error" role="alert">{linkError}</p>}
    {linkNotice && <p className="members-notice" role="status">{linkNotice}</p>}
    {activeIssued && <section className="members-group" aria-labelledby={`${id}-issued-link`}>
      <h4 id={`${id}-issued-link`} ref={issuedHeading} tabIndex={-1}>New shareable invite link</h4>
      <ShareInviteLink key={activeIssued.link.id} url={activeIssued.url} />
    </section>}
    {settings.links.length ? <ul className="members-list">
      {settings.links.map((link) => {
        const status = linkStatus(link);
        const remaining = link.maxJoins - link.joinCount;
        const createdAt = dateTime.format(new Date(link.createdAt));
        return <li key={link.id}>
          <div className="members-row">
            <div>
              <strong>{status}</strong><p>Created <time dateTime={link.createdAt}>{createdAt}</time></p>
              <p>{link.joinCount} of {link.maxJoins} joins used{status === "Active" && ` · ${remaining} ${remaining === 1 ? "join" : "joins"} left`}</p>
              {status === "Active" && <p>Expires <time dateTime={link.expiresAt}>{dateTime.format(new Date(link.expiresAt))}</time></p>}
            </div>
            {status === "Active" && <button type="button" className="secondary member-revoke" disabled={busy || showCreate || Boolean(revokeId)}
              aria-label={`Revoke link created ${createdAt}`} onClick={(event) => {
                revokeTrigger.current = event.currentTarget;
                setLinkError("");
                setLinkNotice("");
                setRevokeId(link.id);
              }}>Revoke link</button>}
          </div>
          {revokeId === link.id && <div className="member-confirmation" role="group" aria-label="Confirm revoking invite link">
            <p>People who already joined will keep their access.</p>
            <div className="members-row-actions">
              <button type="button" className="secondary" ref={cancelRevoke} disabled={busy} onClick={dismissRevoke}>Cancel</button>
              <button type="button" className="primary" disabled={busy} onClick={() => revokeLink(link)}>Revoke link</button>
            </div>
          </div>}
        </li>;
      })}
    </ul> : <p className="members-notice">No shareable invite links.</p>}
  </section>
  {announcement && <section className="members-group workspace-join-announcements" aria-labelledby={`${id}-announcements`}>
    <header className="people-section-header"><h3 id={`${id}-announcements`}>Join announcements</h3></header>
    <p className="members-notice" id={`${id}-announcements-description`}>Post a message when a new member joins the workspace.</p>
    <form className="members-form" onSubmit={changeAnnouncementChannel}>
      <label htmlFor={`${id}-announcement-channel`}>Announcement channel</label>
      <select id={`${id}-announcement-channel`} aria-describedby={`${id}-announcements-description`}
        disabled={busy || showCreate || Boolean(revokeId)} value={announcementChannel} onChange={(event) => {
          setAnnouncementDraft(event.currentTarget.value);
          setAnnouncementError("");
          setAnnouncementSaved(false);
        }}>
        <option value="">Off</option>
        {announcement.channelId && !announcement.channels.some(({ id: channelId }) => channelId === announcement.channelId)
          && <option value={announcement.channelId} disabled>Unavailable channel</option>}
        {announcement.channels.map(({ id: channelId, name }) => <option key={channelId} value={channelId}>#{name}</option>)}
      </select>
      {announcementError && <p className="form-error" role="alert">{announcementError}</p>}
      {announcementSaved && <p className="members-notice" role="status">Join announcements saved.</p>}
      <button className="primary" disabled={busy || showCreate || Boolean(revokeId) || !announcementChanged}>Save join announcements</button>
    </form>
  </section>}</>;
}
