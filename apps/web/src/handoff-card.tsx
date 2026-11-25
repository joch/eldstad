import { useRef, useState } from "react";
import type { ChatHandoff } from "@eldstad/protocol";
import { SafeLink } from "./safe-link";

export const HANDOFF_LABELS = { pending: "Waiting for pickup", picked_up: "Picked up", replied: "Replied" };

export function HandoffCard({ handoff, ownId, publicOrigin }: { handoff: ChatHandoff; ownId: string; publicOrigin: string }) {
  const [copyStatus, setCopyStatus] = useState<"copied" | "manual">();
  const promptField = useRef<HTMLTextAreaElement>(null);
  const isRecipient = handoff.recipient.id === ownId;
  const url = new URL(`/handoffs/${encodeURIComponent(handoff.id)}`, publicOrigin);
  const prompt = `Use Eldstad to pick up this handoff. Follow the request on the card and post your answer in the same thread.\n${url.href}`;

  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("manual");
      requestAnimationFrame(() => {
        promptField.current?.focus();
        promptField.current?.select();
      });
    }
  }

  return (
    <section className="handoff-card" id={`handoff-${handoff.id}`} tabIndex={-1} aria-label={`Agent handoff for ${handoff.recipient.name}`}>
      <div className="handoff-heading">
        <strong>Agent handoff</strong>
        <span className="handoff-state" data-state={handoff.state} role="status">{HANDOFF_LABELS[handoff.state]}</span>
      </div>
      <p className="handoff-recipient">For <strong>{handoff.recipient.name}’s agent</strong></p>
      <p className="handoff-request">{handoff.request}</p>
      <p className="handoff-summary">{handoff.summary}</p>
      {handoff.references.length > 0 && <ul className="handoff-references" aria-label="Handoff references">
        {handoff.references.map((reference, index) => <li key={index}><SafeLink href={reference} text={reference} /></li>)}
      </ul>}
      {handoff.pickedUpBy && <p className="handoff-pickup">{handoff.pickedUpBy.name} picked up the handoff.</p>}
      {isRecipient && handoff.state !== "replied" && <div className="handoff-prompt">
        <button type="button" className="text-button" onClick={() => void copyPrompt()}>Copy pickup prompt</button>
        {copyStatus === "manual" && <textarea ref={promptField} aria-label="Pickup prompt" readOnly value={prompt} rows={4} />}
        {copyStatus && <p role="status">{copyStatus === "copied" ? "Copied. Paste it into your agent session." : "Copy the selected prompt into your agent session."}</p>}
      </div>}
    </section>
  );
}
