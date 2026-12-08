import { useId, useLayoutEffect, useRef } from "react";
import type { ForumTag } from "@eldstad/protocol";
import { ChatIcon } from "./chat-icons";
import "./forum-tag-picker.css";

export function ForumTagPicker({ tags, tagId, anchor, onSelect, onClose }: {
  tags: ForumTag[];
  tagId?: string;
  anchor: HTMLElement | null;
  onSelect: (id?: string) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    const viewport = window.visualViewport;

    function position() {
      if (!element || !anchor?.isConnected) return;
      const { bottom, right } = anchor.getBoundingClientRect();
      const margin = 12;
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const width = viewport?.width ?? window.innerWidth;
      const height = viewport?.height ?? window.innerHeight;
      const dialogWidth = element.offsetWidth;
      const x = Math.max(left + margin, Math.min(right - dialogWidth, left + width - dialogWidth - margin));
      const y = Math.max(top + margin, Math.min(bottom + 8, top + height - 250));
      element.style.setProperty("--forum-tag-picker-left", `${x}px`);
      element.style.setProperty("--forum-tag-picker-top", `${y}px`);
    }

    position();
    element.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
    window.addEventListener("resize", position);
    viewport?.addEventListener("resize", position);
    return () => {
      window.removeEventListener("resize", position);
      viewport?.removeEventListener("resize", position);
      element.close();
    };
  }, [anchor]);

  function dismiss() {
    dialog.current?.close();
    onClose();
  }

  function choose(id?: string) {
    dialog.current?.close();
    onSelect(id);
  }

  return <dialog className="forum-tag-picker" ref={dialog} aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); event.stopPropagation(); dismiss(); }}
      onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
      onClick={(event) => { if (event.target === event.currentTarget) dismiss(); }}>
    <header className="forum-tag-picker-header">
      <h2 id={titleId}>Tags</h2>
      <button type="button" className="icon-button" aria-label="Close tags" onClick={dismiss}><ChatIcon name="close" /></button>
    </header>
    <div className="forum-tag-picker-options">
      <button type="button" aria-pressed={tagId === undefined} onClick={() => choose()}>
        <span>All tags</span>{tagId === undefined && <ChatIcon name="check" />}
      </button>
      {tags.map(({ id, name }) => <button key={id} type="button" aria-pressed={tagId === id} onClick={() => choose(id)}>
        <span>{name}</span>{tagId === id && <ChatIcon name="check" />}
      </button>)}
    </div>
  </dialog>;
}
