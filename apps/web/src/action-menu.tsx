import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { copyLink } from "./copy-link";
import { ChatIcon } from "./chat-icons";

const menus = {
  message: { container: "message-menu", trigger: "message-action", panel: "message-menu-items", label: "Message actions", icon: "more" },
  channel: { container: "channel-menu", trigger: "icon-button channel-menu-trigger", panel: "message-menu-items channel-menu-items", label: "Channel actions", icon: "more" },
  workflowRibbon: { container: "channel-action-overflow", trigger: "channel-menu-trigger channel-action-ribbon-button channel-action-ribbon-more", panel: "message-menu-items channel-action-ribbon-menu", label: "More workflow actions", icon: "chevronDown" },
  thread: { container: "channel-menu", trigger: "icon-button channel-menu-trigger", panel: "message-menu-items channel-menu-items", label: "Thread actions", icon: "more" },
  personalAgent: { container: "channel-menu", trigger: "icon-button channel-menu-trigger", panel: "message-menu-items channel-menu-items", label: "Agent options", icon: "more" },
  account: { container: "account-menu", trigger: "account-name", panel: "message-menu-items account-menu-items", label: "Account menu", icon: "chevronDown" },
} as const;

export function ActionMenu({ kind, children, openerRef, trigger, triggerLabel }: {
  kind: keyof typeof menus; children: (close: () => void) => ReactNode;
  openerRef?: RefObject<HTMLElement | null>;
  trigger?: ReactNode;
  triggerLabel?: string;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const localSummary = useRef<HTMLElement>(null);
  const summary = openerRef ?? localSummary;
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const menu = menus[kind];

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
    <details className={menu.container} ref={details}
      onToggle={({ currentTarget }) => setOpen(currentTarget.open)} onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.stopPropagation();
        close(true);
      }}>
      <summary className={menu.trigger} aria-label={triggerLabel ?? menu.label} title={triggerLabel ?? menu.label} ref={summary}>
        {trigger ?? <ChatIcon name={menu.icon} />}
      </summary>
      {open && <div className={menu.panel} ref={panel} role="group" aria-label={menu.label}>
        {children(() => close(true))}
      </div>}
    </details>
  );
}

export function CopyLinkAction({ url, target }: { url: string; target: "message" | "channel" }) {
  const [copyStatus, setCopyStatus] = useState<"copied" | "manual">();
  const copyField = useRef<HTMLInputElement>(null);

  async function handleCopy() {
    if (await copyLink(url, navigator.clipboard, document)) {
      setCopyStatus("copied");
    } else {
      setCopyStatus("manual");
      requestAnimationFrame(() => {
        copyField.current?.focus();
        copyField.current?.select();
      });
    }
  }

  const channel = target === "channel";
  return <>
    <button type="button" onClick={() => void handleCopy()}><ChatIcon name="link" /> {copyStatus === "copied"
      ? "Link copied" : channel ? "Copy channel link" : "Copy link"}</button>
    {copyStatus === "copied" && <span className="sr-only" role="status">{channel ? "Channel" : "Message"} link copied.</span>}
    {copyStatus === "manual" && <>
      <span className="manual-copy-hint" role="status">Copy this link manually</span>
      <input ref={copyField} type="url" aria-label={channel ? "Channel link" : "Message link"} value={url} readOnly />
    </>}
  </>;
}
