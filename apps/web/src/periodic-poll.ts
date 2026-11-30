export function nextPollDelay(interval: number, random = Math.random) {
  return Math.round(interval * (0.8 + random() * 0.4));
}

export function startPeriodicPoll(refresh: () => void, delay: () => number) {
  let timer = setTimeout(tick, delay());

  function tick() {
    timer = setTimeout(tick, delay());
    refresh();
  }

  return () => clearTimeout(timer);
}
