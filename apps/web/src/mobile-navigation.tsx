import type { Ref } from "react";
import { ChatIcon } from "./chat-icons";

export type MobileTab = "home" | "dms" | "activity";

export function MobileNavigation({ active, unreadDirect, unreadActivity, onSelect, onSearch, searchButton }: {
  active: MobileTab;
  unreadDirect: number;
  unreadActivity: number;
  onSelect: (tab: MobileTab) => void;
  onSearch: (opener: HTMLButtonElement) => void;
  searchButton: Ref<HTMLButtonElement>;
}) {
  const tabs = [
    { id: "home", label: "Home", icon: "home" },
    { id: "dms", label: "Messages", icon: "messages", count: unreadDirect, unit: "conversation" },
    { id: "activity", label: "Activity", icon: "inbox", count: unreadActivity, unit: "item" },
  ] as const;

  return <nav className="mobile-navigation" aria-label="Workspace navigation">
    {tabs.map(({ id, label, icon, ...badge }) => {
      const count = "count" in badge ? badge.count : 0;
      return <button key={id} type="button" aria-current={active === id ? "page" : undefined}
        aria-label={count > 0 && "unit" in badge ? `${label}, ${count} unread ${badge.unit}${count === 1 ? "" : "s"}` : undefined}
        onClick={() => onSelect(id)}>
        <span className="mobile-navigation-icon">
          <ChatIcon name={icon} />
          {count > 0 && <span className="activity-badge" aria-hidden="true" data-count={count > 99 ? "99+" : count} />}
        </span>
        {label}
      </button>;
    })}
    <button type="button" aria-haspopup="dialog" ref={searchButton} onClick={(event) => onSearch(event.currentTarget)}>
      <span className="mobile-navigation-icon"><ChatIcon name="search" /></span>
      Search
    </button>
  </nav>;
}
