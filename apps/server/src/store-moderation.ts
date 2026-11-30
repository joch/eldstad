import type { ChatUser, ModerationReport, ModerationReportInput, ModerationReportReview, ModerationReportStatus, ModerationReportsResponse,
  ModerationResolutionInput, WorkspaceRole } from "@eldstad/protocol";
import { sql, type AliasedExpression, type Selectable } from "kysely";
import type { Database, Tables } from "./database-schema.js";
import { RequestError, unavailable } from "./request-error.js";
import { workspaceForRole } from "./store-access.js";

const reportsTable = "workspace_moderation_reports";
const pageSize = 40;
const reviewPostPageSize = 15;
const maxReportsPerHour = 10;
type Evidence = Pick<Selectable<Tables[typeof reportsTable]>,
  "target_user_id" | "target_user_name" | "message_channel_id" | "message_id" | "message_body" | "message_created_at"
  | "message_has_attachments" | "profile_title" | "profile_team" | "profile_about">;
type ReportRow = Selectable<Tables[typeof reportsTable]> & { target_role: WorkspaceRole | null; can_hide: boolean };
type RequireVisibleChannel = (database: Database, workspaceId: string, channelId: string) => Promise<void>;
type VisibleReviewRooms = (database: Database, workspaceId: string) => AliasedExpression<{ id: string; name: string }, "review_room">;
type ModerationActions = {
  hideMessage: (database: Database, workspaceId: string, channelId: string, messageId: string, authorId: string) => Promise<boolean>;
  revokeMember: (database: Database, workspaceId: string, role: WorkspaceRole, memberId: string) => Promise<void>;
};

async function messageEvidence(database: Database, reporterId: string, channelId: string, messageId: string): Promise<Evidence> {
  const message = await database.selectFrom("messages")
    .innerJoin("user as author", "author.id", "messages.author_id")
    .select(["messages.id", "messages.body", "messages.created_at", "author.id as author_id", "author.name as author_name"])
    .select((query) => query.exists(query.selectFrom("message_attachments").select("message_attachments.id")
      .whereRef("message_attachments.channel_id", "=", "messages.channel_id")
      .whereRef("message_attachments.message_id", "=", "messages.id")).$castTo<boolean>().as("has_attachments"))
    .where("messages.id", "=", messageId).where("messages.channel_id", "=", channelId)
    .where("messages.agent_id", "is", null).where("messages.deleted_at", "is", null)
    .where("author.id", "!=", reporterId).executeTakeFirst();
  if (!message) throw unavailable();
  return {
    target_user_id: message.author_id, target_user_name: message.author_name,
    message_channel_id: channelId, message_id: message.id, message_body: message.body,
    message_created_at: message.created_at, message_has_attachments: message.has_attachments,
    profile_title: null, profile_team: null, profile_about: null,
  };
}

async function profileEvidence(database: Database, workspaceId: string, reporterId: string, memberId: string): Promise<Evidence> {
  const member = await database.selectFrom("workspace_members as membership")
    .innerJoin("user as member", "member.id", "membership.user_id")
    .select(["member.id", "member.name", "membership.profile_title", "membership.profile_team", "membership.profile_about"])
    .where("membership.workspace_id", "=", workspaceId).where("membership.revoked_at", "is", null)
    .where("member.id", "=", memberId).where("member.id", "!=", reporterId).executeTakeFirst();
  if (!member) throw unavailable();
  return {
    target_user_id: member.id, target_user_name: member.name,
    message_channel_id: null, message_id: null, message_body: null, message_created_at: null, message_has_attachments: null,
    profile_title: member.profile_title, profile_team: member.profile_team, profile_about: member.profile_about,
  };
}

export async function createReport(
  database: Database, reporter: ChatUser, { reason, target }: ModerationReportInput, requireVisibleChannel: RequireVisibleChannel,
  queueAlert?: (database: Database, workspaceId: string, reportId: string, targetUserId: string) => Promise<void>,
): Promise<{ id: string }> {
  return database.transaction().execute(async (transaction) => {
    // Serialize issuance for this reporter without locking the workspace or other reporters.
    await sql`select pg_advisory_xact_lock(hashtextextended(${`eldstad moderation reports ${reporter.id}`}, 0))`.execute(transaction);
    const { id: workspaceId } = await workspaceForRole(transaction, reporter.id, "member");
    let evidence: Evidence;
    if (target.kind === "message") {
      await requireVisibleChannel(transaction, workspaceId, target.channelId);
      evidence = await messageEvidence(transaction, reporter.id, target.channelId, target.messageId);
    } else {
      evidence = await profileEvidence(transaction, workspaceId, reporter.id, target.memberId);
    }
    const history = transaction.selectFrom(reportsTable).select("id")
      .where("workspace_id", "=", workspaceId).where("reporter_id", "=", reporter.id);
    const open = history.where("resolved_at", "is", null);
    const existing = await (target.kind === "message"
      ? open.where("message_id", "=", target.messageId)
      : open.where("message_id", "is", null).where("target_user_id", "=", target.memberId)).executeTakeFirst();
    if (existing) return existing;
    const recent = await history.where("created_at", ">", sql<Date>`clock_timestamp() - interval '1 hour'`)
      .offset(maxReportsPerHour - 1).limit(1).executeTakeFirst();
    if (recent) throw new RequestError(429, "You have sent too many reports. Try again later.");
    const report = await transaction.insertInto(reportsTable)
      .values({ ...evidence, workspace_id: workspaceId, reporter_id: reporter.id, reporter_name: reporter.name, reason })
      .returning("id").executeTakeFirstOrThrow();
    await queueAlert?.(transaction, workspaceId, report.id, evidence.target_user_id);
    return report;
  });
}

export function openReportCount(database: Database, userId: string) {
  return database.selectFrom("workspace_members as moderator")
    .innerJoin("workspaces as workspace", "workspace.id", "moderator.workspace_id")
    .leftJoin(`${reportsTable} as report`, (join) => join.onRef("report.workspace_id", "=", "workspace.id")
      .on("report.resolved_at", "is", null).on("report.target_user_id", "!=", userId))
    .where("moderator.user_id", "=", userId).where("moderator.revoked_at", "is", null)
    .where("moderator.role", "in", ["owner", "admin"]).where("workspace.demo", "=", false)
    .groupBy("workspace.id").limit(1).select(sql<number>`count(report.id)::int`.as("count"));
}

function reportQueue(database: Database, workspaceId: string, moderatorId: string) {
  return database.selectFrom(`${reportsTable} as report`)
    .where("report.workspace_id", "=", workspaceId).where("report.target_user_id", "!=", moderatorId);
}

function reportWithCapabilities(database: Database, workspaceId: string, moderatorId: string) {
  return reportQueue(database, workspaceId, moderatorId)
    .leftJoin("workspace_members as target", (join) => join
      .onRef("target.workspace_id", "=", "report.workspace_id").onRef("target.user_id", "=", "report.target_user_id")
      .on("target.revoked_at", "is", null))
    .selectAll("report").select("target.role as target_role")
    .select((query) => query.exists(query.selectFrom("messages").select("messages.id")
      .whereRef("messages.id", "=", "report.message_id").whereRef("messages.channel_id", "=", "report.message_channel_id")
      .whereRef("messages.author_id", "=", "report.target_user_id").where("messages.deleted_at", "is", null)).$castTo<boolean>().as("can_hide"));
}

function canRevoke(report: ReportRow, moderatorRole: WorkspaceRole) {
  return report.resolved_at === null && (report.target_role === "member" || (moderatorRole === "owner" && report.target_role === "admin"));
}

function reportOf(row: ReportRow, moderatorRole: WorkspaceRole): ModerationReport {
  const member = { id: row.target_user_id, name: row.target_user_name };
  const target: ModerationReport["target"] = row.message_id === null ? {
    kind: "profile", member,
    profile: { title: row.profile_title!, team: row.profile_team!, about: row.profile_about! },
  } : {
    kind: "message", member,
    message: {
      id: row.message_id, body: row.message_body!, createdAt: row.message_created_at!.toISOString(),
      hasAttachments: row.message_has_attachments!, canHide: row.resolved_at === null && row.can_hide,
    },
  };
  const resolution = row.resolved_at && {
    action: row.resolution_action!, reason: row.resolution_reason!, resolvedAt: row.resolved_at.toISOString(),
    moderator: { id: row.resolved_by!, name: row.resolved_by_name! },
  };
  return {
    id: row.id, reporter: { id: row.reporter_id, name: row.reporter_name }, target,
    reason: row.reason, createdAt: row.created_at.toISOString(), canRevokeMember: canRevoke(row, moderatorRole),
    ...(resolution && { resolution }),
  };
}

export async function listReports(
  database: Database, moderatorId: string, status: ModerationReportStatus, before?: string,
): Promise<ModerationReportsResponse> {
  return database.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
    const { id: workspaceId, role } = await workspaceForRole(transaction, moderatorId, "admin");
    const queue = reportWithCapabilities(transaction, workspaceId, moderatorId)
      .where("report.resolved_at", status === "open" ? "is" : "is not", null)
      .orderBy("report.created_at", "desc").orderBy("report.id", "desc").limit(pageSize + 1);
    const cursor = before && reportQueue(transaction, workspaceId, moderatorId).where("report.id", "=", before)
      .select(["report.created_at", "report.id"]);
    const rows = await (cursor ? queue.where(sql<boolean>`(report.created_at, report.id) < ${cursor}`) : queue).execute();
    const reports = rows.slice(0, pageSize).map((row) => reportOf(row, role));
    return { reports, ...(rows.length > pageSize && { nextCursor: rows[pageSize - 1]!.id }) };
  });
}

export async function getReportReview(
  database: Database, moderatorId: string, reportId: string, before: string | undefined, visibleRooms: VisibleReviewRooms,
): Promise<ModerationReportReview> {
  return database.transaction().setIsolationLevel("repeatable read").execute(async (transaction) => {
    const { id: workspaceId, role } = await workspaceForRole(transaction, moderatorId, "admin");
    const rooms = visibleRooms(transaction, workspaceId);
    const report = await reportWithCapabilities(transaction, workspaceId, moderatorId)
      .leftJoin(rooms, "review_room.id", "report.message_channel_id")
      .select("review_room.name as reported_channel_name")
      .where("report.id", "=", reportId).executeTakeFirst();
    if (!report) throw unavailable();
    const byMember = transaction.selectFrom("messages")
      .innerJoin(rooms, "review_room.id", "messages.channel_id")
      .where("messages.author_id", "=", report.target_user_id)
      .where("messages.agent_id", "is", null).where("messages.channel_share_id", "is", null);
    let page = byMember.where("messages.deleted_at", "is", null);
    if (report.message_id) page = page.where("messages.id", "!=", report.message_id);
    if (before) {
      // A deleted post can still anchor the next page without returning its content.
      const cursor = byMember.where("messages.id", "=", before).select(["messages.created_at", "messages.id"]);
      page = page.where(sql<boolean>`(messages.created_at, messages.id) < ${cursor}`);
    }
    const rows = await page.select(["messages.id", "messages.channel_id", "messages.body", "messages.created_at", "review_room.name"])
      .orderBy("messages.created_at", "desc").orderBy("messages.id", "desc").limit(reviewPostPageSize + 1).execute();
    const posts = rows.slice(0, reviewPostPageSize).map((row) => ({
      id: row.id, channelId: row.channel_id, channelName: row.name, body: row.body, createdAt: row.created_at.toISOString(),
    }));
    return {
      report: reportOf(report, role),
      ...(report.reported_channel_name && { reportedChannelName: report.reported_channel_name }),
      posts,
      ...(rows.length > reviewPostPageSize && { nextCursor: rows[reviewPostPageSize - 1]!.id }),
    };
  });
}

export async function resolveReport(
  database: Database, moderator: ChatUser, reportId: string, input: ModerationResolutionInput, actions: ModerationActions,
): Promise<ModerationReport> {
  return database.transaction().execute(async (transaction) => {
    const { id: workspaceId, role } = await workspaceForRole(transaction, moderator.id, "admin", { lock: true });
    const report = await reportWithCapabilities(transaction, workspaceId, moderator.id)
      .where("report.id", "=", reportId).forUpdate("report").executeTakeFirst();
    if (!report) throw unavailable();
    if (report.resolved_at) {
      if (report.resolved_by === moderator.id && report.resolution_action === input.action && report.resolution_reason === input.reason) {
        return reportOf(report, role);
      }
      throw new RequestError(409, "This report has already been resolved.");
    }
    const combined = input.action === "hide_message_and_revoke_member";
    let message: { channelId: string; messageId: string } | undefined;
    if (input.action === "hide_message" || combined) {
      const { message_channel_id, message_id } = report;
      if (!message_channel_id || !message_id) throw new RequestError(400, "This report does not refer to a message.");
      message = { channelId: message_channel_id, messageId: message_id };
    }
    // Revocation locks all channels in a stable order before hiding the individual message.
    if (input.action === "revoke_member" || combined) {
      if (!report.target_role) throw new RequestError(409, "This person is no longer an active workspace member.");
      if (!canRevoke(report, role)) throw new RequestError(403, "Your workspace role cannot remove this person.");
      await actions.revokeMember(transaction, workspaceId, role, report.target_user_id);
    }
    if (message && !await actions.hideMessage(transaction, workspaceId, message.channelId, message.messageId, report.target_user_id)) {
      throw new RequestError(409, "This message is no longer available to hide.");
    }
    const updated = await transaction.updateTable(reportsTable).set({
      resolved_at: sql<Date>`clock_timestamp()`, resolved_by: moderator.id, resolved_by_name: moderator.name,
      resolution_action: input.action, resolution_reason: input.reason,
    }).where("id", "=", reportId).returningAll().executeTakeFirstOrThrow();
    return reportOf({ ...report, ...updated }, role);
  });
}
