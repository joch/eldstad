import { useEffect, useRef, useState } from "react";
import type { AgentOAuthConsentDecision, AgentOAuthConsentDetails, AgentOAuthConsentScope, ChatUser } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { Brand } from "./chat";
import { agentOAuthPermissionLabels } from "./agent-oauth-permissions";

type ConsentState = { consent: AgentOAuthConsentDetails; channelNames: Map<string, string> };

export function AgentOAuthConsent({ request, user, onSessionExpired }: {
  request: string;
  user: ChatUser;
  onSessionExpired: () => void;
}) {
  const [data, setData] = useState<ConsentState>();
  const [agentId, setAgentId] = useState("");
  const [scopes, setScopes] = useState<AgentOAuthConsentScope[]>([]);
  const [loadError, setLoadError] = useState("");
  const [decisionError, setDecisionError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const submission = useRef<AbortController>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    Promise.all([api.agentOAuthConsent(request, signal), api.listChannels(signal)]).then(([consent, directory]) => {
      if (signal.aborted) return;
      if ("signInRequired" in consent) {
        onSessionExpired();
        return;
      }
      const channelNames = new Map([
        ...directory.channels.map(({ id, name }) => [id, `#${name}`] as const),
        ...(directory.archivedChannels ?? []).map(({ id, name }) => [id, `#${name} (archived)`] as const),
      ]);
      setData({ consent, channelNames });
    }).catch((error: unknown) => {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setLoadError(messageForError(error, "Could not load the connection request. Try again."));
    });
    return () => controller.abort();
  }, [request, attempt, onSessionExpired]);

  useEffect(() => () => submission.current?.abort(), []);

  async function submit(decision: AgentOAuthConsentDecision) {
    if (submission.current) return;
    const controller = new AbortController();
    submission.current = controller;
    setPending(true);
    setDecisionError("");
    try {
      const { redirectTo } = await api.decideAgentOAuthConsent(decision, controller.signal);
      if (controller.signal.aborted) return;
      window.location.replace(redirectTo);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onSessionExpired();
      else setDecisionError(messageForError(error, "Could not finish the connection. Try again."));
      submission.current = null;
      setPending(false);
    }
  }

  function toggleScope(scope: AgentOAuthConsentScope, checked: boolean) {
    setScopes((current) => checked ? [...current, scope] : current.filter((item) => item !== scope));
  }

  const selected = data?.consent.agents.find(({ id }) => id === agentId);
  const channelLabels = selected?.channelIds.map((id) => data?.channelNames.get(id) ?? "Unavailable channel") ?? [];
  if (selected?.allPublicChannels) channelLabels.unshift("All public channels");
  const canApprove = Boolean(selected && scopes.some((scope) => scope !== "offline_access"));

  return <main className="gate">
    <section className="sign-in agent-oauth-consent" aria-labelledby="agent-oauth-heading">
      <Brand />
      <div className="gate-heading">
        <h1 id="agent-oauth-heading">Connect an app to a bot</h1>
        <p>Signed in as {user.name}</p>
      </div>
      {loadError ? <>
        <p role="alert" className="form-error">{loadError}</p>
        <button type="button" className="secondary" onClick={() => {
          setLoadError("");
          setAttempt((current) => current + 1);
        }}>Try again</button>
        <a className="gate-link" href="/">Return to Eldstad</a>
      </> : !data ? <p role="status">Loading connection request…</p> : <>
        <p className="agent-oauth-client"><strong>{data.consent.clientName}</strong> wants to connect to one of your Eldstad bots.
          {data.consent.clientOrigin && <small>{data.consent.clientOrigin}</small>}
        </p>
        <form onSubmit={(event) => {
          event.preventDefault();
          if (canApprove) void submit({ request, accept: true, agentId, scopes });
        }}>
          {data.consent.agents.length ? <>
            <label htmlFor="agent-oauth-bot">Bot</label>
            <div className="agent-oauth-picker">
              <select id="agent-oauth-bot" value={agentId} disabled={pending} aria-describedby={selected ? "agent-oauth-channels" : undefined}
                onChange={(event) => setAgentId(event.currentTarget.value)}>
                <option value="">Choose a bot</option>
                {data.consent.agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
              </select>
            </div>
            {selected && <p id="agent-oauth-channels" className="input-hint">
              {channelLabels.length ? `Channel access: ${channelLabels.join(", ")}` : "No channel access"}
            </p>}
            <fieldset className="agent-oauth-scopes" disabled={pending}>
              <legend>Permissions to grant</legend>
              {data.consent.scopes.map((scope) => <label className="agent-channel-option" key={scope}>
                <input type="checkbox" checked={scopes.includes(scope)} onChange={(event) => toggleScope(scope, event.currentTarget.checked)} />
                {scope === "channels:write" ? <span>Post and reply as this bot
                  <small>Post messages and forum topics in individually selected channels. Reply in any thread the bot can access.</small>
                </span> : <span>{scope === "offline_access" ? "Keep access when you’re away" : agentOAuthPermissionLabels[scope]}</span>}
              </label>)}
            </fieldset>
          </> : <p className="input-hint">
            Create a bot in <a className="gate-link" href="/" target="_blank" rel="noopener noreferrer">Eldstad</a> under Settings → Personal → External agents,
            then reload this page.
          </p>}
          {decisionError && <p role="alert" className="form-error">{decisionError}</p>}
          <div className="agent-oauth-actions">
            <button type="button" className="secondary" disabled={pending} onClick={() => void submit({ request, accept: false })}>Deny</button>
            <button type="submit" className="primary" disabled={pending || !canApprove}>{pending ? "Finishing…" : "Approve connection"}</button>
          </div>
        </form>
      </>}
    </section>
  </main>;
}
