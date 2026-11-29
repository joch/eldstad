import { useId, useRef } from "react";
import type { ChatPerson } from "@eldstad/protocol";
import { Avatar } from "./avatar";
import { ChatIcon } from "./chat-icons";

export function GroupParticipants({ participants, ownId, onAddPeople }: {
  participants: ChatPerson[];
  ownId: string;
  onAddPeople?: (recipients: string[], opener: HTMLButtonElement | null) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  return <>
    <button type="button" className="text-button direct-participants-button" aria-haspopup="dialog" ref={opener}
      onClick={() => dialog.current?.showModal()}>{participants.length} people</button>
    <dialog className="members-dialog direct-participants-dialog" ref={dialog} aria-labelledby={titleId}
      onClick={(event) => { if (event.target === event.currentTarget) dialog.current?.close(); }}
      onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}>
      <div className="members-dialog-content">
        <header className="members-dialog-header">
          <h2 id={titleId}>Conversation participants</h2>
          <button type="button" className="icon-button" autoFocus aria-label="Close participants"
            onClick={() => dialog.current?.close()}><ChatIcon name="close" /></button>
        </header>
        <ul aria-label="Participants">
          {participants.map(({ id, name, avatarId }) => <li key={id}>
            <Avatar name={name} avatarId={avatarId} own={id === ownId} /><span>{name}{id === ownId && " (you)"}</span>
          </li>)}
        </ul>
        {onAddPeople && <button type="button" className="secondary" aria-haspopup="dialog" onClick={() => {
          dialog.current?.close();
          onAddPeople(participants.filter(({ id }) => id !== ownId).map(({ id }) => id), opener.current);
        }}>Add people…</button>}
      </div>
    </dialog>
  </>;
}
