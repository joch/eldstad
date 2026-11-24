import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { ChatIcon } from "./chat-icons";

export function ActionMenu({ kind, children, openerRef }: {
  kind: "reactions" | "message" | "channel"; children: (close: () => void) => ReactNode;
  openerRef?: RefObject<HTMLElement | null>;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const localSummary = useRef<HTMLElement>(null);
  const summary = openerRef ?? localSummary;
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const reactions = kind === "reactions";
  const channel = kind === "channel";
  const label = reactions ? "Add reaction" : channel ? "Channel actions" : "Message actions";

  function close(returnFocus = false) {
    if (details.current) details.current.open = false;
    setOpen(false);
    if (returnFocus) summary.current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    const trigger = summary.current;
    const menu = panel.current;
    if (!open || !trigger || !menu) return;

    function position() {
      if (!trigger || !menu) return;
      const { top, right, bottom } = trigger.getBoundingClientRect();
      const { width, height } = menu.getBoundingClientRect();
      menu.style.left = Math.max(8, Math.min(right - width, window.innerWidth - width - 8)) + "px";
      menu.style.top = (bottom + height + 12 <= window.innerHeight ? bottom + 4 : Math.max(8, top - height - 4)) + "px";
    }

    function closeOnOutsideClick(event: PointerEvent) {
      if (event.target instanceof Node && !details.current?.contains(event.target)) close();
    }

    function closeOnScroll(event: Event) {
      if (event.target instanceof Node && !menu?.contains(event.target)) close();
    }

    position();
    const resize = new ResizeObserver(position);
    resize.observe(menu);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", closeOnScroll, true);
    document.addEventListener("pointerdown", closeOnOutsideClick, true);
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", closeOnScroll, true);
      document.removeEventListener("pointerdown", closeOnOutsideClick, true);
    };
  }, [open, summary]);

  return (
    <details className={reactions ? "reaction-picker" : channel ? "channel-menu" : "message-menu"} ref={details}
      onToggle={({ currentTarget }) => setOpen(currentTarget.open)} onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.stopPropagation();
        close(true);
      }}>
      <summary className={channel ? "icon-button channel-menu-trigger" : "message-action"} aria-label={label} ref={summary}>
        <ChatIcon name={reactions ? "smile" : "more"} />
      </summary>
      {open && <div className={reactions ? "reaction-options" : channel ? "message-menu-items channel-menu-items" : "message-menu-items"} ref={panel}
        role="group" aria-label={reactions ? "Quick reactions" : label}>
        {children(() => close(true))}
      </div>}
    </details>
  );
}

export function CopyLinkAction({ url, target }: { url: string; target: "message" | "channel" }) {
  const [copyStatus, setCopyStatus] = useState<"copied" | "manual">();
  const copyField = useRef<HTMLInputElement>(null);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(url);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("manual");
      requestAnimationFrame(() => {
        copyField.current?.focus();
        copyField.current?.select();
      });
    }
  }

  const channel = target === "channel";
  return <>
    <button type="button" onClick={() => void copyLink()}><ChatIcon name="link" /> {copyStatus === "copied"
      ? "Link copied" : channel ? "Copy channel link" : "Copy link"}</button>
    {copyStatus === "copied" && <span className="sr-only" role="status">{channel ? "Channel" : "Message"} link copied.</span>}
    {copyStatus === "manual" && <input ref={copyField} type="url" aria-label={channel ? "Channel link" : "Message link"} value={url} readOnly />}
  </>;
}
