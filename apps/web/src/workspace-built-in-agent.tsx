import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { createPortal } from "react-dom";
import type {
  AiProviderKind, BuiltInAgentConfig, BuiltInAgentConfigInput, BuiltInAgentListenEvent, BuiltInAgentListenSubscription, BuiltInAgentRunLimits, BuiltInAgentSettings,
  ChannelAgentSchedule, ChannelAgentScheduleInput, ScheduledChannelAgentRun,
} from "@eldstad/protocol";
import {
  builtInAgentListenEvents, builtInAgentRunDefaults, builtInAgentRunLimitBounds, maxBuiltInAgentChannels, maxBuiltInAgentInstructionsLength,
  maxChannelAgentSchedulePromptLength,
} from "@eldstad/protocol";
import { AgentChannelPicker } from "./agent-channel-picker";
import { api, ApiError, messageForError } from "./api";
import { Avatar } from "./avatar";
import { ChatIcon } from "./chat-icons";
import { hourCycleOptions } from "./clock-format";
import { AgentConnectorFields, connectorDrafts, connectorDraftState, type ConnectorDraft } from "./mcp-connector-editor";
import { avatarTypes, AvatarPreparationError, prepareAvatar } from "./prepare-avatar";
import { ProviderModelPicker } from "./provider-model-picker";
import { isScheduleTime, ScheduleTimeField } from "./schedule-time-field";
import { ScheduledChannelAgentRuns } from "./scheduled-channel-agent-runs";
import { OptionPicker } from "./search-channel-picker";
import { useTimeFormat } from "./time-format";
import { aiProviderLabels } from "./workspace-ai-providers";

type Provider = BuiltInAgentConfigInput["provider"];
const agentName = /^[a-z0-9](?:[a-z0-9\x2d]{0,38}[a-z0-9])?$/;
const listenEventLabels: Record<BuiltInAgentListenEvent, string> = {
  channel_message: "New posts",
  thread_reply: "Thread replies",
  member_join: "Member joins",
  reaction: "Reactions",
  message_edit: "Message edits",
};
const scheduleRecurrences = [
  { id: "daily", label: "Every day" },
  { id: "weekdays", label: "Weekdays" },
  { id: "weekly", label: "Every week" },
] as const;
const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
  .map((label, index) => ({ id: String(index), label }));
const timeZones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];

type AgentDraft = Omit<BuiltInAgentConfigInput, "channelId" | "connectors" | "schedules" | "runLimits">
  & { channelIds: string[]; listenSubscriptions: BuiltInAgentListenSubscription[]; connectors: ConnectorDraft[];
    schedules: ChannelAgentScheduleInput[]; runLimits: Record<keyof BuiltInAgentRunLimits, string> };

function parseRunLimit(value: string, { min, max }: { min: number; max: number }): number | null | undefined {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const limit = Number(trimmed);
  if (/^\d+$/.test(trimmed) && limit >= min && limit <= max) return limit;
}

function assignedChannels(config: BuiltInAgentConfig | undefined): string[] {
  return config?.channelIds ?? (config?.channelId ? [config.channelId] : []);
}

function scheduleInput(schedule: ChannelAgentScheduleInput): ChannelAgentScheduleInput {
  const { channelId, recurrence, time, timeZone, weekday, paused } = schedule;
  const prompt = schedule.prompt?.trim();
  return { channelId, recurrence, time, timeZone: timeZone.trim(), paused,
    ...(recurrence === "weekly" && { weekday: weekday ?? 1 }), ...(prompt && { prompt }) };
}

function sameSchedule(left?: ChannelAgentScheduleInput, right?: ChannelAgentScheduleInput): boolean {
  if (!left || !right) return left === right;
  return JSON.stringify(scheduleInput(left)) === JSON.stringify(scheduleInput(right));
}

function validScheduleZone(timeZone: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+/-]{0,79}$/.test(timeZone)) return false;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone });
    return true;
  } catch {
    return false;
  }
}

function ChannelAgentScheduleFields({ channelId, channelLabel, schedule, saved, available, enabled, onChange, onViewRuns, testRun }: {
  channelId: string;
  channelLabel: string;
  schedule?: ChannelAgentScheduleInput;
  saved?: ChannelAgentSchedule;
  available: boolean;
  enabled: boolean;
  onChange: (schedule?: ChannelAgentScheduleInput) => void;
  onViewRuns?: (opener: HTMLButtonElement) => void;
  testRun?: {
    blockedReason?: string;
    pending: boolean;
    error?: string;
    onStart: (opener: HTMLButtonElement) => void;
  };
}) {
  const id = useId();
  const timeFormat = useTimeFormat();
  const validZone = !schedule || validScheduleZone(schedule.timeZone.trim());
  const nextRunAt = available && enabled && !schedule?.paused ? saved?.nextRunAt : null;
  const lastRun = saved?.lastRun;
  const cadence = schedule?.recurrence === "weekly" ? `Every ${weekdays[schedule.weekday ?? 1].label}`
    : scheduleRecurrences.find(({ id }) => id === schedule?.recurrence)?.label ?? "Scheduled";
  const wallTime = schedule && isScheduleTime(schedule.time) && new Intl.DateTimeFormat(undefined, {
    timeZone: "UTC", hour: "numeric", minute: "2-digit", ...hourCycleOptions(timeFormat),
  }).format(new Date(`1970-01-01T${schedule.time}:00Z`));
  const summary = !schedule ? "Off" : schedule.paused ? "Paused" : `${cadence}${wallTime ? ` at ${wallTime}` : ""}`;
  const formatInstant = (instant: string) => new Intl.DateTimeFormat(undefined, { timeZone: saved?.timeZone, weekday: "short",
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
    ...hourCycleOptions(timeFormat) }).format(new Date(instant));

  return <section className="built-in-agent-channel-schedule">
    <h4>Schedule <small>{summary}</small></h4>
    <fieldset aria-label={`Schedule for ${channelLabel}`}>
      <label className="built-in-agent-toggle">
        <input type="checkbox" checked={Boolean(schedule)} disabled={!schedule && !available}
          onChange={(event) => onChange(event.currentTarget.checked ? {
            channelId, recurrence: "daily", time: "09:00",
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", paused: false,
          } : undefined)} />
        Post on a schedule
      </label>
      {!available && <p className="input-hint">Scheduling requires an active, unshared channel.</p>}
      {available && schedule && <>
        <p className="input-hint">Scheduled runs can use enabled public web access and read-only connector tools to write a new channel post.</p>
        <OptionPicker label="Frequency" stacked floating options={scheduleRecurrences} value={schedule.recurrence}
          onChange={(recurrence) => onChange({ ...schedule, recurrence })} />
        {schedule.recurrence === "weekly" && <OptionPicker label="Day" stacked floating options={weekdays} value={String(schedule.weekday ?? 1)}
          onChange={(weekday) => onChange({ ...schedule, weekday: Number(weekday) })} />}
        <ScheduleTimeField id={`${id}-time`} value={schedule.time} onChange={(time) => onChange({ ...schedule, time })} />
        <label htmlFor={`${id}-zone`}>Time zone</label>
        <input id={`${id}-zone`} list={`${id}-zones`} required maxLength={80} value={schedule.timeZone} spellCheck={false} autoComplete="off"
          aria-invalid={Boolean(schedule.timeZone) && !validZone} onChange={(event) => onChange({ ...schedule, timeZone: event.currentTarget.value })} />
        <datalist id={`${id}-zones`}>
          <option value="UTC" />
          {timeZones.map((zone) => <option value={zone} key={zone} />)}
        </datalist>
        {schedule.timeZone && !validZone && <p className="input-hint">Enter a time zone such as Europe/Stockholm.</p>}
        <label htmlFor={`${id}-task`}>Scheduled task (optional)</label>
        <textarea id={`${id}-task`} rows={3} maxLength={maxChannelAgentSchedulePromptLength} aria-describedby={`${id}-task-hint`}
          value={schedule.prompt ?? ""} onChange={(event) => onChange({ ...schedule, prompt: event.currentTarget.value })} />
        <p id={`${id}-task-hint`} className="input-hint">Give scheduled runs a specific task. The agent follows its main instructions when carrying it out.</p>
        <label className="built-in-agent-toggle">
          <input type="checkbox" checked={schedule.paused} onChange={(event) => onChange({ ...schedule, paused: event.currentTarget.checked })} />
          Pause schedule
        </label>
        {!enabled && <p className="input-hint">This schedule runs when the agent is enabled.</p>}
        {nextRunAt && <p className="input-hint">Next run · <time dateTime={nextRunAt}>{formatInstant(nextRunAt)}</time></p>}
      </>}
      {lastRun && <p className={lastRun.error ? "form-error" : "input-hint"}>
        Last run {lastRun.error ? "failed" : "completed"} · <time dateTime={lastRun.at}>{formatInstant(lastRun.at)}</time>
        {lastRun.error && <>. {lastRun.error}</>}
      </p>}
      {(onViewRuns || testRun) && <div className="built-in-agent-run-actions">
        {onViewRuns && <button type="button" className="text-button"
          onClick={(event) => onViewRuns(event.currentTarget)}>Run history</button>}
        {testRun && <button type="button" className="secondary" disabled={testRun.pending || Boolean(testRun.blockedReason)}
          aria-describedby={`${id}-test-hint`}
          onClick={(event) => testRun.onStart(event.currentTarget)}>{testRun.pending ? "Queuing…" : "Test run"}</button>}
      </div>}
      {testRun && <p id={`${id}-test-hint`} className="input-hint">{testRun.blockedReason ?? "Creates a private preview."}</p>}
      {testRun?.error && <p className="form-error" role="alert">{testRun.error}</p>}
    </fieldset>
  </section>;
}

function draftFor(config: BuiltInAgentConfig | undefined, defaultProvider: AiProviderKind = "openai"): AgentDraft {
  return {
    name: config?.name ?? "",
    instructions: config?.instructions ?? "",
    channelIds: assignedChannels(config),
    listenSubscriptions: config?.listenSubscriptions ?? [],
    schedules: config?.schedules?.map(scheduleInput) ?? [],
    runLimits: {
      maxTurns: config?.runLimits?.maxTurns?.toString() ?? "",
      timeoutSeconds: config?.runLimits?.timeoutSeconds?.toString() ?? "",
    },
    enabled: config?.enabled ?? false,
    web: config?.web ?? false,
    provider: { kind: config?.provider.kind ?? defaultProvider, model: config?.provider.model ?? "" },
    connectors: connectorDrafts(config?.connectors ?? []),
  };
}

function AgentEditor({ settings, saved, notice, onSaved, onBack, onPendingChange, onSessionExpired }: {
  settings: BuiltInAgentSettings;
  saved?: BuiltInAgentConfig;
  notice: string;
  onSaved: (agent: BuiltInAgentConfig, notice: string) => void;
  onBack: () => void;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const id = useId();
  const action = useRef<AbortController>(null);
  const historyOpener = useRef<HTMLButtonElement>(null);
  const testKeys = useRef(new Map<string, string>());
  const handle = useRef<HTMLInputElement>(null);
  const avatarInput = useRef<HTMLInputElement>(null);
  const avatarButton = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState(() => draftFor(saved, settings.providers.find(({ configured }) => configured)?.kind));
  const [pending, setPending] = useState<"save" | "upload" | "remove" | "test">();
  const [choosingChannels, setChoosingChannels] = useState(!saved);
  const [expandedChannel, setExpandedChannel] = useState<string>();
  const [runHistory, setRunHistory] = useState<{ channelId: string; label: string; initialRun?: ScheduledChannelAgentRun }>();
  const [testState, setTestState] = useState<{ channelId: string; error?: string }>();
  const [error, setError] = useState("");
  const [avatarError, setAvatarError] = useState("");

  useEffect(() => handle.current?.focus(), []);
  useEffect(() => () => {
    if (action.current) {
      action.current.abort();
      onPendingChange(false);
    }
  }, [onPendingChange]);

  function edit(fields: Partial<AgentDraft>) {
    setDraft((current) => ({ ...current, ...fields }));
    setError("");
    setTestState(undefined);
  }

  const provider: Provider = { kind: draft.provider.kind, model: draft.provider.model.trim() };
  const providerConfigured = settings.providers.some(({ kind, configured }) => kind === provider.kind && configured);
  const availableChannels = new Set(settings.channels.map(({ id }) => id));
  const currentChannels = assignedChannels(saved);
  const savedSubscriptions = saved?.listenSubscriptions ?? [];
  const connectorChannel = (channelIds: string[]) => channelIds.find((id) => availableChannels.has(id)) ?? "";
  const connectorChannelId = connectorChannel(draft.channelIds);
  const unavailableChannels = draft.channelIds.filter((id) => !availableChannels.has(id));
  const canKeepUnavailableChannels = !draft.enabled && unavailableChannels.every((id) => currentChannels.includes(id));
  const connectors = connectorDraftState(draft.connectors, saved?.connectors ?? []);
  const schedules = draft.schedules.map(scheduleInput);
  const savedSchedules = new Map((saved?.schedules ?? []).map((schedule) => [schedule.channelId, schedule]));
  const schedulesChanged = schedules.length !== savedSchedules.size
    || schedules.some((schedule) => !sameSchedule(schedule, savedSchedules.get(schedule.channelId)));
  const validSchedules = schedules.every((schedule) => draft.channelIds.includes(schedule.channelId) && isScheduleTime(schedule.time)
    && validScheduleZone(schedule.timeZone) && (availableChannels.has(schedule.channelId)
      || (!draft.enabled && sameSchedule(schedule, savedSchedules.get(schedule.channelId)))));
  const maxTurns = parseRunLimit(draft.runLimits.maxTurns, builtInAgentRunLimitBounds.maxTurns);
  const timeoutSeconds = parseRunLimit(draft.runLimits.timeoutSeconds, builtInAgentRunLimitBounds.timeoutSeconds);
  const runLimits = maxTurns !== undefined && timeoutSeconds !== undefined ? { maxTurns, timeoutSeconds } : undefined;
  const runLimitsChanged = maxTurns !== (saved?.runLimits?.maxTurns ?? null)
    || timeoutSeconds !== (saved?.runLimits?.timeoutSeconds ?? null);
  const input: BuiltInAgentConfigInput = {
    name: draft.name, instructions: draft.instructions.trim(), channelIds: draft.channelIds, listenSubscriptions: draft.listenSubscriptions,
    enabled: draft.enabled, provider, web: draft.web, connectors: connectors.input,
    ...(schedulesChanged && { schedules }),
    ...(runLimits && runLimitsChanged && { runLimits }),
  };
  const unchanged = saved && !schedulesChanged && !runLimitsChanged && connectors.unchanged && input.name === saved.name
    && input.instructions === saved.instructions
    && draft.channelIds.length === currentChannels.length && draft.channelIds[0] === currentChannels[0]
    && draft.channelIds.every((id) => currentChannels.includes(id)) && input.enabled === saved.enabled && input.provider.kind === saved.provider.kind
    && input.provider.model === saved.provider.model && input.web === saved.web
    && draft.listenSubscriptions.length === savedSubscriptions.length
    && draft.listenSubscriptions.every(({ channelId, events }) => {
      const previous = savedSubscriptions.find((subscription) => subscription.channelId === channelId);
      return previous?.events.length === events.length && events.every((event) => previous.events.includes(event));
    });
  const canSave = !unchanged && Boolean(provider.model) && (!draft.enabled || providerConfigured)
    && draft.channelIds.length > 0 && draft.channelIds.length <= maxBuiltInAgentChannels
    && (unavailableChannels.length === 0 || canKeepUnavailableChannels)
    && agentName.test(draft.name) && Boolean(input.instructions) && connectors.valid && validSchedules && Boolean(runLimits);

  function editChannels(channelIds: string[]) {
    const added = channelIds.find((channelId) => !draft.channelIds.includes(channelId));
    if (added) setExpandedChannel(added);
    else if (expandedChannel && !channelIds.includes(expandedChannel)) setExpandedChannel(undefined);
    const settingsChannelChanged = connectorChannel(channelIds) !== connectorChannelId;
    edit({
      channelIds,
      listenSubscriptions: draft.listenSubscriptions.filter(({ channelId }) => channelIds.includes(channelId)),
      schedules: draft.schedules.filter(({ channelId }) => channelIds.includes(channelId)),
      ...(settingsChannelChanged && { connectors: draft.connectors.map((connector) => ({ ...connector,
        catalog: undefined, discovering: false, oauthFlowId: undefined, oauthPending: false, oauthReconnect: false, error: undefined,
      })) }),
    });
  }

  function editSchedule(channelId: string, schedule?: ChannelAgentScheduleInput) {
    const schedules = draft.schedules.filter((row) => row.channelId !== channelId);
    if (schedule) schedules.push(schedule);
    edit({ schedules });
  }

  function editListenEvent(channelId: string, event: BuiltInAgentListenEvent, checked: boolean) {
    const previous = draft.listenSubscriptions.find((subscription) => subscription.channelId === channelId)?.events ?? [];
    const events = checked ? [...previous, event] : previous.filter((previousEvent) => previousEvent !== event);
    const listenSubscriptions = draft.listenSubscriptions.filter((subscription) => subscription.channelId !== channelId);
    if (events.length) listenSubscriptions.push({ channelId, events });
    edit({ listenSubscriptions });
  }

  async function runAction(change: NonNullable<typeof pending>, update: (signal: AbortSignal) => Promise<void>,
    onError?: (cause: unknown) => void) {
    if (action.current) return;
    const controller = new AbortController();
    action.current = controller;
    setPending(change);
    setError("");
    setAvatarError("");
    onPendingChange(true);
    try {
      await update(controller.signal);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else if (onError) onError(cause);
      else if (change === "save") setError(messageForError(cause, "Could not save the agent."));
      else setAvatarError(cause instanceof AvatarPreparationError ? cause.message
        : messageForError(cause, change === "upload" ? "Could not upload the agent photo." : "Could not remove the agent photo."));
    } finally {
      action.current = null;
      if (!controller.signal.aborted) {
        setPending(undefined);
        onPendingChange(false);
        if (change === "upload" || change === "remove") requestAnimationFrame(() => avatarButton.current?.focus());
      }
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    void runAction("save", async (signal) => {
      const { agent } = saved ? await api.updateBuiltInAgent(saved.id, input, signal) : await api.createBuiltInAgent(input, signal);
      if (signal.aborted) return;
      setTestState(undefined);
      setDraft(draftFor(agent));
      onSaved(agent, `@${agent.name} saved.`);
    });
  }

  function openRunHistory(channelId: string, label: string, opener: HTMLButtonElement, initialRun?: ScheduledChannelAgentRun) {
    historyOpener.current = opener;
    setRunHistory({ channelId, label, initialRun });
  }

  function testSchedule(channelId: string, label: string, opener: HTMLButtonElement) {
    if (!saved || !unchanged || !providerConfigured || !savedSchedules.has(channelId)
      || !availableChannels.has(channelId) || action.current) return;
    const key = testKeys.current.get(channelId) ?? crypto.randomUUID();
    testKeys.current.set(channelId, key);
    setTestState({ channelId });
    void runAction("test", async (signal) => {
      const { run } = await api.testChannelAgentSchedule(saved.id, channelId, key,
        AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
      if (signal.aborted) return;
      testKeys.current.delete(channelId);
      setTestState(undefined);
      openRunHistory(channelId, label, opener, run);
    }, (cause) => setTestState({ channelId, error: messageForError(cause, "Could not queue the test run.") }));
  }

  function updateAvatar(agent: BuiltInAgentConfig, file?: File) {
    void runAction(file ? "upload" : "remove", async (signal) => {
      const photo = file ? await prepareAvatar(file, signal) : undefined;
      signal.throwIfAborted();
      const { avatarId } = photo ? await api.uploadBuiltInAgentAvatar(agent.id, photo, signal)
        : await api.removeBuiltInAgentAvatar(agent.id, signal);
      if (!signal.aborted) onSaved({ ...agent, avatarId }, avatarId ? "Agent photo updated." : "Agent photo removed.");
    });
  }

  const channelOptions = [
    ...settings.channels.map(({ id, name }) => ({ id, label: `#${name}` })),
    ...currentChannels.filter((id) => !availableChannels.has(id)).map((id) => ({ id, label: "Unavailable channel" })),
  ];
  const providerOptions = settings.providers.map(({ kind, configured }) => ({
    id: kind, label: configured ? aiProviderLabels[kind] : `${aiProviderLabels[kind]} (setup required)`,
  }));
  return <form className="channel-form settings-panel-stack built-in-agent-form" onSubmit={submit}>
    <button type="button" className="text-button built-in-agent-back" disabled={Boolean(pending)} onClick={onBack}>
      <ChatIcon name="chevronDown" />Back to agents
    </button>
    <fieldset disabled={Boolean(pending)}>
      <legend>{saved ? `Edit @${saved.name}` : "New channel agent"}</legend>
      {saved && <section className="profile-avatar-section built-in-agent-photo" aria-labelledby={id + "-photo"}>
        <Avatar name={saved.name} avatarId={saved.avatarId} kind="agent" />
        <div className="profile-avatar-controls">
          <h3 id={id + "-photo"}>Agent photo</h3>
          <p className="input-hint">PNG, JPEG, or WebP.</p>
          <input type="file" hidden ref={avatarInput} accept={avatarTypes.join(",")} aria-label="Agent photo file" onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) updateAvatar(saved, file);
          }} />
          <div className="profile-avatar-buttons">
            <button type="button" className="secondary" ref={avatarButton} onClick={() => avatarInput.current?.click()}>
              {pending === "upload" ? "Uploading…" : saved.avatarId ? "Change photo" : "Upload photo"}
            </button>
            {saved.avatarId && <button type="button" className="text-button" onClick={() => updateAvatar(saved)}>
              {pending === "remove" ? "Removing…" : "Remove photo"}
            </button>}
          </div>
          {avatarError && <p className="form-error" role="alert">{avatarError}</p>}
        </div>
      </section>}
      <label htmlFor={id + "-handle"}>Mention name</label>
      <input id={id + "-handle"} ref={handle} autoCapitalize="none" spellCheck={false} placeholder="sales" required maxLength={40}
        value={draft.name} pattern={agentName.source} title="Use lowercase letters, numbers, and hyphens."
        onChange={(event) => edit({ name: event.currentTarget.value })} />
      <label htmlFor={id + "-instructions"}>Instructions</label>
      <textarea className="built-in-agent-instructions" id={id + "-instructions"} rows={6} value={draft.instructions}
        maxLength={maxBuiltInAgentInstructionsLength} required onChange={(event) => edit({ instructions: event.currentTarget.value })} />
    </fieldset>
    <div className="built-in-agent-channels">
      <AgentChannelPicker legend="Channels and triggers" options={channelOptions}
        value={draft.channelIds} onChange={editChannels} pending={Boolean(pending)} limit={maxBuiltInAgentChannels}
        pageSize={choosingChannels ? 8 : undefined} selectedOnly={!choosingChannels}
        focusSearch={choosingChannels && Boolean(saved)}
        toolbar={channelOptions.length > 0 && <button type="button" className="text-button built-in-agent-choose-channels"
          aria-expanded={choosingChannels} onClick={() => setChoosingChannels((choosing) => !choosing)}>
          {choosingChannels ? "Done choosing" : "Choose channels"}
        </button>}
        selectedDetails={({ id: channelId, label }) => {
          const configurationId = `${id}-channel-${channelId}`;
          const expanded = channelId === expandedChannel;
          const events = draft.listenSubscriptions.find((subscription) => subscription.channelId === channelId)?.events ?? [];
          const schedule = draft.schedules.find((schedule) => schedule.channelId === channelId);
          const savedSchedule = savedSchedules.get(channelId);
          const available = availableChannels.has(channelId);
          const testBlockedReason = !available ? "Choose an active, unshared channel to run a test."
            : !savedSchedule || !unchanged ? "Save the agent to test this schedule."
              : !providerConfigured ? "Configure the model provider before testing." : undefined;
          const channelTest = testState?.channelId === channelId ? testState : undefined;
          return <>
            <button type="button" className="built-in-agent-channel-expand" aria-expanded={expanded} aria-controls={configurationId}
              onClick={() => setExpandedChannel(expanded ? undefined : channelId)}>
              <span>{label}</span><ChatIcon name="chevronDown" />
            </button>
            <div id={configurationId} className="built-in-agent-channel-configuration" hidden={!expanded}>
              {expanded && <>
                <fieldset className="built-in-agent-channel-events" aria-label={`Listen for events in ${label}`}>
                  <legend>Listen for</legend>
                  <div className="built-in-agent-event-options">
                    {builtInAgentListenEvents.map((event) => {
                      const checked = events.includes(event);
                      return <label key={event}>
                        <input type="checkbox" checked={checked} disabled={!checked && !available}
                          onChange={(change) => editListenEvent(channelId, event, change.currentTarget.checked)} />
                        {listenEventLabels[event]}
                      </label>;
                    })}
                  </div>
                </fieldset>
                <ChannelAgentScheduleFields channelId={channelId} channelLabel={label} schedule={schedule}
                  saved={sameSchedule(schedule, savedSchedule) ? savedSchedule : undefined}
                  available={available} enabled={draft.enabled} onChange={(updated) => editSchedule(channelId, updated)}
                  onViewRuns={currentChannels.includes(channelId) ? (opener) => openRunHistory(channelId, label, opener) : undefined}
                  testRun={schedule || savedSchedule ? { blockedReason: testBlockedReason, pending: Boolean(channelTest && pending === "test"),
                    error: channelTest?.error, onStart: (opener) => testSchedule(channelId, label, opener) } : undefined} />
              </>}
            </div>
          </>;
        }} />
      {unavailableChannels.length > 0 && draft.enabled && <p className="input-hint">Deselect unavailable channels or disable the agent.</p>}
      {!channelOptions.length && <p className="input-hint">You need a local channel you can manage to set up an agent.</p>}
      <label className="built-in-agent-toggle">
        <input type="checkbox" checked={draft.enabled} disabled={Boolean(pending) || (!providerConfigured && !draft.enabled)}
          onChange={(event) => edit({ enabled: event.currentTarget.checked })} />
        Enable the agent in selected channels
      </label>
    </div>
    <fieldset disabled={Boolean(pending)}>
      <legend>Model provider</legend>
      <OptionPicker label="Provider" stacked options={providerOptions} value={provider.kind}
        onChange={(kind) => edit({ provider: { kind, model: "" } })} />
      {!providerConfigured && <p className="input-hint">Set up this provider under AI providers before enabling the agent.</p>}
      <label htmlFor={id + "-model"}>Model</label>
      <ProviderModelPicker key={provider.kind} id={id + "-model"} kind={provider.kind} configured={Boolean(providerConfigured)}
        value={draft.provider.model} readOnly={Boolean(pending)} onSessionExpired={onSessionExpired}
        onChange={(model) => edit({ provider: { kind: provider.kind, model } })} />
    </fieldset>
    <fieldset disabled={Boolean(pending)}>
      <legend>Run limits</legend>
      <div className="built-in-agent-run-limit-fields">
        <div>
          <label htmlFor={id + "-max-turns"}>Maximum model turns</label>
          <input id={id + "-max-turns"} type="text" inputMode="numeric" placeholder="Use default"
            value={draft.runLimits.maxTurns} aria-invalid={maxTurns === undefined} aria-describedby={id + "-max-turns-hint"}
            onChange={(event) => edit({ runLimits: { ...draft.runLimits, maxTurns: event.currentTarget.value } })} />
          <p id={id + "-max-turns-hint"} className={maxTurns === undefined ? "form-error" : "input-hint"}>{maxTurns === undefined
            ? `Enter a whole number from ${builtInAgentRunLimitBounds.maxTurns.min} to ${builtInAgentRunLimitBounds.maxTurns.max}.`
            : `Blank uses ${builtInAgentRunDefaults.scheduledMaxTurns} for scheduled and test runs and ${builtInAgentRunDefaults.maxTurns} for other runs.`}</p>
        </div>
        <div>
          <label htmlFor={id + "-timeout-seconds"}>Time limit (seconds)</label>
          <input id={id + "-timeout-seconds"} type="text" inputMode="numeric" placeholder="Use default"
            value={draft.runLimits.timeoutSeconds} aria-invalid={timeoutSeconds === undefined} aria-describedby={id + "-timeout-seconds-hint"}
            onChange={(event) => edit({ runLimits: { ...draft.runLimits, timeoutSeconds: event.currentTarget.value } })} />
          <p id={id + "-timeout-seconds-hint"} className={timeoutSeconds === undefined ? "form-error" : "input-hint"}>{timeoutSeconds === undefined
            ? `Enter a whole number from ${builtInAgentRunLimitBounds.timeoutSeconds.min} to ${builtInAgentRunLimitBounds.timeoutSeconds.max}.`
            : `Blank uses ${builtInAgentRunDefaults.timeoutSeconds} seconds per run.`}</p>
        </div>
      </div>
    </fieldset>
    <fieldset disabled={Boolean(pending)}>
      <legend>Tools</legend>
      <label className="built-in-agent-toggle">
        <input type="checkbox" checked={draft.web} onChange={(event) => edit({ web: event.currentTarget.checked })} />
        Allow public web access
      </label>
      {draft.web && <p className="input-hint">Search and page reading use {aiProviderLabels[provider.kind]}.
        {provider.kind === "openai" && " Choose a model that supports web search."}</p>}
      {draft.connectors.length > 0 && <p className="input-hint">The agent discovers tools automatically. Changes require the requester’s approval.
        Anyone who can read a selected channel, including guests, may see tool results in agent replies posted there.</p>}
      <AgentConnectorFields key={connectorChannelId} scope={{ kind: "channel", channelId: connectorChannelId, agentId: saved?.id }}
        available={Boolean(connectorChannelId)} connectors={draft.connectors} draftState={connectors} onSessionExpired={onSessionExpired}
        onChange={(update) => {
          setDraft((current) => connectorChannel(current.channelIds) !== connectorChannelId ? current
            : { ...current, connectors: update(current.connectors) });
          setError("");
        }} />
    </fieldset>
    <div className="built-in-agent-actions">
      {notice && <p className="members-notice" role="status">{notice}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <button type="submit" className="primary" disabled={!canSave || Boolean(pending)}>{pending === "save" ? "Saving…" : "Save agent"}</button>
    </div>
    {saved && runHistory && createPortal(<ScheduledChannelAgentRuns agentId={saved.id} channelId={runHistory.channelId}
      channelLabel={runHistory.label} initialRun={runHistory.initialRun} onSessionExpired={onSessionExpired} onClose={() => {
        setRunHistory(undefined);
        requestAnimationFrame(() => historyOpener.current?.focus({ preventScroll: true }));
      }} />, document.body)}
  </form>;
}

export function WorkspaceBuiltInAgent({ onChanged, onPendingChange, onSessionExpired }: {
  onChanged: () => void;
  onPendingChange: (pending: boolean) => void;
  onSessionExpired: () => void;
}) {
  const id = useId();
  const [settings, setSettings] = useState<BuiltInAgentSettings>();
  const [selected, setSelected] = useState<string | null>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    api.builtInAgentSettings(controller.signal).then((data) => {
      if (!controller.signal.aborted) setSettings(data);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onSessionExpired();
      else setError(messageForError(cause, "Could not load workspace agents."));
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  function openEditor(agentId: string | null) {
    setNotice("");
    setSelected(agentId);
  }

  function returnToList(agentId: string | null) {
    setSelected(undefined);
    requestAnimationFrame(() => document.getElementById(`${id}-${agentId ?? "add"}`)?.focus());
  }

  if (!settings) return error ? <div className="members-list-error">
    <p className="form-error" role="alert">{error}</p>
    <button className="secondary" type="button" onClick={() => { setError(""); setAttempt((count) => count + 1); }}>Try again</button>
  </div> : <p role="status">Loading workspace agents…</p>;

  if (selected !== undefined) return <AgentEditor key={selected ?? "new"} settings={settings}
    saved={settings.agents.find(({ id }) => id === selected)} notice={notice} onBack={() => { setNotice(""); returnToList(selected); }}
    onPendingChange={onPendingChange} onSessionExpired={onSessionExpired} onSaved={(agent, feedback) => {
      setSettings((previous) => previous && { ...previous,
        agents: [...previous.agents.filter(({ id }) => id !== agent.id), agent] });
      setNotice(feedback);
      setSelected(agent.id);
      onChanged();
    }} />;

  const agents = [...settings.agents].sort((left, right) => left.name.localeCompare(right.name));
  const channels = new Map(settings.channels.map(({ id, name }) => [id, name]));
  return <div className="settings-panel-stack">
    <div className="built-in-agent-directory-heading">
      <p className="input-hint">Assign agents to the channels where they should answer mentions, listen for events, or post on a schedule.</p>
      <button id={id + "-add"} type="button" className="primary" disabled={!channels.size} onClick={() => openEditor(null)}>
        <ChatIcon name="plus" />Add agent
      </button>
    </div>
    {agents.length > 0 ? <ul className="built-in-agent-directory" aria-label="Workspace agents">
      {agents.map((agent) => {
        const labels = assignedChannels(agent).map((id) => {
          const name = channels.get(id);
          return name ? `#${name}` : "Unavailable channel";
        });
        return <li key={agent.id}>
          <button id={`${id}-${agent.id}`} type="button" onClick={() => openEditor(agent.id)}>
            <Avatar kind="agent" name={agent.name} avatarId={agent.avatarId} />
            <span className="built-in-agent-row-label">
              <strong>@{agent.name}</strong>
              <small>{labels.length > 2 ? `${labels.slice(0, 2).join(", ")} and ${labels.length - 2} more` : labels.join(", ")}</small>
            </span>
            <small>{agent.enabled ? "Enabled" : "Disabled"}</small>
            <span className="built-in-agent-chevron"><ChatIcon name="chevronDown" /></span>
          </button>
        </li>;
      })}
    </ul> : <p className="input-hint">No agents yet.</p>}
    {!channels.size && <p className="input-hint">You need a local channel you can manage to add an agent.</p>}
  </div>;
}
