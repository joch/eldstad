import { useId, useLayoutEffect, useRef } from "react";
import type { ReactNode } from "react";
import { ChatIcon } from "./chat-icons";
import "./channel-agent-workflow.css";

export function ChannelWorkflowDialog({ title, channelName, busy, wide, className = "", onClose, children }: {
  title: string; channelName: string; busy?: boolean; wide?: boolean; className?: string; onClose: () => void; children: ReactNode;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return <dialog className={`channel-details-dialog channel-workflow-dialog${wide ? " channel-workflow-dialog-wide" : ""} ${className}`}
    ref={dialog} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}
    onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}>
    <div className="channel-details-sheet">
      <header className="channel-details-header">
        <span className="channel-details-mark"><ChatIcon name="agent" /></span>
        <div><h2 id={titleId}>{title}</h2><p>#{channelName}</p></div>
        <button type="button" className="icon-button" aria-label="Close" disabled={busy} onClick={onClose}>
          <ChatIcon name="close" />
        </button>
      </header>
      <div className="channel-workflow-panel">{children}</div>
    </div>
  </dialog>;
}
