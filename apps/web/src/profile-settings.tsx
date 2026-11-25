import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ChatChannel, ChatUser } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import type { CompanySsoResult } from "./api";
import { setAppearance, useAppearance } from "./appearance";
import { Avatar } from "./avatar";
import { ChatIcon } from "./chat-icons";
import { CompanySsoSecurity } from "./company-sso";
import { GoogleSecurity } from "./google-auth";
import { AgentsPreference } from "./manage-agents";
import { clearMentionPushOnSignOut, MentionNotifications } from "./mention-notifications";
import { PasskeySettings } from "./passkey-settings";
import { TwoFactorSettings } from "./two-factor-settings";
import { SessionSettings } from "./session-settings";
import type { SettingsSection } from "./settings-dialog";

const avatarTypes = ["image/png", "image/jpeg", "image/webp"];
const avatarSize = 192;
const avatarSourceMaxBytes = 20 * 1024 * 1024;
const appearanceOptions = { system: "System", light: "Light", dark: "Dark" } as const;

class AvatarPreparationError extends Error {}

async function prepareAvatar(file: File, signal: AbortSignal): Promise<Blob> {
  const supported = file.type ? avatarTypes.includes(file.type) : /\.(png|jpe?g|webp)$/i.test(file.name);
  if (!supported || file.size === 0) throw new AvatarPreparationError("Choose a PNG, JPEG, or WebP image.");
  if (file.size > avatarSourceMaxBytes) throw new AvatarPreparationError("Choose an image under 20 MB.");

  const image = new Image();
  const source = URL.createObjectURL(file);
  image.src = source;
  try {
    await image.decode().catch(() => { throw new AvatarPreparationError("Could not read this image. Try another file."); });
    signal.throwIfAborted();
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    if (side === 0) throw new AvatarPreparationError("Could not read this image. Try another file.");
    const canvas = document.createElement("canvas");
    canvas.width = avatarSize;
    canvas.height = avatarSize;
    const context = canvas.getContext("2d");
    if (!context) throw new AvatarPreparationError("Could not prepare this image. Try another file.");
    context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2,
      side, side, 0, 0, avatarSize, avatarSize);
    const output = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!output) throw new AvatarPreparationError("Could not prepare this image. Try another file.");
    return output;
  } finally {
    URL.revokeObjectURL(source);
  }
}

type Change = "name" | "upload" | "remove";
export type ProfileSection = "profile" | "security" | "appearance" | "notifications" | "agents";

const statusText: Record<Change, { saving: string; saved: string; error: string }> = {
  name: { saving: "Saving…", saved: "Display name saved.", error: "Could not save your display name. Try again." },
  upload: { saving: "Uploading…", saved: "Profile photo updated.", error: "Could not upload your profile photo. Try again." },
  remove: { saving: "Removing…", saved: "Profile photo removed.", error: "Could not remove your profile photo. Try again." },
};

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
  const [visited, setVisited] = useState<ReadonlySet<ProfileSection>>(() => new Set());
  const [agentPending, setAgentPending] = useState(false);
  const [securityPending, setSecurityPending] = useState(false);
  const [nameDraft, setNameDraft] = useState<string>();
  const [pending, setPending] = useState<Change | "sign-out">();
  const [feedback, setFeedback] = useState<{ change: Change; error: boolean; text: string }>();
  const [signOutError, setSignOutError] = useState("");
  const name = nameDraft ?? user.name;
  const disabled = Boolean(pending) || agentPending || securityPending;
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
  </>;

  const appearancePanel = <fieldset className="profile-appearance" aria-describedby={appearanceHint}>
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
    <p id={appearanceHint} className="input-hint">Saved in this browser.</p>
  </fieldset>;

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
  return { sections, pending: disabled, canClose: () => !changing.current && !securityPending, footer: <>
      <button type="button" className="secondary" ref={signOutButton} disabled={disabled} onClick={() => void signOut()}>
        <ChatIcon name="signOut" /> {signingOut ? "Signing out…" : "Sign out"}
      </button>
      {signingOut && <span className="sr-only" role="status">Signing out…</span>}
      {signOutError && <p className="form-error" role="alert">{signOutError}</p>}
    </> };
}
