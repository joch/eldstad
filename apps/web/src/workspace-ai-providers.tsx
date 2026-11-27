import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { AiProvider, AiProviderKind, BuiltInAgentProviderInput } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { ProviderModelPicker } from "./provider-model-picker";
import { OptionPicker } from "./search-channel-picker";

export const aiProviderLabels = {
  openai: "OpenAI",
  opper: "Opper AI",
} satisfies Record<AiProviderKind, string>;

const keyVariables = {
  openai: "OPENAI_API_KEY",
  opper: "OPPER_API_KEY",
} satisfies Record<AiProviderKind, string>;

type SessionCallback = { onSessionExpired: () => void };
type ModelCallbacks = SessionCallback & {
  onChanged: () => void;
  onPendingChange: (pending: boolean) => void;
};

function PersonalAgentModel({ providers, onChanged, onPendingChange, onSessionExpired }: {
  providers: AiProvider[];
} & ModelCallbacks) {
  const id = useId();
  const saving = useRef<AbortController>(null);
  const [provider, setProvider] = useState<BuiltInAgentProviderInput | null>();
  const [draft, setDraft] = useState<BuiltInAgentProviderInput>();
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    api.personalAgentModel(controller.signal).then((settings) => {
      if (!controller.signal.aborted) setProvider(settings.provider);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not load the personal agent model."));
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  useEffect(() => () => {
    if (saving.current) {
      saving.current.abort();
      onPendingChange(false);
    }
  }, [onPendingChange]);

  const configured = providers.filter((entry) => entry.configured);
  const selection = draft ?? provider;
  const selected = configured.find(({ kind }) => kind === selection?.kind) ?? configured[0];
  const model = selection && selection.kind === selected?.kind ? selection.model : "";
  const loading = provider === undefined;

  function edit(kind: AiProviderKind, model: string) {
    setDraft({ kind, model });
    setError("");
    setSaved(false);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || !model.trim() || saving.current) return;
    const controller = new AbortController();
    saving.current = controller;
    setPending(true);
    setError("");
    setSaved(false);
    onPendingChange(true);
    try {
      const settings = await api.updatePersonalAgentModel({ kind: selected.kind, model: model.trim() }, controller.signal);
      if (controller.signal.aborted) return;
      setProvider(settings.provider);
      setDraft(undefined);
      setSaved(true);
      onChanged();
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not save the personal agent model."));
    } finally {
      saving.current = null;
      if (!controller.signal.aborted) {
        setPending(false);
        onPendingChange(false);
      }
    }
  }

  return <section className="ai-provider-card" aria-labelledby={id + "-title"}>
    <h4 id={id + "-title"}>Personal agent model</h4>
    <p className="input-hint">Used by personal agents across the workspace, including scheduled tasks.</p>
    {loading && (error ? <div className="members-list-error">
      <p className="form-error" role="alert">{error}</p>
      <button type="button" className="secondary" onClick={() => { setError(""); setAttempt((count) => count + 1); }}>Try again</button>
    </div> : <p role="status">Loading personal agent model…</p>)}
    {provider && !configured.some(({ kind }) => kind === provider.kind) &&
      <p className="input-hint">The saved model {provider.model} uses {aiProviderLabels[provider.kind]}, which needs a server API key.</p>}
    {!loading && (selected ? <form className="channel-form" onSubmit={save}>
      <OptionPicker label="Provider" stacked options={configured.map(({ kind }) => ({ id: kind, label: aiProviderLabels[kind] }))}
        value={selected.kind} disabled={pending} onChange={(kind) => edit(kind, kind === provider?.kind ? provider.model : "")} />
      <label htmlFor={id + "-model"}>Model</label>
      <ProviderModelPicker key={selected.kind} id={id + "-model"} kind={selected.kind} configured
        value={model} readOnly={pending} onSessionExpired={onSessionExpired} onChange={(value) => edit(selected.kind, value)} />
      {error && <p className="form-error" role="alert">{error}</p>}
      <button type="submit" className="primary" disabled={pending || !model.trim()}>{pending ? "Saving…" : "Save model"}</button>
      {saved && <p className="input-hint" role="status">Personal agent model saved.</p>}
    </form> : <p className="input-hint">Set up a provider below to choose a model.</p>)}
  </section>;
}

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

export function WorkspaceAiProviders({ canSetPersonalAgentModel, onChanged, onPendingChange, onSessionExpired }: {
  canSetPersonalAgentModel: boolean;
} & ModelCallbacks) {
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
    {canSetPersonalAgentModel && <PersonalAgentModel providers={providers} onChanged={onChanged}
      onPendingChange={onPendingChange} onSessionExpired={onSessionExpired} />}
    {providers.map((provider) => <ProviderCard key={provider.kind} provider={provider} onSessionExpired={onSessionExpired} />)}
  </div>;
}
