import { useEffect, useId, useState } from "react";
import type {
  ScheduledChannelAgentRun, ScheduledChannelAgentRunErrorCode, ScheduledChannelAgentRunEvent, ScheduledChannelAgentRunTrace,
} from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { ChannelWorkflowDialog } from "./channel-workflow-dialog";
import { chatPath } from "./chat-navigation";
import { useTimeFormatters } from "./time-format";
import { aiProviderLabels } from "./workspace-ai-providers";
import "./scheduled-channel-agent-runs.css";

const runStatus = {
  running: "Running", succeeded: "Completed", failed: "Failed", interrupted: "Interrupted",
} satisfies Record<ScheduledChannelAgentRun["status"], string>;

const runError = {
  turn_limit: "Turn limit reached",
  run_timeout: "Run timed out",
  model_timeout: "Model timed out",
  rate_limited: "Rate limited",
  provider_credentials: "Provider credentials rejected",
  provider_unavailable: "Provider unavailable",
  connector_unavailable: "Connector unavailable",
  access_revoked: "Channel access changed",
  publication_failed: "Post could not be published",
  interrupted: "Run interrupted",
  unexpected: "Unexpected error",
} satisfies Record<ScheduledChannelAgentRunErrorCode, string>;

const eventOutcome = { succeeded: "Succeeded", failed: "Failed", blocked: "Blocked" } as const;

function duration(milliseconds: number): string {
  const elapsed = Math.max(0, milliseconds);
  if (elapsed < 1000) return `${Math.round(elapsed)} ms`;
  if (elapsed < 60_000) return `${Math.floor(elapsed / 100) / 10} s`;
  const seconds = Math.floor(elapsed / 1000);
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

function eventText(event: ScheduledChannelAgentRunEvent) {
  const label = event.type === "model_started" || event.type === "model_finished"
    ? event.turn === undefined ? "Model request" : `Model turn ${event.turn}`
    : event.tool ?? "Tool";
  return `${label} ${event.type.endsWith("_started") ? "started" : "finished"}`;
}

function RunDetails({ run, trace, error, now, onRetry }: {
  run: ScheduledChannelAgentRun;
  trace?: ScheduledChannelAgentRunTrace;
  error?: string;
  now: number;
  onRetry: () => void;
}) {
  const { dateTime } = useTimeFormatters();
  const id = useId();
  const started = Date.parse(run.startedAt);
  const elapsed = run.finishedAt ? Date.parse(run.finishedAt) - started : now - started;
  return <section className="scheduled-run-details" aria-labelledby={id}>
    <h3 id={id}>Run details</h3>
    <dl className="scheduled-run-metadata">
      <dt>Status</dt><dd>{runStatus[run.status]}</dd>
      <dt>Scheduled for</dt><dd><time dateTime={run.scheduledFor}>{dateTime.format(new Date(run.scheduledFor))}</time></dd>
      <dt>Started</dt><dd><time dateTime={run.startedAt}>{dateTime.format(new Date(run.startedAt))}</time></dd>
      <dt>Elapsed</dt><dd>{duration(elapsed)}</dd>
      <dt>Model</dt><dd>{aiProviderLabels[run.provider]} · <code>{run.model}</code></dd>
      <dt>Budget</dt><dd>{run.turns} of {run.maxTurns} turns · {duration(run.timeoutMs)} limit</dd>
    </dl>
    {run.error && <div className="scheduled-run-error">
      <strong>{runError[run.error.code]}</strong>
      <p>{run.error.message}</p>
    </div>}
    {run.messageId && <a className="gate-link" href={chatPath({ kind: "messages", id: run.messageId })}
      target="_blank" rel="noopener noreferrer" aria-label="Open posted message in a new tab">Open posted message</a>}
    <h4 id={`${id}-timeline`}>Timeline</h4>
    <div key={run.id} className="scheduled-run-timeline-panel" role="region" aria-labelledby={`${id}-timeline`} tabIndex={0}>
      {error && <div className="scheduled-run-read-error">
        <p className="form-error" role="alert">{error}</p>
        <button type="button" className="text-button" onClick={onRetry}>Try again</button>
      </div>}
      {trace?.events.length ? <ol className="scheduled-run-timeline">
        {trace.events.map((event) => <li key={event.id}>
          <time dateTime={event.at}>+{duration(Date.parse(event.at) - started)}</time>
          <div>
            <strong>{eventText(event)}</strong>
            {(event.durationMs !== undefined || event.outcome) && <small>
              {[event.outcome && eventOutcome[event.outcome], event.durationMs !== undefined && duration(event.durationMs)].filter(Boolean).join(" · ")}
            </small>}
          </div>
        </li>)}
      </ol> : !error && <p className="input-hint" role="status">{!trace ? "Loading timeline…" : run.status === "running"
        ? "Waiting for run activity…" : "No activity recorded."}</p>}
    </div>
  </section>;
}

export function ScheduledChannelAgentRuns({ agentId, channelId, channelLabel, onSessionExpired, onClose }: {
  agentId: string;
  channelId: string;
  channelLabel: string;
  onSessionExpired: () => void;
  onClose: () => void;
}) {
  const { dateTime } = useTimeFormatters();
  const historyTitle = useId();
  const [runs, setRuns] = useState<ScheduledChannelAgentRun[]>();
  const [selectedId, setSelectedId] = useState<string>();
  const [trace, setTrace] = useState<ScheduledChannelAgentRunTrace>();
  const [historyError, setHistoryError] = useState("");
  const [traceError, setTraceError] = useState<{ runId: string; message: string }>();
  const [attempt, setAttempt] = useState(0);
  const [now, setNow] = useState(Date.now);
  const retry = () => setAttempt((previous) => previous + 1);

  useEffect(() => {
    const lifetime = new AbortController();
    let timer: number | undefined;
    let loading = false;
    let lastTrace: ScheduledChannelAgentRunTrace | undefined;

    function accessEnded(cause: unknown) {
      if (!(cause instanceof ApiError) || ![401, 403].includes(cause.status)) return false;
      setRuns(undefined);
      setTrace(undefined);
      setHistoryError("Scheduled runs are unavailable.");
      lifetime.abort();
      if (cause.status === 401) onSessionExpired();
      return true;
    }

    async function refresh() {
      if (lifetime.signal.aborted || document.hidden || loading) return;
      window.clearTimeout(timer);
      loading = true;
      let delay = 8_000;
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8_000)]);
        const { runs } = await api.scheduledChannelAgentRuns(agentId, channelId, signal);
        if (lifetime.signal.aborted) return;
        setRuns(runs);
        setHistoryError("");
        setNow(Date.now());
        if (runs.some(({ status }) => status === "running")) delay = 2_000;
        const run = runs.find(({ id }) => id === selectedId) ?? runs[0];
        if (!run || lastTrace?.run.id === run.id && lastTrace.run.status === run.status && run.status !== "running") return;
        try {
          const next = await api.scheduledChannelAgentRunTrace(agentId, channelId, run.id, signal);
          if (lifetime.signal.aborted) return;
          lastTrace = next;
          setTrace(next);
          setTraceError(undefined);
          setRuns((previous) => previous?.map((row) => row.id === next.run.id ? next.run : row));
          setNow(Date.now());
        } catch (cause) {
          if (!lifetime.signal.aborted && !accessEnded(cause)) {
            setTraceError({ runId: run.id, message: messageForError(cause, "Could not load the timeline.") });
          }
        }
      } catch (cause) {
        if (lifetime.signal.aborted || accessEnded(cause)) return;
        if (cause instanceof ApiError && cause.status === 404) {
          setRuns(undefined);
          setTrace(undefined);
          lifetime.abort();
        }
        setHistoryError(messageForError(cause, "Could not load scheduled runs."));
      } finally {
        loading = false;
        if (!lifetime.signal.aborted && !document.hidden) timer = window.setTimeout(() => void refresh(), delay);
      }
    }

    function visibilityChanged() {
      if (document.hidden) window.clearTimeout(timer);
      else void refresh();
    }

    document.addEventListener("visibilitychange", visibilityChanged);
    window.addEventListener("online", visibilityChanged);
    void refresh();
    return () => {
      lifetime.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibilityChanged);
      window.removeEventListener("online", visibilityChanged);
    };
  }, [agentId, channelId, selectedId, attempt, onSessionExpired]);

  const selected = runs?.find(({ id }) => id === selectedId) ?? runs?.[0];
  const selectedTrace = trace?.run.id === selected?.id ? trace : undefined;
  return <ChannelWorkflowDialog title="Scheduled runs" channelName={channelLabel.replace(/^#/, "")} wide
    className="scheduled-runs-dialog" onClose={onClose}>
    {historyError && <div className="scheduled-run-read-error">
      <p className="form-error" role="alert">{historyError}</p>
      <button type="button" className="text-button" onClick={retry}>Try again</button>
    </div>}
    {!runs?.length && !historyError && <p className="input-hint" role="status">{runs ? "No scheduled runs yet." : "Loading scheduled runs…"}</p>}
    {selected && <div className="scheduled-agent-runs">
      <section className="scheduled-run-history" aria-labelledby={historyTitle}>
        <h3 id={historyTitle}>History</h3>
        <ol className="scheduled-run-list">
          {runs?.map((run) => <li key={run.id}>
            <button type="button" aria-pressed={run.id === selected.id} onClick={() => setSelectedId(run.id)}>
              <time dateTime={run.scheduledFor}>{dateTime.format(new Date(run.scheduledFor))}</time>
              <small>{runStatus[run.status]}</small>
            </button>
          </li>)}
        </ol>
      </section>
      <RunDetails run={selected} trace={selectedTrace} error={traceError?.runId === selected.id ? traceError.message : undefined}
        now={now} onRetry={retry} />
    </div>}
  </ChannelWorkflowDialog>;
}
