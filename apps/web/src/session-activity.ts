// Only foreground input counts. An open tab, live stream or native badge check
// must not keep an unattended workspace signed in.
export function watchSessionActivity(refresh: (signal: AbortSignal) => Promise<void>, page = document) {
  const controller = new AbortController();
  let nextAttempt = 0;
  let pending = false;
  async function active() {
    if (page.hidden || pending || Date.now() < nextAttempt) return;
    pending = true;
    try {
      await refresh(controller.signal);
      nextAttempt = Date.now() + 60 * 60_000;
    } catch {
      // A network interruption isn't a sign-out. Retry on later input.
      nextAttempt = Date.now() + 60_000;
    } finally {
      pending = false;
    }
  }
  for (const event of ["pointerdown", "keydown", "wheel"]) {
    page.addEventListener(event, active, { capture: true, passive: true, signal: controller.signal });
  }
  return () => controller.abort();
}
