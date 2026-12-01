export function createTypingPublisher(send: (active: boolean) => Promise<unknown>, canSend: () => boolean, now = Date.now) {
  let sending = false;
  let reported = false;
  let desired = false;
  let lastReport = -Infinity;
  let lastEdit = -Infinity;

  async function publish() {
    if (sending) return;
    const active = desired;
    if (active) {
      const time = now();
      if (!canSend() || time - lastEdit >= 3_000 || reported && time - lastReport < 3_000) return;
      lastReport = time;
    } else if (!reported) return;

    sending = true;
    reported = active;
    try { await send(active); } catch { /* The indicator expires even if this signal fails. */ }
    sending = false;
    if (desired !== active || lastEdit > lastReport) void publish();
  }

  function stop() {
    desired = false;
    void publish();
  }

  return {
    input(text: string) {
      if (!text.trim()) { stop(); return; }
      lastEdit = now();
      desired = true;
      void publish();
    },
    stop,
  };
}
