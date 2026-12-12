import { useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent, ReactNode } from "react";

const KEYBOARD_STEP = 16;
const MIN_CHANNEL_WIDTH = 250;
const columns = {
  sidebar: {
    storageKey: "eldstad.sidebarWidth", property: "--sidebar-width", className: "rail-column",
    label: "Resize sidebar", controls: "channel-list", min: 132, max: 360, dragDirection: 1,
  },
  thread: {
    storageKey: "eldstad.threadWidth", property: "--thread-width", className: "thread-column",
    label: "Resize thread pane", controls: "thread-view", min: 238, max: 760, dragDirection: -1,
  },
};
type Column = keyof typeof columns;

function loadWidth({ storageKey, min, max }: typeof columns[Column]) {
  try {
    const value = Number(window.localStorage.getItem(storageKey));
    return Number.isInteger(value) && value >= min && value <= max ? value : undefined;
  } catch {
    return undefined;
  }
}

function storeWidth(storageKey: string, width: number) {
  try {
    window.localStorage.setItem(storageKey, String(width));
  } catch {
    // Resizing still works when browser storage is unavailable.
  }
}

function maximumWidth(pane: Column, workspace: HTMLElement, sidebar?: HTMLElement | null) {
  const { min, max } = columns[pane];
  const width = workspace.clientWidth;
  if (pane === "sidebar") {
    const available = workspace.classList.contains("has-thread") ? width - MIN_CHANNEL_WIDTH - columns.thread.min : width;
    return Math.max(min, Math.min(max, Math.floor(width / 3), available));
  }
  const remaining = width - (sidebar?.offsetWidth ?? 0) - MIN_CHANNEL_WIDTH;
  return Math.max(min, Math.min(max, Math.floor(width / 2), remaining));
}

type ColumnProps = { children: ReactNode } & ({ pane: "sidebar" } | { pane: "thread"; fullScreen: boolean });

export function ResizableColumn(props: ColumnProps) {
  const { pane, children } = props;
  const config = columns[pane];
  const column = useRef<HTMLDivElement>(null);
  const sidebar = useRef<HTMLElement | null>(null);
  const preferredWidth = useRef<number | undefined>(undefined);
  const drag = useRef<{ id: number; startX: number; startWidth: number; direction: number; moved: boolean }>(undefined);
  const [dragging, setDragging] = useState(false);
  const [range, setRange] = useState({ width: config.min, maximum: config.max });

  useLayoutEffect(() => {
    const element = column.current;
    const workspace = element?.parentElement;
    if (!element || !workspace) return;
    preferredWidth.current = loadWidth(config);
    sidebar.current = pane === "thread" ? workspace.querySelector<HTMLElement>(".rail-column") : null;

    function syncWidth() {
      if (!element || !workspace) return;
      const maximum = maximumWidth(pane, workspace, sidebar.current);
      if (preferredWidth.current !== undefined) {
        const width = Math.min(preferredWidth.current, maximum) + "px";
        if (workspace.style.getPropertyValue(config.property) !== width) {
          workspace.style.setProperty(config.property, width);
        }
      }
      const width = Math.round(element.getBoundingClientRect().width);
      if (width > 0) {
        setRange((previous) => previous.width === width && previous.maximum === maximum ? previous : { width, maximum });
      }
    }

    syncWidth();
    const observer = new ResizeObserver(syncWidth);
    observer.observe(workspace);
    observer.observe(element);
    if (sidebar.current) observer.observe(sidebar.current);
    return () => {
      observer.disconnect();
      workspace.style.removeProperty(config.property);
    };
  }, [config, pane]);

  function resize(width: number) {
    const workspace = column.current?.parentElement;
    if (!workspace) return;
    preferredWidth.current = Math.round(Math.min(maximumWidth(pane, workspace, sidebar.current), Math.max(config.min, width)));
    workspace.style.setProperty(config.property, preferredWidth.current + "px");
  }

  function directionFor(handle: HTMLElement) {
    return config.dragDirection * (getComputedStyle(handle).direction === "rtl" ? -1 : 1);
  }

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || drag.current || !column.current) return;
    drag.current = {
      id: event.pointerId,
      startX: event.clientX,
      startWidth: column.current.getBoundingClientRect().width,
      direction: directionFor(event.currentTarget),
      moved: false,
    };
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    const delta = (event.clientX - current.startX) * current.direction;
    if (!current.moved && delta === 0) return;
    current.moved = true;
    resize(current.startWidth + delta);
  }

  function endDrag(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (current?.id !== event.pointerId) return;
    drag.current = undefined;
    setDragging(false);
    if (current.moved && preferredWidth.current !== undefined) storeWidth(config.storageKey, preferredWidth.current);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const direction = directionFor(event.currentTarget);
    const current = column.current?.getBoundingClientRect().width ?? range.width;
    let next: number;
    switch (event.key) {
      case "ArrowLeft": next = current - KEYBOARD_STEP * direction; break;
      case "ArrowRight": next = current + KEYBOARD_STEP * direction; break;
      case "Home": next = config.min; break;
      case "End": next = range.maximum; break;
      default: return;
    }
    event.preventDefault();
    resize(next);
    if (preferredWidth.current !== undefined) storeWidth(config.storageKey, preferredWidth.current);
  }

  return (
    <div className={config.className} ref={column}
      role={props.pane === "sidebar" ? "complementary" : props.fullScreen ? "main" : "region"}
      aria-label={pane === "sidebar" ? "Channel list" : undefined}
      aria-labelledby={pane === "thread" ? "thread-title" : undefined}>
      {children}
      <div className="column-resizer" role="separator" tabIndex={0} aria-label={config.label}
        aria-controls={config.controls} aria-orientation="vertical" aria-valuemin={config.min}
        aria-valuemax={range.maximum} aria-valuenow={range.width} aria-valuetext={range.width + " pixels"}
        title={config.label} data-dragging={dragging || undefined}
        onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag}
        onPointerCancel={endDrag} onLostPointerCapture={endDrag} onKeyDown={onKeyDown} />
    </div>
  );
}
