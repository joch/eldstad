import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { AiProvider, AiProviderKind } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { ProviderModelPicker } from "./provider-model-picker";

export const aiProviderLabels = {
  openai: "OpenAI",
  opper: "Opper AI",
} satisfies Record<AiProviderKind, string>;

const keyVariables = {
  openai: "OPENAI_API_KEY",
  opper: "OPPER_API_KEY",
} satisfies Record<AiProviderKind, string>;

type SessionCallback = { onSessionExpired: () => void };

function ProviderCard({ provider, onSessionExpired }: { provider: AiProvider } & SessionCallback) {
  const id = useId();
  const request = useRef<AbortController>(null);
  const [model, setModel] = useState("");
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string }>();

  useEffect(() => () => request.current?.abort(), []);

  async function testConnection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!provider.configured || !model.trim() || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setResult(undefined);
    try {
      await api.testAiProvider(provider.kind, model.trim(), controller.signal);
      if (!controller.signal.aborted) setResult({ ok: true, message: "The model completed a tool call." });
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setResult({ ok: false, message: messageForError(cause, "Could not verify the model connection.") });
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return <section className="ai-provider-card" aria-labelledby={id + "-title"}>
    <header>
      <h4 id={id + "-title"}>{aiProviderLabels[provider.kind]}</h4>
      <span className="ai-provider-status">{provider.configured ? "Configured" : "Setup required"}</span>
    </header>
    <dl className="ai-provider-endpoint">
      <dt>Base URL</dt>
      <dd><code>{provider.baseUrl}</code></dd>
    </dl>
    {provider.configured ? <form className="channel-form" onSubmit={testConnection}>
      <label htmlFor={id + "-model"}>Model to test</label>
      <ProviderModelPicker id={id + "-model"} kind={provider.kind} configured={provider.configured}
        value={model} readOnly={pending} onSessionExpired={onSessionExpired} onChange={(modelId) => {
          setModel(modelId);
          setResult(undefined);
        }} />
      <button type="submit" className="secondary" disabled={pending || !model.trim()}>
        {pending ? "Testing…" : "Test connection"}
      </button>
      {result && <p className={result.ok ? "input-hint" : "form-error"} role={result.ok ? "status" : "alert"}>
        {result.message}
      </p>}
    </form> : <p className="input-hint">
      Set <code>{keyVariables[provider.kind]}</code> in the server environment, then restart Eldstad.
    </p>}
  </section>;
}

export function WorkspaceAiProviders({ onSessionExpired }: SessionCallback) {
  const [providers, setProviders] = useState<AiProvider[]>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    api.aiProviders(controller.signal).then(({ providers }) => {
      if (!controller.signal.aborted) setProviders(providers);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not load AI providers."));
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  if (!providers) return error ? <div className="members-list-error">
    <p className="form-error" role="alert">{error}</p>
    <button type="button" className="secondary" onClick={() => { setError(""); setAttempt((count) => count + 1); }}>Try again</button>
  </div> : <p role="status">Loading AI providers…</p>;

  return <div className="settings-panel-stack">
    <p className="ai-providers-intro input-hint">Provider keys and base URLs are configured in the server environment.</p>
    {providers.map((provider) => <ProviderCard key={provider.kind} provider={provider} onSessionExpired={onSessionExpired} />)}
  </div>;
}
