import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import type {
  ScheduledChannelAgentPageReadReason, ScheduledChannelAgentRun, ScheduledChannelAgentRunErrorCode, ScheduledChannelAgentRunEvent,
  ScheduledChannelAgentRunTrace,
} from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { ChannelWorkflowDialog } from "./channel-workflow-dialog";
import { chatPath } from "./chat-navigation";
import { useTimeFormatters } from "./time-format";
import { aiProviderLabels } from "./workspace-ai-providers";
import "./scheduled-channel-agent-runs.css";

const AgentMarkdown = lazy(() => import("./agent-markdown"));

const runStatus = {
  queued: "Queued", running: "Running", succeeded: "Completed", failed: "Failed", interrupted: "Interrupted",
} satisfies Record<ScheduledChannelAgentRun["status"], string>;

const triggerLabel = { schedule: "Scheduled", test: "Test run" } as const;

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

const pageReadReason = {
  invalid_url: "The address must be a public HTTPS URL.",
  link_not_allowed: "This URL wasn’t among the links the agent could follow in this run.",
  fetch_failed: "The page fetch returned an error.",
} satisfies Record<ScheduledChannelAgentPageReadReason, string>;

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

function runIsActive(run: ScheduledChannelAgentRun) {
  return run.status === "queued" || run.status === "running";
}

function RunDetails({ run, trace, error, now, onRetry, publishingRunId, publishError, onPublish }: {
  run: ScheduledChannelAgentRun;
  trace?: ScheduledChannelAgentRunTrace;
  error?: string;
  now: number;
  onRetry: () => void;
  publishingRunId?: string;
  publishError?: string;
  onPublish: () => void;
}) {
  const { dateTime } = useTimeFormatters();
  const id = useId();
  const [selectedView, setSelectedView] = useState<"timeline" | "preview">();
  const preview = run.trigger === "test" && !run.publishedAt ? trace?.preview : undefined;
  const showsPreview = Boolean(preview && selectedView !== "timeline");
  const startedAt = run.status === "queued" ? undefined : run.startedAt;
  const started = Date.parse(startedAt ?? run.scheduledFor);
  const elapsed = (run.finishedAt ? Date.parse(run.finishedAt) : now) - started;
  return <section className="scheduled-run-details" aria-labelledby={id}>
    <h3 id={id}>Run details</h3>
    <dl className="scheduled-run-metadata">
      <dt>Status</dt><dd>{runStatus[run.status]}</dd>
      <dt>Trigger</dt><dd>{triggerLabel[run.trigger]}</dd>
      <dt>{run.trigger === "test" ? "Requested" : "Scheduled for"}</dt>
      <dd><time dateTime={run.scheduledFor}>{dateTime.format(new Date(run.scheduledFor))}</time></dd>
      {startedAt && <>
        <dt>Started</dt><dd><time dateTime={startedAt}>{dateTime.format(new Date(startedAt))}</time></dd>
        <dt>Elapsed</dt><dd>{duration(elapsed)}</dd>
      </>}
      <dt>Model</dt><dd>{aiProviderLabels[run.provider]} · <code>{run.model}</code></dd>
      <dt>Budget</dt><dd>{run.turns} of {run.maxTurns} turns · {duration(run.timeoutMs)} limit</dd>
      {run.publishedAt && <><dt>Published</dt><dd><time dateTime={run.publishedAt}>{dateTime.format(new Date(run.publishedAt))}</time></dd></>}
    </dl>
    {run.error && <div className="scheduled-run-error">
      <strong>{runError[run.error.code]}</strong>
      <p>{run.error.message}</p>
    </div>}
    {run.messageId && <a className="gate-link" href={chatPath({ kind: "messages", id: run.messageId })}
      target="_blank" rel="noopener noreferrer" aria-label="Open posted message in a new tab">Open posted message</a>}
    {preview ? <div className="scheduled-run-views" role="group" aria-label="Run view">
      <button type="button" className="text-button" aria-pressed={showsPreview} onClick={() => setSelectedView("preview")}>Private preview</button>
      <button type="button" className="text-button" aria-pressed={!showsPreview} onClick={() => setSelectedView("timeline")}>Timeline</button>
    </div> : <h4 id={`${id}-timeline`}>Timeline</h4>}
    <div key={showsPreview ? "preview" : "timeline"} className="scheduled-run-timeline-panel" role="region"
      aria-label={preview ? showsPreview ? "Private preview" : "Timeline" : undefined}
      aria-labelledby={preview ? undefined : `${id}-timeline`} tabIndex={0}>
      {error && <div className="scheduled-run-read-error">
        <p className="form-error" role="alert">{error}</p>
        <button type="button" className="text-button" onClick={onRetry}>Try again</button>
      </div>}
      {showsPreview && preview ? <div className="scheduled-run-preview">
        <Suspense fallback={<p className="input-hint" role="status">Loading preview…</p>}>
          <AgentMarkdown body={preview.body} />
        </Suspense>
      </div> : trace?.events.length ? <ol className="scheduled-run-timeline">
        {trace.events.map((event) => <li key={event.id}>
          <time dateTime={event.at}>+{duration(Date.parse(event.at) - started)}</time>
          <div>
            <strong>{eventText(event)}</strong>
            {(event.durationMs !== undefined || event.outcome) && <small>
              {[event.outcome && eventOutcome[event.outcome], event.durationMs !== undefined && duration(event.durationMs)].filter(Boolean).join(" · ")}
            </small>}
            {event.page?.url && <code className="scheduled-run-page-url" dir="ltr">{event.page.url}</code>}
            {event.page?.reason && <small>{pageReadReason[event.page.reason]}</small>}
          </div>
        </li>)}
      </ol> : !error && <p className="input-hint" role="status">{run.status === "queued" ? "Waiting to start…"
        : !trace ? "Loading timeline…" : run.status === "running" ? "Waiting for run activity…" : "No activity recorded."}</p>}
    </div>
    {preview && <div className="scheduled-run-publish">
      {publishError && <p className="form-error" role="alert">{publishError}</p>}
      {preview.canPublish ? <button type="button" className="primary" disabled={publishingRunId !== undefined}
        onClick={onPublish}>{publishingRunId === run.id ? "Publishing…" : "Publish to channel"}</button>
        : <p className="input-hint">Enable the agent in this channel to publish the preview.</p>}
    </div>}
  </section>;
}

export function ScheduledChannelAgentRuns({ agentId, channelId, channelLabel, initialRun, onSessionExpired, onClose }: {
  agentId: string;
  channelId: string;
  channelLabel: string;
  initialRun?: ScheduledChannelAgentRun;
  onSessionExpired: () => void;
  onClose: () => void;
}) {
  const { dateTime } = useTimeFormatters();
  const historyTitle = useId();
  const [runs, setRuns] = useState<ScheduledChannelAgentRun[] | undefined>(initialRun ? [initialRun] : undefined);
  const [selectedId, setSelectedId] = useState(initialRun?.id);
  const [trace, setTrace] = useState<ScheduledChannelAgentRunTrace>();
  const [historyError, setHistoryError] = useState("");
  const [traceError, setTraceError] = useState<{ runId: string; message: string }>();
  const [attempt, setAttempt] = useState(0);
  const [now, setNow] = useState(Date.now);
  const publishing = useRef<AbortController>(null);
  const publishRevision = useRef(0);
  const [publishingRunId, setPublishingRunId] = useState<string>();
  const [publishError, setPublishError] = useState<{ runId: string; message: string }>();
  const retry = () => setAttempt((previous) => previous + 1);

  useEffect(() => () => publishing.current?.abort(), []);

  async function publish(runId: string) {
    if (publishing.current) return;
    const controller = new AbortController();
    publishing.current = controller;
    setPublishingRunId(runId);
    setPublishError(undefined);
    try {
      const { run } = await api.publishChannelAgentTestRun(agentId, channelId, runId,
        AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]));
      if (controller.signal.aborted) return;
      publishRevision.current += 1;
      setRuns((previous) => previous?.map((row) => row.id === run.id ? run : row));
      setTrace((previous) => previous?.run.id === run.id ? { run, events: previous.events } : previous);
      retry();
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setPublishError({ runId, message: messageForError(cause, "Could not publish the test run. Try again.") });
    } finally {
      publishing.current = null;
      if (!controller.signal.aborted) setPublishingRunId(undefined);
    }
  }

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
      const revision = publishRevision.current;
      const obsolete = () => lifetime.signal.aborted || publishRevision.current !== revision;
      let delay = 8_000;
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8_000)]);
        const { runs } = await api.scheduledChannelAgentRuns(agentId, channelId, signal);
        if (obsolete()) return;
        setRuns(runs);
        setHistoryError("");
        setNow(Date.now());
        if (runs.some(runIsActive)) delay = 2_000;
        const run = runs.find(({ id }) => id === selectedId) ?? runs[0];
        if (!run || lastTrace?.run.id === run.id && lastTrace.run.status === run.status
          && lastTrace.run.messageId === run.messageId && lastTrace.run.publishedAt === run.publishedAt
          && !runIsActive(run) && !lastTrace.preview) return;
        try {
          const next = await api.scheduledChannelAgentRunTrace(agentId, channelId, run.id, signal);
          if (obsolete()) return;
          lastTrace = next;
          setTrace(next);
          setTraceError(undefined);
          setRuns((previous) => previous?.map((row) => row.id === next.run.id ? next.run : row));
          setNow(Date.now());
        } catch (cause) {
          if (!obsolete() && !accessEnded(cause)) {
            setTraceError({ runId: run.id, message: messageForError(cause, "Could not load the timeline.") });
          }
        }
      } catch (cause) {
        if (obsolete() || accessEnded(cause)) return;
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
    className="scheduled-runs-dialog" busy={publishingRunId !== undefined} onClose={onClose}>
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
              <small>{triggerLabel[run.trigger]} · {run.publishedAt ? "Published" : runStatus[run.status]}</small>
            </button>
          </li>)}
        </ol>
      </section>
      <RunDetails key={selected.id} run={selected} trace={selectedTrace} error={traceError?.runId === selected.id ? traceError.message : undefined}
        now={now} onRetry={retry} publishingRunId={publishingRunId}
        publishError={publishError?.runId === selected.id ? publishError.message : undefined}
        onPublish={() => void publish(selected.id)} />
    </div>}
  </ChannelWorkflowDialog>;
}
