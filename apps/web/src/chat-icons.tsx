import type { ReactNode } from "react";

const shapes = {
  shield: <path d="M12 3 4 6v5c0 5 3.5 8.5 8 10 4.5-1.5 8-5 8-10V6zM9 12l2 2 4-4" />,
  home: <path d="m3 10 9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z" />,
  messages: <><path d="M16 4H5a2 2 0 0 0-2 2v11l4-3h9a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2Z" /><path d="M21 9v12l-4-3h-6" /></>,
  search: <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4 4" /></>,
  filter: <path d="M4 6h16M7 12h10m-7 6h4" />,
  conversation: <path d="M10 4 7 20M17 4l-3 16M4 9h16M3 15h16" />,
  calendar: <><rect x="4" y="6" width="16" height="14" rx="2" /><path d="M8 4v4m8-4v4M4 11h16" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5m0-8h.01" /></>,
  arrowUp: <path d="M12 20V4m-6 6 6-6 6 6" />,
  chevronDown: <path d="m6 9 6 6 6-6" />,
  chevronLeft: <path d="m15 6-6 6 6 6" />,
  chevronRight: <path d="m9 6 6 6-6 6" />,
  settings: <><path d="M4 6h6m4 0h6M4 12h11m4 0h1M4 18h3m4 0h9" /><circle cx="12" cy="6" r="2" /><circle cx="17" cy="12" r="2" /><circle cx="9" cy="18" r="2" /></>,
  signOut: <path d="M10 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h5m-1-8h11m-4-4 4 4-4 4" />,
  check: <path d="m5 12 4 4 10-10" />,
  people: <><circle cx="9" cy="8" r="3" /><path d="M3 19v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2m2-14a3 3 0 0 1 0 6m4 8v-2a4 4 0 0 0-3-4" /></>,
  agent: <><rect x="4" y="8" width="16" height="12" rx="4" /><path d="M12 4v4M8.5 13.5h.01m7 0h.01M10 16.5h4" /></>,
  sparkles: <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Zm7 10v6m-3-3h6M5 3v4M3 5h4" />,
  inbox: <><path d="m4 4-2 9v5a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-5l-2-9Z" /><path d="M2 13h6l2 3h4l2-3h6" /></>,
  bell: <><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" /><path d="M10 21h4" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  smile: <><path d="M20.8 13.8a9 9 0 1 1-9.6-10.7M8 14a5 5 0 0 0 8 0M9 9h.01M15 9h.01M19 2v6m-3-3h6" /></>,
  more: <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>,
  link: <><path d="m10 13 4-4M8 16l-1 1a3.5 3.5 0 0 1-5-5l4-4a3.5 3.5 0 0 1 5 0" transform="translate(2 2)" /><path d="m14 6 1-1a3.5 3.5 0 0 1 5 5l-4 4a3.5 3.5 0 0 1-5 0" /></>,
  lock: <><rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2" /></>,
  tag: <path d="M4 4h7l9 9-7 7-9-9zm4 4h.01" />,
  unread: <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" /></>,
  bookmark: <path d="M6 20V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v15l-6-4-6 4Z" />,
  pin: <path d="m16 3 5 5-2.5 1-3.5 3.5v3L13.5 17 7 10.5 8.5 9h3L15 5.5 16 3ZM10.25 13.75 4 20" />,
  reply: <path d="M9 14 3 8l6-6M3 8h12a6 6 0 0 1 6 6v5" />,
  edit: <path d="m16 4 4 4M5 19l4-1L20 7a2.8 2.8 0 0 0-4-4L5 14l-1 5z" />,
  trash: <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5m4-5v5" />,
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  photo: <><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="8.5" cy="9" r="1.5" /><path d="m3 17 4-4 3 3 5.5-6 5.5 6" /></>,
  file: <><path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10Z" /><path d="M13 3v7h7M8 14h8m-8 3h6" /></>,
  download: <path d="M12 3v12m-4-4 4 4 4-4M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />,
} satisfies Record<string, ReactNode>;

export function ChatIcon({ name }: { name: keyof typeof shapes }) {
  return <svg className="chat-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{shapes[name]}</svg>;
}

export function GroupAvatar() {
  return <span className="avatar avatar-group" aria-hidden="true"><ChatIcon name="people" /></span>;
}
