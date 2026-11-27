import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { profileFieldLimits } from "@eldstad/protocol";
import type { ChatChannel, ChatUser, ProfileDetails } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import type { CompanySsoResult } from "./api";
import { setAppearance, useAppearance } from "./appearance";
import { Avatar } from "./avatar";
import { avatarTypes, AvatarPreparationError, prepareAvatar } from "./prepare-avatar";
import { ChatIcon } from "./chat-icons";
import { CompanySsoSecurity } from "./company-sso";
import { GoogleSecurity } from "./google-auth";
import { AgentsPreference } from "./manage-agents";
import { clearMentionPushOnSignOut, MentionNotifications } from "./mention-notifications";
import { PasskeySettings } from "./passkey-settings";
import { TwoFactorSettings } from "./two-factor-settings";
import { SessionSettings } from "./session-settings";
import type { SettingsSection } from "./settings-dialog";
import { setTimeFormat, useTimeFormat, useTimeFormatters } from "./time-format";
import "./profile-settings.css";

const appearanceOptions = { system: "System", light: "Light", dark: "Dark" } as const;
const timeFormatOptions = { system: "System", "12-hour": "12-hour", "24-hour": "24-hour" } as const;

type Change = "name" | "upload" | "remove";
export type ProfileSection = "profile" | "security" | "appearance" | "notifications" | "agents";

const statusText: Record<Change, { saving: string; saved: string; error: string }> = {
  name: { saving: "Saving…", saved: "Display name saved.", error: "Could not save your display name. Try again." },
  upload: { saving: "Uploading…", saved: "Profile photo updated.", error: "Could not upload your profile photo. Try again." },
  remove: { saving: "Removing…", saved: "Profile photo removed.", error: "Could not remove your profile photo. Try again." },
};

const profileFields = [
  { field: "title", label: "Job title", type: "text" },
  { field: "team", label: "Team", type: "text" },
  { field: "email", label: "Email", type: "email" },
  { field: "phone", label: "Phone", type: "tel" },
  { field: "about", label: "About", type: "multiline" },
] as const;

type DetailsEditor = { saved: ProfileDetails; draft: ProfileDetails };

function ProfileDetailsForm({ userId, disabled, saving, onPendingChange, onSessionExpired }: {
  userId: string;
  disabled: boolean;
  saving: boolean;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const headingId = useId();
  const hintId = useId();
  const saveRequest = useRef<AbortController>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [editor, setEditor] = useState<DetailsEditor>();
  const [loadError, setLoadError] = useState("");
  const [feedback, setFeedback] = useState<{ error: boolean; text: string }>();
  const expireSession = useEffectEvent(() => onSessionExpired());

  useEffect(() => {
    const request = new AbortController();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
    void api.memberProfile(userId, signal).then(({ profile: { details } }) => {
      if (!request.signal.aborted) setEditor({ saved: details, draft: details });
    }).catch((error: unknown) => {
      if (request.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) expireSession();
      else setLoadError(messageForError(error, "Could not load profile details."));
    });
    return () => request.abort();
  }, [loadAttempt, userId]);

  useEffect(() => () => saveRequest.current?.abort(), []);

  const changed = editor && profileFields.some(({ field }) => editor.draft[field].trim() !== editor.saved[field]);

  function updateField(field: keyof ProfileDetails, value: string) {
    setEditor((current) => current && { ...current, draft: { ...current.draft, [field]: value } });
    setFeedback(undefined);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor || !changed || disabled || saveRequest.current) return;
    const request = new AbortController();
    saveRequest.current = request;
    setFeedback(undefined);
    onPendingChange(true);
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
      const { profile: { details } } = await api.updateProfileDetails(editor.draft, signal);
      if (request.signal.aborted) return;
      setEditor({ saved: details, draft: details });
      setFeedback({ error: false, text: "Profile details saved." });
    } catch (error) {
      if (request.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setFeedback({ error: true, text: messageForError(error, "Could not save profile details. Try again.") });
    } finally {
      saveRequest.current = null;
      if (!request.signal.aborted) onPendingChange(false);
    }
  }

  return <section className="profile-details-section" aria-labelledby={headingId}>
    <h3 id={headingId}>Profile details</h3>
    <p className="input-hint" id={hintId}>Optional fields are visible to teammates in this workspace.</p>
    {editor ? <form className="channel-form" onSubmit={(event) => void save(event)} aria-describedby={hintId} aria-busy={saving}>
      <div className="profile-detail-fields">
        {profileFields.map(({ field, label, type }) => <label key={field} className={field === "about" ? "profile-detail-about" : undefined}>
          <span>{label}</span>
          {type === "multiline" ? <textarea name={field} value={editor.draft[field]} maxLength={profileFieldLimits[field]}
            rows={3} readOnly={disabled} onChange={(event) => updateField(field, event.currentTarget.value)} />
            : <input name={field} type={type} value={editor.draft[field]} maxLength={profileFieldLimits[field]}
              autoComplete="off" readOnly={disabled} onChange={(event) => updateField(field, event.currentTarget.value)} />}
        </label>)}
      </div>
      {feedback && <p className={feedback.error ? "form-error" : "members-notice"} role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
      <button type="submit" className="primary" disabled={disabled || !changed}>{saving ? "Saving…" : "Save profile details"}</button>
    </form> : loadError ? <>
      <p className="form-error" role="alert">{loadError}</p>
      <button type="button" className="secondary" disabled={disabled} onClick={() => {
        setLoadError("");
        setLoadAttempt((attempt) => attempt + 1);
      }}>Try again</button>
    </> : <p className="input-hint" role="status">Loading profile details…</p>}
  </section>;
}

export function useProfileSettings({ user, channels, archivedChannels, active, googleSignIn, passkeySignIn, googleLinkError,
  demo, companySsoResult, onUpdated, onSignedOut }: {
  user: ChatUser;
  channels: ChatChannel[];
  archivedChannels: ChatChannel[];
  active: ProfileSection | undefined;
  googleSignIn: boolean;
  passkeySignIn: boolean;
  googleLinkError?: string;
  demo: boolean;
  companySsoResult?: CompanySsoResult;
  onUpdated: (user: ChatUser) => void;
  onSignedOut: () => void;
}) {
  const lifetime = useRef<AbortController>(null);
  const changing = useRef(false);
  const avatarInput = useRef<HTMLInputElement>(null);
  const avatarButton = useRef<HTMLButtonElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const signOutButton = useRef<HTMLButtonElement>(null);
  const avatarTitleId = useId();
  const nameId = useId();
  const appearanceName = useId();
  const appearanceHint = useId();
  const appearance = useAppearance();
  const timeFormatName = useId();
  const timeZoneHint = useId();
  const timeFormat = useTimeFormat();
  const { time } = useTimeFormatters();
  const [visited, setVisited] = useState<ReadonlySet<ProfileSection>>(() => new Set());
  const [agentPending, setAgentPending] = useState(false);
  const [securityPending, setSecurityPending] = useState(false);
  const [detailsPending, setDetailsPending] = useState(false);
  const [nameDraft, setNameDraft] = useState<string>();
  const [pending, setPending] = useState<Change | "sign-out">();
  const [feedback, setFeedback] = useState<{ change: Change; error: boolean; text: string }>();
  const [signOutError, setSignOutError] = useState("");
  const name = nameDraft ?? user.name;
  const disabled = Boolean(pending) || agentPending || securityPending || detailsPending;
  const signingOut = pending === "sign-out";

  useEffect(() => {
    if (active && !visited.has(active)) setVisited(new Set([...visited, active]));
  }, [active, visited]);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  async function changeProfile(change: Change, update: (signal: AbortSignal) => Promise<{ user: ChatUser }>) {
    const signal = lifetime.current?.signal;
    if (!signal || changing.current) return;
    changing.current = true;
    setPending(change);
    setFeedback(undefined);
    try {
      const { user: updatedUser } = await update(signal);
      if (signal.aborted) return;
      onUpdated(updatedUser);
      if (change === "name") setNameDraft(undefined);
      setFeedback({ change, error: false, text: statusText[change].saved });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSignedOut();
      else setFeedback({ change, error: true, text: error instanceof AvatarPreparationError
        ? error.message : messageForError(error, statusText[change].error) });
    } finally {
      changing.current = false;
      if (!signal.aborted) {
        setPending(undefined);
        requestAnimationFrame(() => (change === "name" ? nameInput : avatarButton).current?.focus());
      }
    }
  }

  function saveName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || name.trim() === user.name) return;
    void changeProfile("name", (signal) => api.updateProfileName(name.trim(), signal));
  }

  async function signOut() {
    if (changing.current) return;
    changing.current = true;
    setPending("sign-out");
    setSignOutError("");
    try {
      await clearMentionPushOnSignOut(user.id);
      await api.signOut();
      onSignedOut();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onSignedOut();
      else {
        setSignOutError(messageForError(error, "Could not sign out. Try again."));
        requestAnimationFrame(() => signOutButton.current?.focus());
      }
    } finally {
      changing.current = false;
      setPending(undefined);
    }
  }

  function renderFeedback(change: "name" | "avatar") {
    if (!feedback || (feedback.change === "name") !== (change === "name")) return null;
    return <p className={feedback.error ? "form-error" : "members-notice"} role={feedback.error ? "alert" : "status"}>{feedback.text}</p>;
  }

  const profilePanel = <>
    <section className="profile-avatar-section" aria-labelledby={avatarTitleId}>
      <Avatar name={user.name} avatarId={user.avatarId} own />
      <div className="profile-avatar-controls">
        <h3 id={avatarTitleId}>Profile photo</h3>
        <p className="input-hint">PNG, JPEG, or WebP.</p>
        <input type="file" hidden ref={avatarInput} accept={avatarTypes.join(",")} aria-label="Profile photo file"
          disabled={disabled} onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (!file) return;
            void changeProfile("upload", async (signal) => {
              const image = await prepareAvatar(file, signal);
              signal.throwIfAborted();
              return api.uploadProfileAvatar(image, signal);
            });
          }} />
        <div className="profile-avatar-buttons">
          <button type="button" className="secondary" ref={avatarButton} disabled={disabled}
            onClick={() => avatarInput.current?.click()}>
            {pending === "upload" ? statusText.upload.saving : user.avatarId ? "Change photo" : "Upload photo"}
          </button>
          {user.avatarId && <button type="button" className="text-button" disabled={disabled}
            onClick={() => void changeProfile("remove", api.removeProfileAvatar)}>
            {pending === "remove" ? statusText.remove.saving : "Remove photo"}
          </button>}
        </div>
        {renderFeedback("avatar")}
      </div>
    </section>
    <form className="channel-form profile-name-form" onSubmit={saveName}>
      <label htmlFor={nameId}>Display name</label>
      <input id={nameId} ref={nameInput} name="name" value={name} type="text" autoComplete="name" maxLength={80}
        required readOnly={disabled} onChange={(event) => {
          setNameDraft(event.currentTarget.value);
          if (feedback?.change === "name") setFeedback(undefined);
        }} />
      {renderFeedback("name")}
      <button type="submit" className="primary" disabled={disabled || !name.trim() || name.trim() === user.name}>
        {pending === "name" ? statusText.name.saving : "Save display name"}
      </button>
    </form>
    {!user.guest && (visited.has("profile") || active === "profile") &&
      <ProfileDetailsForm key={user.id} userId={user.id} disabled={disabled} saving={detailsPending}
        onPendingChange={setDetailsPending} onSessionExpired={onSignedOut} />}
  </>;

  const appearancePanel = <div className="settings-panel-stack" aria-describedby={appearanceHint}>
    <fieldset className="profile-appearance">
      <legend>Color theme</legend>
      <div className="appearance-options">
        {(Object.keys(appearanceOptions) as Array<keyof typeof appearanceOptions>).map((option) => (
          <label key={option}>
            <input className="sr-only" type="radio" name={appearanceName} value={option}
              checked={appearance === option} onChange={() => setAppearance(option)} />
            <span>{appearanceOptions[option]}</span>
          </label>
        ))}
      </div>
    </fieldset>
    <fieldset className="profile-appearance" aria-describedby={timeZoneHint}>
      <legend>Time format</legend>
      <div className="appearance-options">
        {(Object.keys(timeFormatOptions) as Array<keyof typeof timeFormatOptions>).map((option) => (
          <label key={option}>
            <input className="sr-only" type="radio" name={timeFormatName} value={option}
              checked={timeFormat === option} onChange={() => setTimeFormat(option)} />
            <span>{timeFormatOptions[option]}</span>
          </label>
        ))}
      </div>
      <p id={timeZoneHint} className="input-hint">Time zone follows this device ({time.resolvedOptions().timeZone}).</p>
    </fieldset>
    <p id={appearanceHint} className="input-hint">Appearance preferences are saved in this browser.</p>
  </div>;

  const sections: SettingsSection<ProfileSection>[] = [
    { id: "profile", label: "Profile", icon: "edit", panel: profilePanel },
    { id: "security", label: "Security", icon: "lock",
      panel: (visited.has("security") || active === "security") && <>
        {!demo && <CompanySsoSecurity active={active === "security"} result={companySsoResult} disabled={disabled}
          onPendingChange={setSecurityPending} onSessionExpired={onSignedOut} />}
        {passkeySignIn && <PasskeySettings disabled={disabled} onPendingChange={setSecurityPending} onSessionExpired={onSignedOut} />}
        {googleSignIn && <GoogleSecurity email={user.email} disabled={disabled} callbackError={googleLinkError}
          onPendingChange={setSecurityPending} onSessionExpired={onSignedOut} />}
        <TwoFactorSettings disabled={disabled} onPendingChange={setSecurityPending} onSessionExpired={onSignedOut} />
        <SessionSettings active={active === "security"} disabled={disabled} onPendingChange={setSecurityPending} onSessionExpired={onSignedOut} />
      </> },
    { id: "appearance", label: "Appearance", icon: "settings", panel: appearancePanel },
    { id: "notifications", label: "Notifications", icon: "bell",
      panel: (visited.has("notifications") || active === "notifications") && <MentionNotifications userId={user.id}
        signingOut={signingOut} onSessionExpired={onSignedOut} /> },
    { id: "agents", label: "Agents", icon: "link", panel: (visited.has("agents") || active === "agents") && <AgentsPreference channels={channels}
      archivedChannels={archivedChannels} onPendingChange={setAgentPending} onSessionExpired={onSignedOut} /> },
  ];
  return { sections, pending: disabled, canClose: () => !changing.current && !securityPending && !detailsPending, footer: <>
      <button type="button" className="secondary" ref={signOutButton} disabled={disabled} onClick={() => void signOut()}>
        <ChatIcon name="signOut" /> {signingOut ? "Signing out…" : "Sign out"}
      </button>
      {signingOut && <span className="sr-only" role="status">Signing out…</span>}
      {signOutError && <p className="form-error" role="alert">{signOutError}</p>}
    </> };
}
