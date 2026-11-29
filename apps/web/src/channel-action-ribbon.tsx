import { useLayoutEffect, useRef, useState } from "react";
import type { ChannelSupportWorkflow } from "@eldstad/protocol";
import { ActionMenu } from "./action-menu";
import { ChatIcon } from "./chat-icons";
import "./channel-action-ribbon.css";

export function ChannelActionRibbon({ actions, disabled, onSelect }: {
  actions: ChannelSupportWorkflow[];
  disabled: boolean;
  onSelect: (action: ChannelSupportWorkflow, opener: HTMLElement) => void;
}) {
  const row = useRef<HTMLDivElement>(null);
  const measurements = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLElement>(null);
  const [visibleCount, setVisibleCount] = useState(0);
  const labelKey = JSON.stringify(actions.map(({ label }) => label));

  useLayoutEffect(() => {
    const container = row.current;
    const sizes = measurements.current;
    if (!container || !sizes) return;

    function fitActions() {
      if (!container || !sizes) return;
      const widths = Array.from(sizes.children, (child) => child.getBoundingClientRect().width);
      const moreWidth = widths.pop() ?? 0;
      const gap = Number.parseFloat(getComputedStyle(sizes).columnGap);
      const available = container.getBoundingClientRect().width;
      const total = widths.reduce((sum, width) => sum + width, 0) + gap * (widths.length - 1);
      if (total <= available) {
        setVisibleCount(widths.length);
        return;
      }

      let remaining = available - moreWidth;
      let count = 0;
      for (const width of widths) {
        remaining -= width + gap;
        if (remaining < 0) break;
        count += 1;
      }
      setVisibleCount(count);
    }

    fitActions();
    const observer = new ResizeObserver(fitActions);
    observer.observe(container);
    observer.observe(sizes);
    return () => observer.disconnect();
  }, [labelKey]);

  if (actions.length === 0) return null;
  const overflow = actions.slice(visibleCount);
  const moreLabel = <>More <ChatIcon name="chevronDown" /></>;

  return <div className="channel-action-ribbon" role="group" aria-label="Workflow actions">
    <div className="channel-action-ribbon-row" ref={row}>
      {actions.slice(0, visibleCount).map((action, index) => <button key={action.id}
        className={`channel-action-ribbon-button${index === 0 ? " channel-action-ribbon-first" : ""}`}
        type="button" aria-haspopup="dialog" disabled={disabled}
        onClick={(event) => onSelect(action, event.currentTarget)}>{action.label}</button>)}
      {overflow.length > 0 && <ActionMenu kind="workflowRibbon" openerRef={more} trigger={moreLabel}>
        {(close) => overflow.map((action) => <button key={action.id} type="button" aria-haspopup="dialog" disabled={disabled}
          onClick={() => {
            const opener = more.current;
            if (!opener) return;
            close();
            onSelect(action, opener);
          }}>{action.label}</button>)}
      </ActionMenu>}
      <div className="channel-action-ribbon-measure" aria-hidden="true">
        <div className="channel-action-ribbon-row" ref={measurements}>
          {actions.map((action) => <span key={action.id} className="channel-action-ribbon-button">{action.label}</span>)}
          <span className="channel-action-ribbon-button channel-action-ribbon-more">{moreLabel}</span>
        </div>
      </div>
    </div>
  </div>;
}
