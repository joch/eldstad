import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChatIcon } from "./chat-icons";
import { webUrl, type MessageFormat } from "./message-format";
import "./composer-format.css";

export function ComposerFormatMenu({ disabled, onFormat }: {
  disabled: boolean;
  onFormat: (format: MessageFormat) => void;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";

  function place(trigger: HTMLButtonElement) {
    const { clientWidth, clientHeight } = document.documentElement;
    const { right, top, bottom } = trigger.getBoundingClientRect();
    if (!menu.current) return;
    menu.current.style.right = `${Math.max(8, Math.min(clientWidth - right, clientWidth - 218))}px`;
    menu.current.style.top = top < 220 ? `${bottom + 6}px` : "auto";
    menu.current.style.bottom = top < 220 ? "auto" : `${clientHeight - top + 6}px`;
  }

  function choose(format: MessageFormat) {
    menu.current?.hidePopover();
    onFormat(format);
  }

  return <>
    <button type="button" className="composer-format-trigger" title="Format" aria-label="Format" disabled={disabled}
      popoverTarget={id} onClick={(event) => place(event.currentTarget)}><span aria-hidden="true">Aa</span></button>
    <div id={id} className="composer-format-menu" popover="auto" ref={menu} role="group" aria-label="Text formatting"
      onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}>
      <button type="button" onClick={() => choose("bold")}><b aria-hidden="true">B</b> Bold <kbd>{modifier}B</kbd></button>
      <button type="button" onClick={() => choose("italic")}><i aria-hidden="true">I</i> Italic <kbd>{modifier}I</kbd></button>
      <button type="button" onClick={() => choose("link")}><ChatIcon name="link" /> Link <kbd>{modifier}{modifier === "⌘" ? "⇧" : "Shift+"}K</kbd></button>
      <button type="button" onClick={() => choose("code")}><code aria-hidden="true">&lt;/&gt;</code> Code</button>
    </div>
  </>;
}

export function ComposerLinkDialog({ selected, onClose, onInsert }: {
  selected: string;
  onClose: () => void;
  onInsert: (label: string, href: string, closeDialog: () => void) => string | undefined;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const urlInput = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(selected.replace(/[\r\n]+/g, " ").trim());
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const href = webUrl(url.trim());

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    urlInput.current?.focus();
    return () => element?.close();
  }, []);

  return createPortal(<dialog className="composer-link-dialog" ref={dialog} aria-labelledby={id} onCancel={(event) => {
    event.preventDefault();
    event.stopPropagation();
    onClose();
  }} onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <form onSubmit={(event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!href) return;
      const failure = onInsert(text.trim() || url.trim(), href, () => dialog.current?.close());
      if (failure) setError(failure);
    }}>
      <h2 id={id}>Add a link</h2>
      <label>URL <input ref={urlInput} value={url} onChange={(event) => setUrl(event.target.value)}
        inputMode="url" autoCapitalize="off" autoCorrect="off" spellCheck={false} placeholder="https://example.com" /></label>
      <label>Display text <input value={text} onChange={(event) => setText(event.target.value)} placeholder="Use the URL" /></label>
      {url.trim() && !href && <p className="form-error">Enter an HTTP or HTTPS URL.</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="composer-link-actions">
        <button type="button" className="secondary" onClick={onClose}>Cancel</button>
        <button type="submit" className="primary" disabled={!href}>Insert link</button>
      </div>
    </form>
  </dialog>, document.body);
}
