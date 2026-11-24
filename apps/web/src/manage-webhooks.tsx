import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ChannelWebhook, WebhookCredentials } from "@eldstad/protocol";
import { api, ApiError } from "./api";

export function ManageWebhooks({ channel, onClose, onSessionExpired }: {
  channel: { id: string; name: string };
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
  const [deleteConfirmation, setDeleteConfirmation] = useState<string>();
  const [announcement, setAnnouncement] = useState("");
  const deleteTrigger = useRef<HTMLButtonElement | null>(null);
  const cancelDeleteButton = useRef<HTMLButtonElement>(null);
  const senderNameInput = useRef<HTMLInputElement>(null);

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
    api.webhooks(channel.id, controller.signal).then(({ webhooks }) => {
      if (!controller.signal.aborted) setList(webhooks);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setListError(cause instanceof ApiError && cause.status === 403
        ? "Only the channel owner can manage webhooks."
        : "Could not load webhooks. Try again.");
    });
    return () => controller.abort();
  }, [channel.id, loadAttempt, onSessionExpired]);

  useEffect(() => {
    if (deleteConfirmation) cancelDeleteButton.current?.focus();
  }, [deleteConfirmation]);

  async function issue(operation: "create" | "rotate", value: string) {
    const signal = lifetime.current?.signal;
    if (!signal || mutationInFlight.current) return;
    mutationInFlight.current = true;
    clipboardAttempt.current += 1;
    setPending(true);
    setCredentials(undefined);
    setCopyStatus("");
    setError("");
    setAnnouncement("");
    try {
      const issued = operation === "create" ? await api.createWebhook(channel.id, value, signal) : await api.rotateWebhook(channel.id, value, signal);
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
      else setError(operation === "create" ? "Could not create the webhook. Try again." : "Could not rotate the webhook URLs. Try again.");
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

  function cancelDelete() {
    setDeleteConfirmation(undefined);
    setError("");
    requestAnimationFrame(() => deleteTrigger.current?.focus());
  }

  async function remove(webhook: ChannelWebhook) {
    const signal = lifetime.current?.signal;
    if (!signal || mutationInFlight.current || deleteConfirmation !== webhook.id) return;
    mutationInFlight.current = true;
    setPending(true);
    setError("");
    try {
      await api.deleteWebhook(channel.id, webhook.id, signal);
      if (signal.aborted) return;
      setList((previous = []) => previous.filter(({ id }) => id !== webhook.id));
      if (credentials?.webhook.id === webhook.id) {
        clipboardAttempt.current += 1;
        setCredentials(undefined);
        setCopyStatus("");
      }
      setDeleteConfirmation(undefined);
      setAnnouncement(`${webhook.name} deleted.`);
      requestAnimationFrame(() => senderNameInput.current?.focus());
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else if (cause instanceof ApiError && cause.status === 403) setError("Only the channel owner can manage webhooks.");
      else setError("Could not delete the webhook. Try again.");
    } finally {
      mutationInFlight.current = false;
      if (!signal.aborted) setPending(false);
    }
  }

  async function copyUrl(url: string, format: string) {
    const attempt = ++clipboardAttempt.current;
    const signal = lifetime.current?.signal;
    let status = `Copied ${format} URL.`;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      status = `Could not copy the ${format} URL automatically. Select the URL and copy it manually.`;
    }
    if (!signal?.aborted && attempt === clipboardAttempt.current) setCopyStatus(status);
  }

  return (
    <dialog className="webhook-dialog" aria-labelledby="webhook-dialog-title" ref={dialog}
      onCancel={(event) => {
        event.preventDefault();
        if (deleteConfirmation && !pending) cancelDelete();
        else onClose();
      }} onKeyDown={(event) => event.stopPropagation()}>
      <div className="webhook-dialog-content">
        <header className="webhook-dialog-header">
          <div><h2 id="webhook-dialog-title">Manage webhooks</h2><p>Incoming webhooks post to #{channel.name}.</p></div>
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
                <input id="webhook-sender-name" ref={senderNameInput} type="text" autoComplete="off" placeholder="Deploys" value={name} required maxLength={80}
                  onChange={(event) => setName(event.currentTarget.value)} />
                <button className="primary" disabled={pending || Boolean(deleteConfirmation) || !name.trim()}>Create webhook</button>
              </div>
            </form>
            {error && !deleteConfirmation && <p className="form-error" role="alert">{error}</p>}
            <p className="sr-only" role="status">{announcement}</p>
            {credentials && (
              <section className="webhook-credentials" aria-label="New webhook credentials">
                {[
                  { id: "slack-webhook-url", format: "Slack", url: credentials.url },
                  { id: "discord-webhook-url", format: "Discord", url: credentials.discordUrl },
                ].map(({ id, format, url }) => (
                  <div className="webhook-url" key={id}>
                    <label htmlFor={id}>{format}-compatible URL</label>
                    <div className="webhook-input-row">
                      <input id={id} type="text" readOnly value={url} spellCheck={false} autoComplete="off" />
                      <button className="secondary" type="button" aria-label={`Copy ${format}-compatible URL`}
                        onClick={() => void copyUrl(url, format)}>Copy URL</button>
                    </div>
                  </div>
                ))}
                <p role="status">{copyStatus || "Save the URLs you’ll use. Eldstad shows them only when you create or rotate the webhook."}</p>
              </section>
            )}
            {list.length ? (
              <ul className="webhook-list" aria-label="Configured webhooks">
                {list.map((webhook) => (
                  <li key={webhook.id}>
                    <div className="webhook-list-row">
                      <strong>{webhook.name}</strong>
                      <div className="webhook-row-actions">
                        <button className="secondary" type="button" aria-label={`Rotate ${webhook.name}`} disabled={pending || Boolean(deleteConfirmation)}
                          onClick={() => void issue("rotate", webhook.id)}>Rotate</button>
                        <button className="secondary webhook-delete" type="button" aria-label={`Delete ${webhook.name}`} disabled={pending || Boolean(deleteConfirmation)}
                          onClick={(event) => {
                            deleteTrigger.current = event.currentTarget;
                            setDeleteConfirmation(webhook.id);
                            setError("");
                            setAnnouncement("");
                          }}>Delete</button>
                      </div>
                    </div>
                    {deleteConfirmation === webhook.id && (
                      <div className="webhook-delete-confirmation" role="group" aria-label={`Confirm deletion of ${webhook.name}`}>
                        <p>Delete <strong>{webhook.name}</strong> to stop new posts to its URLs. Existing messages stay in this channel.</p>
                        {error && <p className="form-error" role="alert">{error}</p>}
                        <div className="webhook-row-actions">
                          <button className="secondary" type="button" ref={cancelDeleteButton} disabled={pending} onClick={cancelDelete}>Cancel</button>
                          <button className="primary" type="button" disabled={pending} onClick={() => void remove(webhook)}>{pending ? "Deleting…" : "Delete webhook"}</button>
                        </div>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            ) : <p className="webhook-empty">No webhooks yet.</p>}
            {list.length > 0 && <p className="webhook-empty">Rotating a webhook replaces both URLs.</p>}
          </>
        ) : <p role="status">Loading webhooks…</p>}
      </div>
    </dialog>
  );
}
