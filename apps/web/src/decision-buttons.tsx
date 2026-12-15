import { useEffect, useEffectEvent, useState } from "react";
import type { MessageDecision } from "@eldstad/protocol";
import { ApiError, post, request } from "./api";
import { nextPollDelay, startPeriodicPoll } from "./periodic-poll";
import { MessageText } from "./message-text";
import "./decision-buttons.css";

export function DecisionContent({ heading, body }: { heading?: string; body: string }) {
  return <div className="decision-content">
    {heading && <h3>{heading}</h3>}
    <MessageText body={body} formatting />
  </div>;
}

export function DecisionButtons({ messageId, decision, dateTime, onSessionExpired }: {
  messageId: string; decision: MessageDecision; dateTime: Intl.DateTimeFormat; onSessionExpired: () => void;
}) {
  const path = `/api/chat/messages/${encodeURIComponent(messageId)}/decision`;
  const [snapshot, setSnapshot] = useState<MessageDecision>();
  const [saving, setSaving] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [error, setError] = useState("");
  const expireSession = useEffectEvent(onSessionExpired);
  const current = decision.state === "pending" && snapshot ? snapshot : decision;
  const framed = typeof window !== "undefined" && window.top !== window.self;
  const pending = current.state === "pending" && !framed;

  // Only retry reads. A lost POST response could mean the decision has already been recorded.
  useEffect(() => {
    if (!pending || saving) return;
    const controller = new AbortController();
    const { signal } = controller;
    let reading = false;
    async function refresh() {
      if (document.hidden || reading) return;
      reading = true;
      try {
        const result = await request<MessageDecision>(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
        if (signal.aborted) return;
        setSnapshot(result);
        setError("");
      } catch (reason) {
        if (signal.aborted) return;
        if (reason instanceof ApiError && reason.status === 401) return expireSession();
        setError("Couldn’t check this request. Retrying…");
      } finally {
        reading = false;
      }
    }
    void refresh();
    const stop = startPeriodicPoll(refresh, () => {
      // Recheck at the deadline, but let the server settle any clock skew.
      const remaining = Date.parse(decision.expiresAt) - Date.now();
      return remaining > 0 ? Math.min(remaining + 50, nextPollDelay(5000)) : nextPollDelay(5000);
    });
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      stop();
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [path, pending, saving, decision.expiresAt]);

  async function choose(choiceId: string) {
    setSaving(true);
    setUnconfirmed(false);
    try {
      setSnapshot(await post<MessageDecision>(path, { choiceId }, AbortSignal.timeout(10000)));
      setError("");
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 401) return onSessionExpired();
      setUnconfirmed(true);
      setError("Couldn’t confirm your choice. Checking…");
    } finally {
      setSaving(false);
    }
  }

  const selected = current.choices.find(choice => choice.id === current.choiceId);
  return <div className="decision-buttons">
    {pending && current.canDecide && <div role="group" aria-label="Choose a response">
      {current.choices.map(choice =>
        <button key={choice.id} type="button" className={choice.style === "primary" ? "primary" : "secondary"}
          data-style={choice.style} disabled={saving || Boolean(error)} onClick={() => choose(choice.id)}>
          {choice.label}
        </button>)}
    </div>}
    <p role="status">
      {current.state === "resolved" ? <>Recorded · <strong>{selected?.label}</strong></>
        : current.state === "expired" ? "Request expired"
        : current.state === "revoked" ? "Request revoked"
        : framed ? "Open Eldstad directly to respond."
        : saving ? "Recording choice…"
        : error ? error
        : unconfirmed && current.canDecide ? "No choice recorded yet. Try again."
        : <>{!current.canDecide && "Awaiting response · "}Expires <time dateTime={current.expiresAt}>
          {dateTime.format(new Date(current.expiresAt))}</time></>}
    </p>
  </div>;
}
