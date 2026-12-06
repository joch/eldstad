import { useCallback } from "react";

// A software keyboard can make a native iPad web view shorter without changing the device size.
export const phoneLayoutQuery = "(max-width: 680px), (pointer: coarse) and (orientation: landscape) and (max-height: 480px) and ((max-device-width: 480px) or (max-device-height: 480px))";

type Point = { clientX: number; clientY: number };
type SwipeStart = Point & { identifier: number; claimed: boolean };

// Leave the outer edge to browser navigation.
export function isSidebarSwipeStart(clientX: number): boolean {
  return clientX >= 52 && clientX <= 180;
}

export function sidebarSwipeProgress(start: Point, current: Point): "cancel" | "pending" | "claim" | "open" {
  const right = current.clientX - start.clientX;
  const vertical = Math.abs(current.clientY - start.clientY);
  if (right <= -12 || (vertical >= 12 && vertical >= Math.abs(right))) return "cancel";
  if (right < 12 || right < vertical * 1.5) return "pending";
  return right >= 64 ? "open" : "claim";
}

export function useSidebarSwipe(enabled: boolean, goBack: () => void) {
  return useCallback((pane: HTMLElement | null) => {
    if (!pane || !enabled) return;
    const phoneLayout = window.matchMedia(phoneLayoutQuery);
    let start: SwipeStart | undefined;

    function onTouchStart(event: TouchEvent) {
      start = undefined;
      if (!phoneLayout.matches || event.touches.length !== 1) return;
      const { target } = event;
      if (!(target instanceof Element) || target.closest("button, a, input, select, textarea, [contenteditable], [role='button'], pre, code, dialog, .composer")) return;
      const { clientX, clientY, identifier } = event.touches[0];
      if (isSidebarSwipeStart(clientX)) start = { clientX, clientY, identifier, claimed: false };
    }

    function onTouchMove(event: TouchEvent) {
      if (!start) return;
      const touch = event.touches[0];
      if (!event.cancelable || event.touches.length !== 1 || touch.identifier !== start.identifier) {
        start = undefined;
        return;
      }
      const progress = sidebarSwipeProgress(start, touch);
      if (progress === "cancel") start = undefined;
      else if (start.claimed || progress !== "pending") {
        event.preventDefault();
        start.claimed = event.defaultPrevented;
      }
    }

    function onTouchEnd(event: TouchEvent) {
      const origin = start;
      start = undefined;
      const touch = event.changedTouches[0];
      if (!origin?.claimed || !phoneLayout.matches || event.touches.length !== 0 || touch?.identifier !== origin.identifier
        || window.getSelection()?.isCollapsed === false) return;
      if (sidebarSwipeProgress(origin, touch) === "open") goBack();
    }

    function onTouchCancel() { start = undefined; }

    pane.addEventListener("touchstart", onTouchStart, { passive: true });
    // Claim only rightward motion. A passive touchmove listener cannot cancel browser panning.
    pane.addEventListener("touchmove", onTouchMove, { passive: false });
    pane.addEventListener("touchend", onTouchEnd, { passive: true });
    pane.addEventListener("touchcancel", onTouchCancel, { passive: true });
    return () => {
      pane.removeEventListener("touchstart", onTouchStart);
      pane.removeEventListener("touchmove", onTouchMove);
      pane.removeEventListener("touchend", onTouchEnd);
      pane.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [enabled, goBack]);
}
