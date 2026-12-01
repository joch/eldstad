import { useEffect, useRef, useState } from "react";
import type { ChatTypingEvent } from "@eldstad/protocol";
import { api } from "./api";
import { createTypingPublisher } from "./typing-publisher";
import type { WorkspaceLive } from "./workspace-live";

type TypingScope = { channelId: string; threadId: string | null };
export type ComposerTyping = TypingScope & { live: WorkspaceLive; ownId: string; canPublish: () => boolean };

export function useTypingPublisher(typing?: ComposerTyping) {
  const channelId = typing?.channelId;
  const threadId = typing?.threadId;
  const canPublish = typing?.canPublish;
  const publisher = useRef<ReturnType<typeof createTypingPublisher>>(undefined);

  useEffect(() => {
    if (!channelId || threadId === undefined || !canPublish) return;
    const sourceId = crypto.randomUUID();
    const current = createTypingPublisher((active) => api.publishTyping({ channelId, threadId, sourceId, active }),
      () => !document.hidden && canPublish());
    publisher.current = current;
    function stopIfHidden() {
      if (document.hidden) current.stop();
    }
    document.addEventListener("visibilitychange", stopIfHidden);
    return () => {
      current.stop();
      publisher.current = undefined;
      document.removeEventListener("visibilitychange", stopIfHidden);
    };
  }, [channelId, threadId, canPublish]);

  return publisher;
}

function activityText(actors: ChatTypingEvent["actor"][], kind: ChatTypingEvent["actor"]["kind"], verb: string) {
  const names = actors.filter((actor) => actor.kind === kind).map(({ name }) => name);
  if (!names.length) return "";
  if (names.length === 1) return `${names[0]} is ${verb}…`;
  if (names.length === 2) return `${names.join(" and ")} are ${verb}…`;
  const others = names.length - 2;
  return `${names.slice(0, 2).join(", ")} and ${others} ${others === 1 ? "other" : "others"} are ${verb}…`;
}

export function ConversationTyping({ channelId, threadId, ownId, live }: TypingScope & { ownId: string; live: WorkspaceLive }) {
  const [text, setText] = useState("");

  useEffect(() => {
    const active = new Map<string, { actor: ChatTypingEvent["actor"]; expiresAt: number }>();
    let timer: number | undefined;

    function update() {
      window.clearTimeout(timer);
      const now = performance.now();
      let nextExpiry = Infinity;
      for (const [id, event] of active) {
        if (event.expiresAt <= now) active.delete(id);
        else nextExpiry = Math.min(nextExpiry, event.expiresAt);
      }
      if (Number.isFinite(nextExpiry)) timer = window.setTimeout(update, nextExpiry - now);
      const actors = [...active.values()].map(({ actor }) => actor);
      setText([activityText(actors, "person", "typing"), activityText(actors, "agent", "working")].filter(Boolean).join(" "));
    }

    const unsubscribe = live.subscribeTyping((event) => {
      if (!event) active.clear();
      else {
        const { actor } = event;
        if (event.channelId !== channelId || event.threadId !== threadId || actor.kind === "person" && actor.id === ownId) return;
        const id = `${actor.kind}:${actor.id}`;
        if (event.active) active.set(id, { actor, expiresAt: performance.now() + event.ttlMs });
        else if (!active.delete(id)) return;
      }
      update();
    });
    update();
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
    };
  }, [channelId, threadId, ownId, live]);

  return <div className="conversation-typing" role="status">{text}</div>;
}
