import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { personalAgentQuestionLimit } from "@eldstad/protocol";
import type { PersonalAgentTask, PersonalAgentTaskInput } from "@eldstad/protocol";
import { api, ApiError, messageForError } from "./api";
import { ChatIcon } from "./chat-icons";
import { hourCycleOptions, type TimeFormat } from "./clock-format";
import { choosePersonalTaskSource, type PersonalAgentTaskChannel } from "./personal-agent-task-draft";
import { OptionPicker } from "./search-channel-picker";
import { useTimeFormat } from "./time-format";
import "./personal-agent-tasks.css";

export type TaskPaneEntry = { view: "list"; taskId?: string } | { view: "proposal"; proposal: PersonalAgentTaskInput };

const recurrences = [
  { id: "weekdays", label: "Weekdays" },
  { id: "daily", label: "Every day" },
  { id: "weekly", label: "Every week" },
  { id: "once", label: "Once" },
  { id: "manual", label: "On demand" },
] as const;
const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const weekdays = days.map((label, index) => ({ id: String(index), label }));
const timeZones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
const morningFollowUp = {
  name: "Morning follow-up",
  instructions: "Summarize the recent discussions that need my attention. List follow-ups, cite the source threads, and suggest a short reply for anything I should respond to. Keep the result in my private Agent chat.",
};

export function defaultTaskTimeZone() {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function when(instant: string, timeZone: string, timeFormat: TimeFormat) {
  return new Intl.DateTimeFormat(undefined, { timeZone, weekday: "short", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", timeZoneName: "short", ...hourCycleOptions(timeFormat) }).format(new Date(instant));
}

function cadence(task: PersonalAgentTask, wallClockTime: Intl.DateTimeFormat) {
  if (task.recurrence === "manual") return "On demand";
  if (task.recurrence === "once") return "One time";
  const label = task.recurrence === "weekly" ? `Every ${days[task.weekday ?? 1]}`
    : recurrences.find(({ id }) => id === task.recurrence)?.label;
  // A recurring task stores its wall-clock time already. Format those hours without a zone conversion.
  const time = wallClockTime.format(new Date(`1970-01-01T${task.time}:00Z`));
  return `${label} at ${time} · ${task.timeZone}`;
}

function isSessionExpired(error: unknown, onSessionExpired: () => void) {
  if (!(error instanceof ApiError) || error.status !== 401) return false;
  onSessionExpired();
  return true;
}

function TaskEditor({ initial, task, proposal, channels, pending, onCancel, onSave, onSessionExpired }: {
  initial: PersonalAgentTaskInput;
  task?: PersonalAgentTask;
  proposal: boolean;
  channels: PersonalAgentTaskChannel[];
  pending: boolean;
  onCancel: () => void;
  onSave: (value: PersonalAgentTaskInput, idempotencyKey: string) => void;
  onSessionExpired: () => void;
}) {
  const timeFormat = useTimeFormat();
  const id = useId();
  const [value, setValue] = useState(initial);
  const [next, setNext] = useState<{ key: string; instant: string | null; error?: string }>();
  const [retry, setRetry] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const formHeading = useRef<HTMLHeadingElement>(null);
  const attempt = useRef<{ key: string; id: string }>(undefined);
  const recurrence = value.recurrence;
  const onDemand = recurrence === "manual";
  const date = recurrence === "once" ? value.date : undefined;
  const weekday = recurrence === "weekly" ? value.weekday ?? 1 : undefined;
  const { time, timeZone } = value;
  const previewKey = JSON.stringify([recurrence, time, timeZone, date, weekday, retry]);
  const preview = next?.key === previewKey ? next : undefined;
  const canPreview = !onDemand && Boolean(time && timeZone.trim() && (recurrence !== "once" || date));

  useLayoutEffect(() => {
    (proposal || task ? formHeading : field).current?.focus({ preventScroll: true });
  }, [proposal, task]);

  useEffect(() => {
    if (!canPreview) return;
    const controller = new AbortController();
    const delay = window.setTimeout(() => {
      void api.previewPersonalAgentTask({ recurrence, time, timeZone: timeZone.trim(), date, weekday }, controller.signal)
        .then(({ nextRunAt }) => {
          if (!controller.signal.aborted) setNext({ key: previewKey, instant: nextRunAt });
        }, (cause: unknown) => {
          if (!controller.signal.aborted && !isSessionExpired(cause, onSessionExpired)) {
            setNext({ key: previewKey, instant: null, error: messageForError(cause, "Could not check this schedule.") });
          }
        });
    }, 250);
    return () => { window.clearTimeout(delay); controller.abort(); };
  }, [canPreview, recurrence, time, timeZone, date, weekday, previewKey, onSessionExpired]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid || pending) return;
    const input = { name: value.name.trim(), instructions: value.instructions.trim(), recurrence,
      time: onDemand ? "09:00" : time, timeZone: onDemand ? defaultTaskTimeZone() : timeZone.trim(),
      date, weekday, channelId: value.channelId, notify: value.notify };
    const key = JSON.stringify(input);
    if (attempt.current?.key !== key) attempt.current = { key, id: crypto.randomUUID() };
    onSave(input, attempt.current.id);
  }

  const options = [
    { id: "", label: "Any local conversation I can read" },
    ...channels.map(({ id, name }) => ({ id, label: `#${name}` })),
  ];
  const missingChannel = value.channelId && !channels.some(({ id }) => id === value.channelId);
  if (missingChannel && value.channelId) options.push({ id: value.channelId,
    label: value.channelId === choosePersonalTaskSource ? "Select message sources" : "Unavailable channel" });
  const valid = Boolean((onDemand || preview?.instant) && !missingChannel && value.name.trim() && value.instructions.trim());

  return <form className="channel-form personal-task-editor" onSubmit={submit}>
    <h2 ref={formHeading} tabIndex={-1}>{task ? "Edit workflow" : proposal ? "Review schedule" : "New workflow"}</h2>
    <label htmlFor={id + "-name"}>Workflow name</label>
    <input id={id + "-name"} ref={field} value={value.name} maxLength={60} required disabled={pending}
      onChange={(event) => setValue({ ...value, name: event.currentTarget.value })} />
    <label htmlFor={id + "-instructions"}>Instructions</label>
    <textarea id={id + "-instructions"} rows={3} value={value.instructions} maxLength={personalAgentQuestionLimit}
      required disabled={pending} placeholder="Summarize new posts and flag anything I should follow up on."
      onChange={(event) => setValue({ ...value, instructions: event.currentTarget.value })} />
    <div className="personal-task-when">
      <OptionPicker label="When to run" value={recurrence} options={recurrences} disabled={pending} stacked
        onChange={(next) => setValue({ ...value, recurrence: next })} />
      {recurrence === "weekly" && <OptionPicker label="Day" value={String(weekday)} options={weekdays} disabled={pending} stacked
        onChange={(next) => setValue({ ...value, weekday: Number(next) })} />}
      {recurrence === "once" && <div className="personal-task-field">
        <label htmlFor={id + "-date"}>Date</label>
        <input id={id + "-date"} type="date" value={date ?? ""} required disabled={pending}
          onChange={(event) => setValue({ ...value, date: event.currentTarget.value })} />
      </div>}
      {!onDemand && <div className="personal-task-field">
        <label htmlFor={id + "-time"}>Time</label>
        <input id={id + "-time"} type="time" value={time} required disabled={pending}
          onChange={(event) => setValue({ ...value, time: event.currentTarget.value })} />
      </div>}
    </div>
    {!onDemand && <>
      <label htmlFor={id + "-zone"}>Time zone</label>
      <input id={id + "-zone"} list={id + "-zones"} value={timeZone} maxLength={80} required disabled={pending}
        spellCheck={false} autoComplete="off" onChange={(event) => setValue({ ...value, timeZone: event.currentTarget.value })} />
      <datalist id={id + "-zones"}>
        <option value="UTC" />
        {timeZones.map((zone) => <option value={zone} key={zone} />)}
      </datalist>
    </>}
    <OptionPicker label="Message sources" value={value.channelId ?? ""} options={options} disabled={pending} stacked
      onChange={(channelId) => setValue({ ...value, channelId: channelId || undefined })} />
    {missingChannel && <p className="form-error" role="alert">Choose which conversations this task can use.</p>}
    <label className="personal-task-check"><input type="checkbox" checked={value.notify} disabled={pending}
      onChange={(event) => setValue({ ...value, notify: event.currentTarget.checked })} />
      Show completed runs in Activity
    </label>
    <div className="personal-task-next">
      <ChatIcon name="clock" />
      <div>
        <p role="status">{onDemand ? "Starts when you choose Run now." : preview?.instant ? <><strong>{task?.paused ? "Next run after resuming" : "Next run"}</strong>
          {" · "}<time dateTime={preview.instant}>{when(preview.instant, timeZone.trim(), timeFormat)}</time></>
          : preview?.error ?? (!canPreview || preview ? "Choose a future date and time." : "Checking next run…")}</p>
        {preview?.error && <button type="button" className="text-button" onClick={() => setRetry((current) => current + 1)}>Try again</button>}
        <p className="personal-agent-status">Delivers to your Agent chat.</p>
      </div>
    </div>
    <div className="personal-task-actions">
      <button type="button" className="secondary" disabled={pending} onClick={onCancel}>Cancel</button>
      <button type="submit" className="primary" disabled={!valid || pending}>
        {pending ? "Saving…" : task ? "Save changes" : "Save workflow"}
      </button>
    </div>
  </form>;
}

const stateLabels = {
  queued: "Queued", running: "Running", waiting_approval: "Awaiting approval", succeeded: "Completed", failed: "Failed", cancelled: "Stopped",
};

export function PersonalAgentTasks({ entry, channels, available, onClose, onSaved, onOpenRun, onSessionExpired }: {
  entry: TaskPaneEntry;
  channels: PersonalAgentTaskChannel[];
  available: boolean;
  onClose: () => void;
  onSaved: (task: PersonalAgentTask) => void;
  onOpenRun: (runId: string) => void;
  onSessionExpired: () => void;
}) {
  const timeFormat = useTimeFormat();
  const wallClockTime = useMemo(() => new Intl.DateTimeFormat(undefined, {
    timeZone: "UTC", hour: "2-digit", minute: "2-digit", ...hourCycleOptions(timeFormat),
  }), [timeFormat]);
  const [tasks, setTasks] = useState<PersonalAgentTask[]>();
  const [revision, setRevision] = useState(0);
  const [editor, setEditor] = useState<PersonalAgentTask | "new" | "sample" | "proposal" | undefined>(
    entry.view === "proposal" ? "proposal" : undefined,
  );
  const [removing, setRemoving] = useState<string>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const lifetime = useRef<AbortController>(null);
  const busy = useRef(false);
  const runKeys = useRef(new Map<string, string>());
  const heading = useRef<HTMLHeadingElement>(null);
  const target = useRef<HTMLHeadingElement>(null);
  const confirmCancel = useRef<HTMLButtonElement>(null);
  const removeOpener = useRef<HTMLButtonElement>(null);
  const focusedTarget = useRef(false);
  const targetId = entry.view === "list" ? entry.taskId : undefined;
  const targetExists = Boolean(tasks?.some(({ id }) => id === targetId));

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (pending || editor) return;
    const controller = new AbortController();
    let timer: number | undefined;
    async function load() {
      try {
        const { tasks } = await api.personalAgentTasks(controller.signal);
        if (!controller.signal.aborted && !busy.current) {
          setTasks(tasks);
          setLoadError("");
        }
      } catch (cause) {
        if (!controller.signal.aborted && !isSessionExpired(cause, onSessionExpired)) {
          setLoadError(messageForError(cause, "Could not load workflows."));
        }
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(() => void load(), 12_000);
      }
    }
    void load();
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [pending, revision, editor, onSessionExpired]);

  useLayoutEffect(() => {
    if (editor) return;
    if (target.current && !focusedTarget.current) {
      focusedTarget.current = true;
      target.current.focus();
    } else if (!targetId || tasks && !targetExists) heading.current?.focus({ preventScroll: true });
  }, [editor, targetId, targetExists, Boolean(tasks)]);

  useLayoutEffect(() => { if (removing) confirmCancel.current?.focus({ preventScroll: true }); }, [removing]);

  async function mutate<T>(execute: (signal: AbortSignal) => Promise<T>, complete: (result: T) => void) {
    const signal = lifetime.current?.signal;
    if (!signal || busy.current) return;
    setError("");
    busy.current = true;
    setPending(true);
    try {
      const result = await execute(signal);
      if (!signal.aborted) complete(result);
    } catch (cause) {
      if (!signal.aborted && !isSessionExpired(cause, onSessionExpired)) {
        setError(messageForError(cause, "Could not update this workflow. Try again."));
      }
    } finally {
      busy.current = false;
      if (!signal.aborted) setPending(false);
    }
  }

  function updateTask(task: PersonalAgentTask) {
    setTasks((current) => current?.some(({ id }) => id === task.id)
      ? current.map((saved) => saved.id === task.id ? task : saved)
      : [...(current ?? []), task]);
  }

  function runNow(task: PersonalAgentTask) {
    const key = runKeys.current.get(task.id) ?? crypto.randomUUID();
    runKeys.current.set(task.id, key);
    void mutate((signal) => api.runPersonalAgentTask(task.id, key, signal), ({ task, run }) => {
      runKeys.current.delete(task.id);
      updateTask(task);
      onOpenRun(run.id);
    });
  }

  const editing = typeof editor === "object" ? editor : undefined;
  const initial = editing ?? (entry.view === "proposal" ? entry.proposal : {
    ...(editor === "sample" ? morningFollowUp : { name: "", instructions: "" }),
    recurrence: "weekdays", time: "09:00", timeZone: defaultTaskTimeZone(), notify: true,
  } satisfies PersonalAgentTaskInput);

  return <section className="timeline personal-task-pane" aria-label="Personal workflows">
    <div className="personal-task-content">
      {error && <p className="form-error personal-task-error" role="alert">{error}</p>}
      {editor ? <TaskEditor initial={initial} task={editing} proposal={editor === "proposal"} channels={channels}
        pending={pending} onSessionExpired={onSessionExpired} onCancel={() => {
          setError("");
          if (entry.view === "proposal") onClose();
          else setEditor(undefined);
        }} onSave={(input, key) => void mutate(
          (signal) => editing ? api.updatePersonalAgentTask(editing.id, input, signal)
            : api.createPersonalAgentTask({ ...input, idempotencyKey: key }, signal),
          ({ task }) => {
            updateTask(task);
            if (entry.view === "proposal") onSaved(task);
            else setEditor(undefined);
          },
        )} /> : <>
        <div className="personal-task-list-header">
          <div><h2 tabIndex={-1} ref={heading}>Workflows</h2>
            <p className="personal-agent-status">Results arrive in your private Agent chat.</p></div>
          <button type="button" className="primary" disabled={!available || pending || !tasks}
            onClick={() => { setEditor("new"); setRemoving(undefined); setError(""); }}><ChatIcon name="plus" />New workflow</button>
        </div>
        {loadError && <p className="form-error" role="alert">{loadError}{" "}
          <button type="button" className="text-button" onClick={() => setRevision((current) => current + 1)}>Try again</button></p>}
        {!tasks && !loadError && <p className="personal-agent-status" role="status">Loading workflows…</p>}
        {tasks && targetId && !tasks.some(({ id }) => id === targetId) && <p className="personal-agent-status">This workflow was removed.</p>}
        {tasks && available && <div className="personal-task-row personal-task-template">
          <div className="personal-task-description"><h3>{morningFollowUp.name}</h3>
            <p className="personal-agent-status">Get a private digest and suggested replies on weekday mornings.</p></div>
          <div className="personal-task-actions">
            <button type="button" className="secondary" disabled={pending} onClick={() => {
              setEditor("sample"); setRemoving(undefined); setError("");
            }}>Use template</button>
          </div>
        </div>}
        {tasks?.length === 0 && !available && <p className="personal-task-empty">No workflows yet.</p>}
        {tasks?.map((task) => {
          const channel = channels.find(({ id }) => id === task.channelId);
          const source = channel ? `#${channel.name}` : task.channelId ? "Unavailable channel" : "All readable local conversations";
          const last = task.lastRun;
          const running = last?.status === "queued" || last?.status === "running" || last?.status === "waiting_approval";
          const confirm = removing === task.id;
          return <article className="personal-task-row" key={task.id}>
            <div className="personal-task-description">
              <h3 tabIndex={task.id === targetId ? -1 : undefined} ref={task.id === targetId ? target : undefined}>{task.name}</h3>
              <p className="personal-agent-status">{cadence(task, wallClockTime)} · {source}</p>
              {task.recurrence !== "manual" && <p>{task.paused ? "Paused" : task.nextRunAt ? <>Next run · <time dateTime={task.nextRunAt}>{when(task.nextRunAt, task.timeZone, timeFormat)}</time></>
                : "No upcoming runs"}</p>}
              {last && <div className="personal-task-result">
                <span className="personal-agent-status">Last run · {stateLabels[last.status]}</span>
                <button type="button" className="text-button" onClick={() => onOpenRun(last.id)}>
                  {last.status === "waiting_approval" ? "Open approval" : "View result"}
                </button>
              </div>}
            </div>
            <div className="personal-task-actions" hidden={confirm}>
              <button type="button" className="secondary" disabled={pending || !available || running}
                aria-label={`Run ${task.name} now`} onClick={() => runNow(task)}>Run now</button>
              <button type="button" className="secondary" disabled={pending || !available}
                aria-label={`Edit ${task.name}`} onClick={() => { setEditor(task); setRemoving(undefined); setError(""); }}>Edit</button>
              {(task.paused || task.nextRunAt) && <button type="button" className="secondary" disabled={pending || (task.paused && !available)}
                aria-label={`${task.paused ? "Resume" : "Pause"} ${task.name}`} onClick={() => void mutate(
                  (signal) => api.pausePersonalAgentTask(task.id, !task.paused, signal), ({ task }) => updateTask(task),
                )}>{task.paused ? "Resume" : "Pause"}</button>}
              <button type="button" className="secondary" disabled={pending}
                aria-label={`Remove ${task.name}`} ref={confirm ? removeOpener : undefined} onClick={() => {
                  setRemoving(task.id); setError("");
                }}>Remove</button>
            </div>
            {confirm && <div className="personal-task-remove">
              <p>Remove <strong>{task.name}</strong>? Past results stay in your chat.</p>
              <div className="personal-task-actions">
                <button type="button" ref={confirmCancel} className="secondary" disabled={pending} onClick={() => {
                  const opener = removeOpener.current;
                  setRemoving(undefined);
                  requestAnimationFrame(() => opener?.focus({ preventScroll: true }));
                }}>Cancel</button>
                <button type="button" className="secondary member-revoke" disabled={pending} onClick={() => void mutate(
                  (signal) => api.deletePersonalAgentTask(task.id, signal),
                  () => {
                    setTasks((current) => current?.filter(({ id }) => id !== task.id));
                    setRemoving(undefined);
                    heading.current?.focus({ preventScroll: true });
                  },
                )}>{pending ? "Removing…" : "Remove workflow"}</button>
              </div>
            </div>}
          </article>;
        })}
      </>}
    </div>
  </section>;
}
