import { useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent, ReactNode } from "react";

const STORAGE_KEY = "eldstad.sidebarWidth";
const MIN_WIDTH = 132;
const MAX_WIDTH = 360;
const KEYBOARD_STEP = 16;

function loadWidth() {
  try {
    const value = Number(window.localStorage.getItem(STORAGE_KEY));
    return Number.isInteger(value) && value >= MIN_WIDTH && value <= MAX_WIDTH ? value : undefined;
  } catch {
    return undefined;
  }
}

function storeWidth(width: number) {
  try {
    window.localStorage.setItem(STORAGE_KEY, String(width));
  } catch {
    // Resizing still works when browser storage is unavailable.
  }
}

function maximumWidth(container: HTMLElement) {
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.floor(container.clientWidth / 3)));
}

function clampWidth(width: number, container: HTMLElement) {
  return Math.round(Math.min(maximumWidth(container), Math.max(MIN_WIDTH, width)));
}

export function ResizableSidebar({ children }: { children: ReactNode }) {
  const column = useRef<HTMLDivElement>(null);
  const preferredWidth = useRef<number | undefined>(undefined);
  const drag = useRef<{ id: number; startX: number; startWidth: number; direction: number; moved: boolean }>(undefined);
  const [dragging, setDragging] = useState(false);
  const [range, setRange] = useState({ width: MIN_WIDTH, maximum: MAX_WIDTH });

  useLayoutEffect(() => {
    const element = column.current;
    const workspace = element?.parentElement;
    if (!element || !workspace) return;
    preferredWidth.current = loadWidth();

    function syncWidth() {
      if (!element || !workspace) return;
      if (preferredWidth.current !== undefined) {
        const width = clampWidth(preferredWidth.current, workspace) + "px";
        if (workspace.style.getPropertyValue("--sidebar-width") !== width) {
          workspace.style.setProperty("--sidebar-width", width);
        }
      }
      const width = Math.round(element.getBoundingClientRect().width);
      const maximum = maximumWidth(workspace);
      if (width > 0) {
        setRange((previous) => previous.width === width && previous.maximum === maximum ? previous : { width, maximum });
      }
    }

    syncWidth();
    const observer = new ResizeObserver(syncWidth);
    observer.observe(workspace);
    observer.observe(element);
    return () => {
      observer.disconnect();
      workspace.style.removeProperty("--sidebar-width");
    };
  }, []);

  function resize(width: number) {
    const workspace = column.current?.parentElement;
    if (!workspace) return;
    preferredWidth.current = clampWidth(width, workspace);
    workspace.style.setProperty("--sidebar-width", preferredWidth.current + "px");
  }

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || drag.current || !column.current) return;
    drag.current = {
      id: event.pointerId,
      startX: event.clientX,
      startWidth: column.current.getBoundingClientRect().width,
      direction: getComputedStyle(event.currentTarget).direction === "rtl" ? -1 : 1,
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
    if (current.moved && preferredWidth.current !== undefined) storeWidth(preferredWidth.current);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const direction = getComputedStyle(event.currentTarget).direction === "rtl" ? -1 : 1;
    const current = column.current?.getBoundingClientRect().width ?? range.width;
    let next: number;
    switch (event.key) {
      case "ArrowLeft": next = current - KEYBOARD_STEP * direction; break;
      case "ArrowRight": next = current + KEYBOARD_STEP * direction; break;
      case "Home": next = MIN_WIDTH; break;
      case "End": next = range.maximum; break;
      default: return;
    }
    event.preventDefault();
    resize(next);
    if (preferredWidth.current !== undefined) storeWidth(preferredWidth.current);
  }

  return (
    <div className="rail-column" ref={column}>
      {children}
      <div className="rail-resizer" role="separator" tabIndex={0} aria-label="Resize sidebar"
        aria-controls="channel-list" aria-orientation="vertical" aria-valuemin={MIN_WIDTH}
        aria-valuemax={range.maximum} aria-valuenow={range.width} aria-valuetext={range.width + " pixels"}
        title="Drag to resize sidebar" data-dragging={dragging || undefined}
        onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag}
        onPointerCancel={endDrag} onLostPointerCapture={endDrag} onKeyDown={onKeyDown} />
    </div>
  );
}
