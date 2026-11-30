import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  communityLinkLimit, communityPolicyPaths, communityPolicyTextLimit,
  type CommunityPolicyKind, type WorkspaceCommunityJoinSettings,
} from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { communityPolicyLabels } from "./community-join";

const policyKinds = ["rules", "privacy"] as const;
const settingFields = ["rulesUrl", "rulesText", "privacyUrl", "privacyText", "abuseContactUrl"] as const;

type PolicySource = "none" | "text" | "url";
type PolicyDraft = { source: PolicySource; text: string; url: string };
type JoinPageDraft = { policies: Record<CommunityPolicyKind, PolicyDraft>; contact: string };

function policyDraft(text = "", url = ""): PolicyDraft {
  return { source: text ? "text" : url ? "url" : "none", text, url };
}

function joinPageDraft(settings: WorkspaceCommunityJoinSettings = {}): JoinPageDraft {
  return {
    policies: {
      rules: policyDraft(settings.rulesText, settings.rulesUrl),
      privacy: policyDraft(settings.privacyText, settings.privacyUrl),
    },
    contact: settings.abuseContactUrl ?? "",
  };
}

function settingsForDraft({ policies: { rules, privacy }, contact }: JoinPageDraft): WorkspaceCommunityJoinSettings {
  return {
    rulesText: rules.source === "text" ? rules.text.trim() : "",
    rulesUrl: rules.source === "url" ? rules.url.trim() : "",
    privacyText: privacy.source === "text" ? privacy.text.trim() : "",
    privacyUrl: privacy.source === "url" ? privacy.url.trim() : "",
    abuseContactUrl: contact.trim(),
  };
}

export function CommunityJoinSettings({ onPendingChange, onSessionExpired }: {
  onPendingChange: (pending: boolean) => void; onSessionExpired: () => void;
}) {
  const id = useId();
  const saving = useRef<AbortController>(null);
  const [settings, setSettings] = useState<WorkspaceCommunityJoinSettings>();
  const [draft, setDraft] = useState(joinPageDraft);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const payload = settingsForDraft(draft);
  const changed = settings && settingFields.some((field) => payload[field] !== (settings[field] ?? ""));
  const incomplete = Object.values(draft.policies).some((policy) => policy.source !== "none" && !policy[policy.source].trim());

  useEffect(() => {
    const controller = new AbortController();
    void api.communityJoinSettings(controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setSettings(result);
      setDraft(joinPageDraft(result));
    }).catch((failure: unknown) => {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) onSessionExpired();
      else setError(messageForError(failure, "Could not load the join page settings."));
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  useEffect(() => () => {
    if (!saving.current) return;
    saving.current.abort();
    onPendingChange(false);
  }, [onPendingChange]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!changed || incomplete || saving.current) return;
    const controller = new AbortController();
    saving.current = controller;
    setPending(true);
    onPendingChange(true);
    setSaved(false);
    setError("");
    try {
      const updated = await api.saveCommunityJoinSettings(payload, controller.signal);
      if (controller.signal.aborted) return;
      setSettings(updated);
      setDraft(joinPageDraft(updated));
      setSaved(true);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) onSessionExpired();
      else setError(messageForError(failure, "Could not save the join page settings. Try again."));
    } finally {
      if (!controller.signal.aborted) {
        saving.current = null;
        setPending(false);
        onPendingChange(false);
      }
    }
  }

  if (!settings) return error ? <div className="members-list-error">
    <p className="form-error" role="alert">{error}</p>
    <button type="button" className="secondary" onClick={() => {
      setError("");
      setAttempt((previous) => previous + 1);
    }}>Try again</button>
  </div> : <p role="status">Loading join page settings…</p>;

  function editDraft(next: JoinPageDraft) {
    setDraft(next);
    setSaved(false);
    setError("");
  }

  return <form className="channel-form community-join-settings" onSubmit={(event) => void save(event)} aria-busy={pending}>
    <p className="input-hint">Visitors see these links before they join when Community safeguards are on. Pages you publish in Eldstad are public while safeguards are on.</p>
    {policyKinds.map((kind) => <CommunityPolicyField key={kind} id={`${id}-${kind}`} kind={kind}
      policy={draft.policies[kind]} hosted={Boolean(settings[`${kind}Text`])} pending={pending}
      onChange={(policy) => editDraft({ ...draft, policies: { ...draft.policies, [kind]: policy } })} />)}
    <div className="community-join-field">
      <label htmlFor={`${id}-contact`}>Abuse or appeal contact <span className="input-hint">(optional)</span></label>
      <input type="text" inputMode="url" autoCapitalize="none" spellCheck={false} maxLength={communityLinkLimit}
        id={`${id}-contact`} aria-describedby={`${id}-contact-hint`} value={draft.contact} readOnly={pending}
        onChange={(event) => editDraft({ ...draft, contact: event.currentTarget.value })} />
      <p className="input-hint" id={`${id}-contact-hint`}>Use an HTTPS or mailto link.</p>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    {saved && <p className="members-notice" role="status">Join page settings saved.</p>}
    <button className="primary" type="submit" disabled={!changed || incomplete || pending}>{pending ? "Saving…" : "Save changes"}</button>
  </form>;
}

function CommunityPolicyField({ id, kind, policy, hosted, pending, onChange }: {
  id: string; kind: CommunityPolicyKind; policy: PolicyDraft; hosted: boolean; pending: boolean;
  onChange: (policy: PolicyDraft) => void;
}) {
  const label = communityPolicyLabels[kind];
  return <fieldset className="community-join-field community-policy-field">
    <legend>{label}</legend>
    <label className="sr-only" htmlFor={`${id}-source`}>{label} source</label>
    <select id={`${id}-source`} value={policy.source} disabled={pending}
      onChange={(event) => onChange({ ...policy, source: event.currentTarget.value as PolicySource })}>
      <option value="none">None</option>
      <option value="text">Write in Eldstad</option>
      <option value="url">Link to a page</option>
    </select>
    {policy.source === "text" && <>
      <label className="sr-only" htmlFor={`${id}-text`}>{label} text</label>
      <textarea id={`${id}-text`} rows={8} maxLength={communityPolicyTextLimit} value={policy.text} readOnly={pending} required
        onChange={(event) => onChange({ ...policy, text: event.currentTarget.value })} />
      {hosted && <a className="gate-link" href={communityPolicyPaths[kind]} target="_blank" rel="noopener noreferrer">
        {kind === "rules" ? "View published rules" : "View published privacy notice"}
      </a>}
    </>}
    {policy.source === "url" && <>
      <label className="sr-only" htmlFor={`${id}-url`}>{label} URL</label>
      <input id={`${id}-url`} type="url" inputMode="url" autoCapitalize="none" spellCheck={false}
        placeholder="https://" maxLength={communityLinkLimit} value={policy.url} readOnly={pending} required
        onChange={(event) => onChange({ ...policy, url: event.currentTarget.value })} />
    </>}
  </fieldset>;
}
