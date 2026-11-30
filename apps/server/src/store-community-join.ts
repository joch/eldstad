import { communityPolicyTextLimit, normalizeCommunityLink } from "@eldstad/protocol";
import type { CommunityPolicyKind, WorkspaceCommunityJoinPage, WorkspaceCommunityJoinSettings,
  WorkspaceCommunityLinks, WorkspaceCommunityPolicyPage } from "@eldstad/protocol";
import type { Selectable } from "kysely";
import type { Database, Tables } from "./database-schema.js";
import { RequestError } from "./request-error.js";
import { workspaceForRole } from "./store-access.js";
import { communityInviteWorkspace } from "./store-signup.js";

const linkColumns = ["community_rules_url", "community_privacy_url", "community_abuse_contact_url"] as const;
const policyColumns = ["community_rules_text", "community_privacy_text"] as const;
type JoinLinksRow = Pick<Selectable<Tables["workspaces"]>, typeof linkColumns[number]>;
type JoinSettingsRow = JoinLinksRow & Pick<Selectable<Tables["workspaces"]>, typeof policyColumns[number]>;

function linksOf(row: JoinLinksRow): WorkspaceCommunityLinks {
  return {
    ...(row.community_rules_url && { rulesUrl: row.community_rules_url }),
    ...(row.community_privacy_url && { privacyUrl: row.community_privacy_url }),
    ...(row.community_abuse_contact_url && { abuseContactUrl: row.community_abuse_contact_url }),
  };
}

function settingsOf(row: JoinSettingsRow): WorkspaceCommunityJoinSettings {
  return {
    ...linksOf(row),
    ...(row.community_rules_text && { rulesText: row.community_rules_text }),
    ...(row.community_privacy_text && { privacyText: row.community_privacy_text }),
  };
}

function validLink(input: string | undefined, error: string, allowEmail = false): string | null {
  const value = input?.trim();
  if (!value) return null;
  const url = normalizeCommunityLink(value, allowEmail);
  if (!url) throw new RequestError(400, error);
  return url;
}

function validPolicyText(input: string, label: string): string | null {
  const normalized = input.replace(/\r\n?/g, "\n");
  if (/[\p{Cc}\p{Cs}]/u.test(normalized.replace(/[\t\n]/g, ""))) {
    throw new RequestError(400, `Enter valid text for ${label}.`);
  }
  const text = normalized.trim();
  if (text.length > communityPolicyTextLimit) {
    throw new RequestError(400, `Use ${communityPolicyTextLimit} characters or fewer for ${label}.`);
  }
  return text || null;
}

function policySource(urlInput: string | undefined, textInput: string | undefined, savedText: string | null, label: string) {
  const url = validLink(urlInput, `Use an HTTPS link for ${label}.`);
  // Link-only clients omit hosted text. Keep it unless they explicitly supply an external URL.
  const text = textInput === undefined ? (url ? null : savedText) : validPolicyText(textInput, label);
  if (url && text) throw new RequestError(400, `Choose either hosted text or an external link for ${label}.`);
  return { url, text };
}

export function communityJoinLinks(database: Database, userId: string): Promise<WorkspaceCommunityJoinSettings> {
  return database.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
    const workspace = await workspaceForRole(transaction, userId, "owner");
    const settings = await transaction.selectFrom("workspaces").select([...linkColumns, ...policyColumns])
      .where("id", "=", workspace.id).executeTakeFirstOrThrow();
    return settingsOf(settings);
  });
}

export function updateCommunityJoinLinks(database: Database, userId: string,
  settings: WorkspaceCommunityJoinSettings): Promise<WorkspaceCommunityJoinSettings> {
  return database.transaction().execute(async (transaction) => {
    const workspace = await workspaceForRole(transaction, userId, "owner", { lock: true });
    const current = await transaction.selectFrom("workspaces").select(policyColumns)
      .where("id", "=", workspace.id).executeTakeFirstOrThrow();
    const rules = policySource(settings.rulesUrl, settings.rulesText, current.community_rules_text, "the community rules");
    const privacy = policySource(settings.privacyUrl, settings.privacyText, current.community_privacy_text, "the privacy notice");
    const next = {
      community_rules_url: rules.url,
      community_privacy_url: privacy.url,
      community_rules_text: rules.text,
      community_privacy_text: privacy.text,
      community_abuse_contact_url: validLink(settings.abuseContactUrl, "Use an HTTPS or mailto link for the abuse contact.", true),
    };
    await transaction.updateTable("workspaces").set(next).where("id", "=", workspace.id).execute();
    return settingsOf(next);
  });
}

function publicCommunity(database: Database) {
  return database.selectFrom("workspaces")
    .where("demo", "=", false).where("community_mode", "=", true).where("default_channel_id", "is not", null);
}

export function communityJoinPage(database: Database, token?: string): Promise<WorkspaceCommunityJoinPage | undefined> {
  return database.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
    const query = publicCommunity(transaction).select(["name", ...linkColumns]).select((eb) => [
      eb("community_rules_text", "is not", null).as("rules_hosted"),
      eb("community_privacy_text", "is not", null).as("privacy_hosted"),
    ]);
    const workspaceId = token === undefined ? undefined : await communityInviteWorkspace(transaction, token);
    if (token !== undefined && !workspaceId) return undefined;
    const result = await (workspaceId ? query.where("id", "=", workspaceId) : query.where("signup_mode", "!=", "invite")).executeTakeFirst();
    return result && {
      name: result.name,
      ...linksOf(result),
      ...(result.rules_hosted && { rulesHosted: true as const }),
      ...(result.privacy_hosted && { privacyHosted: true as const }),
    };
  });
}

export async function communityPolicyPage(database: Database, kind: CommunityPolicyKind): Promise<WorkspaceCommunityPolicyPage | undefined> {
  const column = kind === "rules" ? "community_rules_text" : "community_privacy_text";
  const page = await publicCommunity(database).select(["name", column]).executeTakeFirst();
  const text = page?.[column];
  return page && text ? { name: page.name, text } : undefined;
}
