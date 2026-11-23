import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ChannelWebhook, WebhookCredentials } from "@eldstad/protocol";
import { api, ApiError } from "./api";

export function ManageWebhooks({ channel, onClose, onSessionExpired }: {
  channel: string;
  onClose: () => void;
  onSessionExpired: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const lifetime = useRef<AbortController | null>(null);
  const [list, setList] = useState<ChannelWebhook[]>();
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [listError, setListError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const mutationInFlight = useRef(false);
  const [credentials, setCredentials] = useState<WebhookCredentials>();
  const [copyStatus, setCopyStatus] = useState("");
  const clipboardAttempt = useRef(0);

  useEffect(() => {
    const element = dialog.current;
    const controller = new AbortController();
    lifetime.current = controller;
    element?.showModal();
    return () => {
      controller.abort();
      element?.close();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    api.webhooks(controller.signal).then(({ webhooks }) => {
      if (!controller.signal.aborted) setList(webhooks);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setListError(cause instanceof ApiError && cause.status === 403
        ? "Only the channel owner can manage webhooks."
        : "Could not load webhooks. Try again.");
    });
    return () => controller.abort();
  }, [loadAttempt, onSessionExpired]);

  async function issue(operation: "create" | "rotate", value: string) {
    const signal = lifetime.current?.signal;
    if (!signal || mutationInFlight.current) return;
    mutationInFlight.current = true;
    clipboardAttempt.current += 1;
    setPending(true);
    setCredentials(undefined);
    setCopyStatus("");
    setError("");
    try {
      const issued = operation === "create" ? await api.createWebhook(value, signal) : await api.rotateWebhook(value, signal);
      if (signal.aborted) return;
      setList((previous = []) => operation === "create"
        ? [...previous, issued.webhook]
        : previous.map((webhook) => webhook.id === issued.webhook.id ? issued.webhook : webhook));
      setCredentials(issued);
      if (operation === "create") setName("");
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else if (cause instanceof ApiError && cause.status === 403) setError("Only the channel owner can manage webhooks.");
      else setError(operation === "create" ? "Could not create the webhook. Try again." : "Could not rotate the webhook URL. Try again.");
    } finally {
      mutationInFlight.current = false;
      if (!signal.aborted) setPending(false);
    }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const sender = name.trim();
    if (sender) void issue("create", sender);
  }

  async function copyUrl(url: string) {
    const attempt = ++clipboardAttempt.current;
    const signal = lifetime.current?.signal;
    let status = "Copied URL.";
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      status = "Could not copy automatically. Select the URL and copy it manually.";
    }
    if (!signal?.aborted && attempt === clipboardAttempt.current) setCopyStatus(status);
  }

  return (
    <dialog className="webhook-dialog" aria-labelledby="webhook-dialog-title" ref={dialog}
      onCancel={(event) => { event.preventDefault(); onClose(); }} onKeyDown={(event) => event.stopPropagation()}>
      <div className="webhook-dialog-content">
        <header className="webhook-dialog-header">
          <div><h2 id="webhook-dialog-title">Manage webhooks</h2><p>Incoming webhooks post to #{channel}.</p></div>
          <button type="button" className="icon-button" aria-label="Close webhooks" onClick={onClose}>×</button>
        </header>
        {listError ? (
          <div className="webhook-list-error">
            <p role="alert" className="form-error">{listError}</p>
            <button type="button" className="secondary" onClick={() => {
              setListError("");
              setLoadAttempt((previous) => previous + 1);
            }}>Try again</button>
          </div>
        ) : list ? (
          <>
            <form className="webhook-form" onSubmit={create}>
              <label htmlFor="webhook-sender-name">Sender name</label>
              <div className="webhook-input-row">
                <input id="webhook-sender-name" type="text" autoComplete="off" placeholder="Deploys" value={name} required maxLength={80}
                  onChange={(event) => setName(event.currentTarget.value)} />
                <button className="primary" disabled={pending || !name.trim()}>Create webhook</button>
              </div>
            </form>
            {error && <p className="form-error" role="alert">{error}</p>}
            {credentials && (
              <section className="webhook-credentials" aria-label="New webhook credentials">
                <label htmlFor="new-webhook-url">Webhook URL</label>
                <div className="webhook-input-row">
                  <input id="new-webhook-url" type="text" readOnly value={credentials.url} spellCheck={false} autoComplete="off" />
                  <button className="secondary" type="button" onClick={() => void copyUrl(credentials.url)}>Copy URL</button>
                </div>
                <p role="status">{copyStatus || "Save this URL now. Eldstad shows it only when you create or rotate the webhook."}</p>
              </section>
            )}
            {list.length ? (
              <ul className="webhook-list" aria-label="Configured webhooks">
                {list.map((webhook) => (
                  <li key={webhook.id}>
                    <strong>{webhook.name}</strong>
                    <button className="secondary" type="button" aria-label={`Rotate ${webhook.name}`} disabled={pending}
                      onClick={() => void issue("rotate", webhook.id)}>Rotate</button>
                  </li>
                ))}
              </ul>
            ) : <p className="webhook-empty">No webhooks yet.</p>}
            {list.length > 0 && <p className="webhook-empty">Rotating a URL invalidates the old one.</p>}
          </>
        ) : <p role="status">Loading webhooks…</p>}
      </div>
    </dialog>
  );
}
