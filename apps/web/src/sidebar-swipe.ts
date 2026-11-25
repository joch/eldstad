import { useRef } from "react";
import type { TouchEvent } from "react";

export const phoneLayoutQuery = "(max-width: 680px)";

type Point = { clientX: number; clientY: number };
type SwipeStart = Point & { identifier: number };

// Leave the outer edge to browser navigation.
export function isSidebarSwipeStart(clientX: number): boolean {
  return clientX >= 28 && clientX <= 96;
}

export function sidebarSwipeProgress(start: Point, current: Point): "cancel" | "open" | "pending" {
  const right = current.clientX - start.clientX;
  const vertical = Math.abs(current.clientY - start.clientY);
  if (right <= -12 || (vertical >= 12 && vertical >= Math.abs(right))) return "cancel";
  return right >= 64 && right >= vertical * 1.5 ? "open" : "pending";
}

export function useSidebarSwipe(enabled: boolean, onOpen: () => void) {
  const start = useRef<SwipeStart>(undefined);

  return {
    onTouchStart(event: TouchEvent<HTMLElement>) {
      start.current = undefined;
      if (!enabled || event.touches.length !== 1 || !window.matchMedia(phoneLayoutQuery).matches) return;
      const { target } = event;
      if (!(target instanceof Element) || target.closest("button, a, input, select, textarea, [contenteditable], [role='button'], pre, code, dialog, .composer")) return;
      const { clientX, clientY, identifier } = event.touches[0];
      if (isSidebarSwipeStart(clientX)) start.current = { clientX, clientY, identifier };
    },
    onTouchMove(event: TouchEvent<HTMLElement>) {
      if (!start.current) return;
      const touch = event.touches[0];
      if (event.touches.length !== 1 || touch.identifier !== start.current.identifier
        || sidebarSwipeProgress(start.current, touch) === "cancel") start.current = undefined;
    },
    onTouchEnd(event: TouchEvent<HTMLElement>) {
      const origin = start.current;
      start.current = undefined;
      const touch = event.changedTouches[0];
      if (!origin || !enabled || event.touches.length !== 0 || touch?.identifier !== origin.identifier
        || !window.matchMedia(phoneLayoutQuery).matches || window.getSelection()?.isCollapsed === false) return;
      if (sidebarSwipeProgress(origin, touch) === "open") onOpen();
    },
    onTouchCancel() {
      start.current = undefined;
    },
  };
}
