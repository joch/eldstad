import { firstMessageLink, type MessageReference, type WorkspaceRole } from "@eldstad/protocol";
import { sql } from "kysely";
import type { Database } from "./database-schema.js";
import { RequestError } from "./request-error.js";

export function restrictsCommunityMember(communityMode: boolean, role: WorkspaceRole) {
  return communityMode && role === "member";
}

export function checkCommunityMessage(body: string, references: MessageReference[], channelAgents?: ReadonlySet<string>) {
  if (firstMessageLink(body, references)) throw new RequestError(403, "Only staff can post links in this community.");
  if (references.some(({ kind }) => kind === "role")) throw new RequestError(403, "Only staff can mention roles in this community.");
  if (references.some(({ kind, id }) => kind === "agent" && !channelAgents?.has(id))) {
    throw new RequestError(403, "Members can mention enabled channel agents assigned to this channel.");
  }
  const people = new Set(references.filter(({ kind }) => kind === "user").map(({ id }) => id));
  if (people.size > 3) throw new RequestError(403, "Mention up to three people per community message.");
}

export async function consumeCommunityPost(database: Database, workspaceId: string, userId: string) {
  // One row per member across conversations. PostgreSQL serializes simultaneous
  // sends on the row, and the credit is spent only if the message also commits.
  const result = await sql`
    insert into community_post_limits (workspace_id, user_id, credit, updated_at)
    values (${workspaceId}, ${userId}, 7, clock_timestamp())
    on conflict (workspace_id, user_id) do update
    set credit = least(8, community_post_limits.credit
      + greatest(0, extract(epoch from clock_timestamp() - community_post_limits.updated_at)) / 10) - 1,
      updated_at = clock_timestamp()
    where community_post_limits.credit
      + greatest(0, extract(epoch from clock_timestamp() - community_post_limits.updated_at)) / 10 >= 1
    returning user_id
  `.execute(database);
  if (!result.rows.length) throw new RequestError(429, "You’re posting too quickly. Try again in a few seconds.");
}
