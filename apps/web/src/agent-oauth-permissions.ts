import type { AgentOAuthScope } from "@eldstad/protocol";

export const agentOAuthPermissionLabels: Record<AgentOAuthScope, string> = {
  "mentions:read": "Receive bot mentions",
  "channels:read": "Read channel messages and thread history",
  "channels:write": "Post and reply as this bot in its channels, subject to your posting permissions",
  "threads:reply": "Reply in threads as this bot",
  "handoffs:send": "Send handoffs as this bot",
  "handoffs:pick_up": "Pick up handoffs for the bot’s owner",
};
