import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChatAuthor, MemberProfile } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { Avatar } from "./avatar";
import { ChatIcon } from "./chat-icons";
import "./member-profile-card.css";

type ProfileLookup = { id: string; profile: MemberProfile } | { id: string; retry: boolean };

export function MemberProfileCard({ person, opener, onClose, onSessionExpired, allowDetails, onMessage, onEdit, onReport, onOpenOwner }: {
  person: ChatAuthor;
  opener: HTMLElement;
  onClose: () => void;
  onSessionExpired: () => void;
  allowDetails: boolean;
  onMessage?: (signal: AbortSignal) => Promise<void>;
  onEdit?: () => void;
  onReport?: () => void;
  onOpenOwner?: (owner: NonNullable<ChatAuthor["owner"]>) => void;
}) {
  const titleId = useId();
  const aboutId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const messageRequest = useRef<AbortController>(null);
  const [lookup, setLookup] = useState<ProfileLookup>();
  const [attempt, setAttempt] = useState(0);
  const [openingMessage, setOpeningMessage] = useState(false);
  const [messageError, setMessageError] = useState("");
  const local = !person.guest && !person.workspaceName;
  const canLoad = allowDetails && local && (!person.kind || person.kind === "person");
  const resolved = canLoad && lookup?.id === person.id ? lookup : undefined;
  const profile = resolved && "profile" in resolved ? resolved.profile : undefined;
  const details = profile?.details;
  const name = profile?.name ?? person.name;
  const avatarId = profile ? profile.avatarId : person.avatarId;
  const subtitle = [details?.title, details?.team].filter(Boolean).join(" · ");
  const label = person.workspaceName ? `External · ${person.workspaceName}` : person.guest ? "Guest"
    : person.kind === "agent" ? "Agent" : person.kind === "integration" ? "Webhook" : undefined;
  const owner = person.kind === "agent" ? person.owner : undefined;

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;

    function place() {
      if (!element || !opener.isConnected) return;
      const inset = 12;
      const gap = 8;
      const anchor = opener.getBoundingClientRect();
      const { clientWidth, clientHeight } = document.documentElement;
      const width = element.offsetWidth;
      const height = element.offsetHeight;
      let left = anchor.right + gap;
      let top = anchor.top;
      if (left + width + inset > clientWidth) {
        left = anchor.left - gap - width;
        if (left < inset) {
          left = anchor.left;
          top = anchor.bottom + gap;
          if (top + height + inset > clientHeight) top = anchor.top - height - gap;
        }
      }
      element.style.setProperty("--profile-left", `${Math.max(inset, Math.min(left, clientWidth - width - inset))}px`);
      element.style.setProperty("--profile-top", `${Math.max(inset, Math.min(top, clientHeight - height - inset))}px`);
    }

    opener.focus({ preventScroll: true });
    element.showModal();
    place();
    close.current?.focus({ preventScroll: true });
    const sizes = new ResizeObserver(place);
    sizes.observe(element);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      sizes.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      element.close();
    };
  }, [opener]);

  useEffect(() => {
    if (!canLoad) return;
    const request = new AbortController();
    const id = person.id;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]);
    void api.memberProfile(id, signal).then(({ profile: result }) => {
      if (!request.signal.aborted) setLookup({ id, profile: result });
    }).catch((error: unknown) => {
      if (request.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setLookup({ id, retry: !(error instanceof ApiError && [403, 404].includes(error.status)) });
    });
    return () => request.abort();
  }, [attempt, canLoad, onSessionExpired, person.id]);

  useLayoutEffect(() => () => messageRequest.current?.abort(), []);

  function dismiss() {
    messageRequest.current?.abort();
    onClose();
  }

  async function openMessage() {
    if (!profile || !onMessage || messageRequest.current) return;
    const request = new AbortController();
    messageRequest.current = request;
    setOpeningMessage(true);
    setMessageError("");
    try {
      await onMessage(AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]));
    } catch (error) {
      if (request.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setMessageError(messageForError(error, "Could not open the conversation. Try again."));
    } finally {
      if (!request.signal.aborted) {
        messageRequest.current = null;
        setOpeningMessage(false);
      }
    }
  }

  return createPortal(<dialog className="member-profile-card" ref={dialog} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); event.stopPropagation(); dismiss(); }}
    onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
    onClick={(event) => {
      event.stopPropagation();
      if (event.target === event.currentTarget) dismiss();
    }}>
    <div className="member-profile-card-content">
      <header className="member-profile-card-header">
        <Avatar name={name} kind={person.kind} avatarId={avatarId} own={Boolean(onEdit)} />
        <div>
          <h2 id={titleId}>{name}</h2>
          {subtitle && <p className="member-profile-subtitle">{subtitle}</p>}
          {label && <span className="member-profile-label">{label}</span>}
        </div>
        <button type="button" className="icon-button" ref={close} onClick={dismiss} aria-label="Close profile">
          <ChatIcon name="close" />
        </button>
      </header>
      {canLoad && !resolved && <p className="member-profile-status" role="status">Loading profile…</p>}
      {resolved && "retry" in resolved && resolved.retry && <div className="member-profile-status">
        <p role="alert">Could not load profile details.</p>
        <button type="button" className="text-button" onClick={() => {
          setLookup(undefined);
          setAttempt((value) => value + 1);
        }}>Try again</button>
      </div>}
      {(details?.email || details?.phone || owner) && <dl className="member-profile-facts">
        {details?.email && <div><dt>Email</dt><dd>{details.email}</dd></div>}
        {details?.phone && <div><dt>Phone</dt><dd>{details.phone}</dd></div>}
        {owner && <div><dt>Owner</dt><dd>{local && onOpenOwner
          ? <button type="button" className="text-button" onClick={() => onOpenOwner(owner)}>{owner.name}</button>
          : owner.name}</dd></div>}
      </dl>}
      {details?.about && <section className="member-profile-about" aria-labelledby={aboutId}>
        <h3 id={aboutId}>About</h3><p>{details.about}</p>
      </section>}
      {onEdit ? <button type="button" className="secondary member-profile-action" onClick={onEdit}>
        <ChatIcon name="edit" /> Edit profile
      </button> : profile && onMessage && <button type="button" className="primary member-profile-action"
        disabled={openingMessage} onClick={() => void openMessage()}>
        <ChatIcon name="conversation" /> {openingMessage ? "Opening…" : "Message"}
      </button>}
      {messageError && <p className="form-error member-profile-status" role="alert">{messageError}</p>}
      {profile && onReport && <button type="button" className="text-button member-profile-action"
        disabled={openingMessage} aria-haspopup="dialog" onClick={onReport}>Report profile</button>}
    </div>
  </dialog>, opener.closest("dialog[open]") ?? document.body);
}
