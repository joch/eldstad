import { useEffect, useState } from "react";

type ReconnectNotice = "connecting" | "reconnecting" | "offline";

const connectingDelay = 1_200;
const bannerDelay = 6_000;

export function watchReconnectNotice(publish: (notice?: ReconnectNotice) => void, page = document, browser = window) {
  let connectingTimer: ReturnType<typeof setTimeout> | undefined;
  let bannerTimer: ReturnType<typeof setTimeout> | undefined;
  let bannerShown = false;

  function cancelTimers() {
    clearTimeout(connectingTimer);
    clearTimeout(bannerTimer);
  }

  function update() {
    cancelTimers();
    if (page.hidden) {
      if (!bannerShown) publish();
      return;
    }
    if (!browser.navigator.onLine) {
      bannerShown = true;
      publish("offline");
    } else if (bannerShown) {
      publish("reconnecting");
    } else {
      publish();
      connectingTimer = setTimeout(() => publish("connecting"), connectingDelay);
      bannerTimer = setTimeout(() => {
        bannerShown = true;
        publish("reconnecting");
      }, bannerDelay);
    }
  }

  page.addEventListener("visibilitychange", update);
  browser.addEventListener("offline", update);
  browser.addEventListener("online", update);
  update();
  return () => {
    cancelTimers();
    page.removeEventListener("visibilitychange", update);
    browser.removeEventListener("offline", update);
    browser.removeEventListener("online", update);
  };
}

export function useReconnectNotice(channelId: string | undefined) {
  const [notice, setNotice] = useState<{ channelId: string; phase: ReconnectNotice }>();
  useEffect(() => {
    if (!channelId) {
      setNotice(undefined);
      return;
    }
    return watchReconnectNotice((phase) => setNotice(phase ? { channelId, phase } : undefined));
  }, [channelId]);
  return notice?.channelId === channelId ? notice?.phase : undefined;
}
