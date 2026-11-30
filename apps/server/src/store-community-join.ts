import { normalizeCommunityLink, type WorkspaceCommunityJoinPage, type WorkspaceCommunityLinks } from "@eldstad/protocol";
import type { Selectable } from "kysely";
import type { Database, Tables } from "./database-schema.js";
import { RequestError } from "./request-error.js";
import { workspaceForRole } from "./store-access.js";
import { communityInviteWorkspace } from "./store-signup.js";

const linkColumns = ["community_rules_url", "community_privacy_url", "community_abuse_contact_url"] as const;
type JoinLinksRow = Pick<Selectable<Tables["workspaces"]>, typeof linkColumns[number]>;

function linksOf(row: JoinLinksRow): WorkspaceCommunityLinks {
  return {
    ...(row.community_rules_url && { rulesUrl: row.community_rules_url }),
    ...(row.community_privacy_url && { privacyUrl: row.community_privacy_url }),
    ...(row.community_abuse_contact_url && { abuseContactUrl: row.community_abuse_contact_url }),
  };
}

function validLink(input: string | undefined, error: string, allowEmail = false): string | null {
  const value = input?.trim();
  if (!value) return null;
  const url = normalizeCommunityLink(value, allowEmail);
  if (!url) throw new RequestError(400, error);
  return url;
}

export function communityJoinLinks(database: Database, userId: string): Promise<WorkspaceCommunityLinks> {
  return database.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
    const workspace = await workspaceForRole(transaction, userId, "owner");
    const links = await transaction.selectFrom("workspaces").select(linkColumns).where("id", "=", workspace.id).executeTakeFirstOrThrow();
    return linksOf(links);
  });
}

export function updateCommunityJoinLinks(database: Database, userId: string, links: WorkspaceCommunityLinks): Promise<WorkspaceCommunityLinks> {
  return database.transaction().execute(async (transaction) => {
    const workspace = await workspaceForRole(transaction, userId, "owner", { lock: true });
    const next = {
      community_rules_url: validLink(links.rulesUrl, "Use an HTTPS link for the community rules."),
      community_privacy_url: validLink(links.privacyUrl, "Use an HTTPS link for the privacy notice."),
      community_abuse_contact_url: validLink(links.abuseContactUrl, "Use an HTTPS or mailto link for the abuse contact.", true),
    };
    await transaction.updateTable("workspaces").set(next).where("id", "=", workspace.id).execute();
    return linksOf(next);
  });
}

export function communityJoinPage(database: Database, token?: string): Promise<WorkspaceCommunityJoinPage | undefined> {
  return database.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
    const query = transaction.selectFrom("workspaces").select(["name", ...linkColumns])
      .where("demo", "=", false).where("community_mode", "=", true).where("default_channel_id", "is not", null);
    const workspaceId = token === undefined ? undefined : await communityInviteWorkspace(transaction, token);
    if (token !== undefined && !workspaceId) return undefined;
    const result = await (workspaceId ? query.where("id", "=", workspaceId) : query.where("signup_mode", "!=", "invite")).executeTakeFirst();
    return result && { name: result.name, ...linksOf(result) };
  });
}
