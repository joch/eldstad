import { useLayoutEffect } from "react";

export function useChatViewport() {
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;

    const touch = window.matchMedia("(pointer: coarse)");
    const root = document.documentElement;
    let update = 0;

    function clearKeyboardViewport() {
      delete root.dataset.chatKeyboard;
      root.style.removeProperty("--chat-viewport-height");
      root.style.removeProperty("--chat-viewport-top");
    }

    function fitViewport() {
      update = 0;
      const composing = document.activeElement?.closest(".composer, .guest-composer");
      if (!viewport || !touch.matches || !composing || viewport.scale !== 1 || window.innerHeight - viewport.height < 80) {
        clearKeyboardViewport();
        return;
      }

      // On iOS the keyboard resizes and can pan the visual viewport without changing 100dvh.
      root.style.setProperty("--chat-viewport-height", `${viewport.height}px`);
      root.style.setProperty("--chat-viewport-top", `${viewport.offsetTop}px`);
      root.dataset.chatKeyboard = "";
    }

    function scheduleFit() {
      if (!update) update = requestAnimationFrame(fitViewport);
    }

    scheduleFit();
    viewport.addEventListener("resize", scheduleFit);
    viewport.addEventListener("scroll", scheduleFit);
    document.addEventListener("focusin", scheduleFit);
    document.addEventListener("focusout", scheduleFit);
    return () => {
      cancelAnimationFrame(update);
      viewport.removeEventListener("resize", scheduleFit);
      viewport.removeEventListener("scroll", scheduleFit);
      document.removeEventListener("focusin", scheduleFit);
      document.removeEventListener("focusout", scheduleFit);
      clearKeyboardViewport();
    };
  }, []);
}
