import { agentOAuthScopes, type AgentOAuthGrant, type AgentOAuthScope, type AgentScope } from "@eldstad/protocol";
import { sql, type Selectable } from "kysely";
import type { Tables } from "./database-schema.js";
import type { AgentPrincipal } from "./store.js";

export type AgentOAuthGrantInput = { agentId: string; clientId: string; clientName: string; scopes: readonly AgentOAuthScope[] };

export type VerifiedAgentOAuthAccess = {
  grantId: string;
  ownerId: string;
  clientId: string;
  scopes: readonly string[];
  expiresAt: Date;
};

export function agentOAuthGrantOf(row: Pick<Selectable<Tables["agent_oauth_grants"]>,
  "id" | "agent_id" | "client_id" | "client_name" | "scopes" | "created_at">): AgentOAuthGrant {
  return { id: row.id, agentId: row.agent_id, clientId: row.client_id, clientName: row.client_name,
    scopes: row.scopes, createdAt: row.created_at.toISOString() };
}

export function effectiveAgentOAuthScopes(granted: readonly AgentOAuthScope[], tokenScopes: readonly string[]): AgentScope[] {
  const scopes: AgentScope[] = agentOAuthScopes.filter((scope) => granted.includes(scope) && tokenScopes.includes(scope));
  if (scopes.includes("channels:read")) scopes.push("threads:read");
  return scopes;
}

// OAuth access claims and agent grants are checked independently. The store uses
// the same predicate for tools and each event batch, including on open streams.
export function liveAgentCredential(agent: AgentPrincipal, scope: AgentScope) {
  if (agent.oauth) {
    const { grantId, clientId, expiresAt } = agent.oauth;
    const grantScope = scope === "threads:read" ? "channels:read" : scope;
    return sql<boolean>`exists (
      select 1 from agent_oauth_grants credential
      where credential.id = ${grantId} and credential.agent_id = agents.id and credential.client_id = ${clientId}
        and credential.revoked_at is null and ${grantScope} = any(credential.scopes)
        and ${expiresAt} > clock_timestamp()
    )`;
  }
  const staticScope = scope === "mentions:read" ? "channels:read" : scope;
  return sql<boolean>`agents.secret_digest = ${agent.credentialDigest} and agents.revoked_at is null and ${staticScope} = any(agents.scopes)`;
}
