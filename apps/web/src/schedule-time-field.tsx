const timePattern = "(?:[01][0-9]|2[0-3]):[0-5][0-9]";
const scheduleTime = new RegExp(`^${timePattern}$`);

export function isScheduleTime(value: string): boolean {
  return scheduleTime.test(value);
}

export function ScheduleTimeField({ id, value, disabled, onChange }: {
  id: string;
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const invalid = Boolean(value) && !isScheduleTime(value);
  // WebKit's native time picker uses UIPickerView, which crashes in the Mac Catalyst app.
  return <>
    <label htmlFor={id}>Time (24-hour)</label>
    <input id={id} type="text" placeholder="HH:MM" pattern={timePattern} required value={value}
      disabled={disabled} spellCheck={false} autoComplete="off" aria-invalid={invalid || undefined}
      aria-describedby={invalid ? `${id}-hint` : undefined} onChange={(event) => onChange(event.currentTarget.value)} />
    {invalid && <p className="input-hint" id={`${id}-hint`}>Enter a time like 09:00 or 17:30.</p>}
  </>;
}
