# Eldstad team chat specification

**Draft for review · 23 November 2026**

Eldstad is a self-hosted chat app for people and their agents. Build it as a personal project with Opper as a potential pilot team. People should be able to keep up with conversations, find past decisions, and bring their own agents into the same channels they use with teammates. Each installation serves one workspace on infrastructure its operator controls.

The complete product includes everyday team chat, search, calls, integrations, and workspace administration. The [agent participation and MCP spec](agent-participation.md) defines the first handoff between existing agents and how MCP can cover more of Eldstad as it grows.

## Workspace membership and access

People join through a workspace invitation or an approved company identity provider. The installation supports OpenID Connect with an explicit tenant or group policy. Workspace owners manage identity settings, recovery, and ownership transfer. Administrators manage membership, invitations, moderation, and integrations. Members use channels and DMs and can create channels subject to workspace policy. Guests can read and post in explicitly assigned channels. The draft gives guests access to new messages from the time they join and limits their directory and search to the people and conversations they can access.

Members can discover eligible open channels and join them to read, search, and post. Private channels are discoverable only to their members. People invited to a private channel can see its retained history, subject to a guest's access window. A DM is visible to its participants. Adding participants to a group DM starts a separate conversation. Administrators manage workspace policy and metadata. Reading a private conversation through the app requires conversation access, including for administrators. Operators who can restore raw storage have a separate, privileged access path.

Revoking a membership cuts off new reads, writes, file requests, live events, and outgoing notifications for that principal. Deactivating a user revokes their active sessions and integration grants. Existing messages keep their attribution. Workspace owners have a recovery path for an unavailable identity provider.

### Single-channel guest access

In **Channel settings → Members**, a channel owner can create a one-time guest invitation tied to an email address and an unshared private channel. The recipient sees the channel and history window before accepting, verifies the invited email address, and lands in that channel. A workspace member uses the existing channel membership flow. A channel becomes eligible for federation after its guest access and outstanding guest invitations are removed.

Guests can read and post messages, reply to threads, and open authorized attachments in their channel. History begins when the invitation is accepted. A visible thread needs a root inside that window. Apply the same boundary to message links, search results and counts, unread state, and notifications. The guest navigation shows their channel and channel activity. Workspace management, DMs, and agent access require regular membership.

Channel owners can cancel a pending invitation or remove a guest in **Members**. Removing access takes effect for active sessions and future sign-ins. The channel retains the guest's messages with their original attribution.

Show **Guest** next to guest authors and in the channel's member list. Show **External** with the source workspace for federated authors. Use the same labels in channel messages and thread replies, and preserve the labels in message history.

## Conversations and everyday use

On desktop, show channels, DMs, and activity in the sidebar and the current conversation in the main view. Open threads in a side panel by default. On mobile, keep the channel name as a plain title and give the channel list its own button and view. Choosing a channel opens its conversation. Opening a thread replaces the conversation with a full-width view that shows the original message above the replies. Back returns to the channel and preserves the channel draft. Keep search and new messages reachable from each conversation.

- **Channels and DMs.** Create, rename, describe, mute, star, and archive channels. Start one-to-one and group DMs from the directory. Archiving keeps retained history available to authorized readers and makes the channel read-only.
- **Quick switcher.** Use Cmd+K on macOS or Ctrl+K on other desktop platforms to jump to a person, channel, or recent conversation. Type to narrow the results, use the arrow keys to move, and press Enter to open the selection. Picking a person opens their existing DM or a draft for the first message. Results follow the same visibility rules as the sidebar and member directory.
- **Messages and threads.** Send formatted text, links, code, mentions, files, and images. Reply in a thread, react with emoji, edit or delete your own messages, and copy a stable link to a message or reply. Channel members can pin useful messages. Deleted content disappears from normal history and search, with a placeholder where needed to preserve a thread.
- **Catch-up.** Highlight unread channels, DMs, subscribed threads, and direct mentions. Mark the first new message in the channel and show new replies on the thread entry. Inside a thread, mark the first new reply. Track channel and thread read positions separately so marking a channel as read leaves unread thread replies available. Provide an explicit Mark read action in each view and sync read positions across devices. A person can follow a thread, mute a channel, choose notification preferences, and pause notifications.
- **Search.** Search retained message text and attachment names across accessible conversations, including thread replies. Filter by channel, author, date, or presence of a file. Open the result in its original context. Permission changes, edits, and deletes take effect in search, including snippets and counts.
- **Mobile and desktop.** Deliver a responsive, keyboard-accessible web app that can be installed as a PWA. Support web push for mentions, DMs, and followed threads where the platform allows it. Carry each notification directly to its conversation. Default private notification previews to minimal text.
- **Calls.** Start or join an audio or video huddle from a channel or DM, with screen sharing, through a configured calling provider. The invitation and call status live in the conversation. The provider must be able to restrict private calls to authorized participants. A calling provider outage leaves text chat available.

## Files, links, and integrations

Attachments inherit access from their conversation. Enforce upload size and storage quotas and supply authorized previews and downloads. Handle incomplete uploads and clean up files without a live reference. A shared message link opens the message for an eligible reader. When access is missing, the app gives a generic unavailable state.

Integration and agent posts show the actor that sent them. A workspace administrator can create an integration identity and issue, rotate, or revoke its credentials. Start with one incoming webhook for CI deploys and another for internal alerts.

### Slack-compatible incoming webhooks

- Issue a distinct secret URL for each integration and destination channel. Its credential grants only posting to that channel. The configured identity and destination take precedence over payload fields. Keep secret URLs out of app and proxy logs, and allow operators to rotate one without affecting the others.
- Accept a JSON object and a URL-encoded `payload` form field. Support `text` with Slack `mrkdwn`, common legacy attachment fields, and a first set of Block Kit elements for status cards. Include headers, sections with fields, context, dividers, and URL buttons. Use supplied fallback text or derive plain text from the supported content for search, notifications, and accessible summaries. If a card cannot render, show the fallback. Render Slack mentions as text by default. Validate payload size and link schemes.
- On success, return HTTP `200` with plain-text `ok` after the chat message is committed. Document the supported plain-text errors, including `invalid_payload`, `no_text`, and `invalid_token`. Accept an optional `Idempotency-Key` for senders we control. Deduplicate by webhook and key, and allow identical messages as separate sends when the sender supplies no key.
- Start with top-level posts. Return a documented `invalid_payload` response for a request with `thread_ts` until thread targeting is supported. The app's own integration API can support follow-up replies using verified local message IDs when the deploy workflow needs them. Treat interactive action callbacks and Slack app APIs as separate contracts.
- Test the published compatibility subset with payload fixtures for a CI deploy and a monitoring alert. Include a legacy attachment, a Block Kit card, an unsupported block with fallback text, a revoked URL, a destination override, and retried delivery. Verify one real sender can switch by changing its webhook URL before describing it as compatible.

[Slack incoming webhook contract](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/) · [Ember webhook implementation](https://github.com/NYLLON-SOFTWARE/ember-cloudflare/blob/v0.5.0/apps/worker/src/bots/api.ts#L169-L187) · [Ember producer fixtures](https://github.com/NYLLON-SOFTWARE/ember-cloudflare/blob/v0.5.0/apps/worker/test/fixtures/README.md#L40-L49)

An Opper pilot could use one project channel for deploys and release discussion. That channel could later host a conversation between two teammates' agents, for example to compare a deploy's checks with a teammate's test results. The existing Discord paths for paging and PR review can run alongside the pilot while the team evaluates the app.

## Administration and operation

- **Workspace controls.** Configure display name, identity policy, member and guest invitations, notification defaults, quotas, retention, and integrations. Provide administrative activity for changes to roles, grants, channels, credentials, and workspace settings. Define moderation actions and who can use them.
- **Data lifecycle.** Set a retention policy for messages, files, and operational records. Apply deletions consistently to attachments, derived search data, and applicable caches. Document how long older content remains recoverable from backups. Export workspace data for an authorized operator in a documented, portable format, with an explicit policy for private channels and DMs.
- **Recovery and upgrades.** Document installation, configuration, upgrades, and service health. Back up the database, uploaded files, and any secrets or keys needed for recovery. Test restoring an isolated installation and verify message links, access rules, and attachments after restore. Derived indexes must be rebuildable. Make schema changes compatible with the documented upgrade and rollback procedure.
- **Monitoring.** Track service health, message-send failures, delayed events, upload failures, and notification delivery problems. Keep message bodies, attachment contents, and credentials out of routine logs. Expose operator-visible errors when an integration or background job requires attention.

## Proposed architecture

- **Application.** Use TypeScript in a pnpm workspace. Build the browser app with React and Vite. Serve the compiled client and the HTTP API from the same Fastify process on Node.js 24 LTS. Share validated request and event schemas within the repository. [Vite backend integration](https://vite.dev/guide/backend-integration.html) · [Fastify support](https://fastify.dev/docs/latest/Reference/LTS/) · [Node.js releases](https://nodejs.org/en/about/previous-releases)
- **Database.** Use PostgreSQL 18 with checked-in SQL migrations, Kysely for typed queries, and PostgreSQL full-text search. Persist the message event log and background work in PostgreSQL and run the worker alongside the API in the first deployment. [Kysely](https://kysely.dev/docs/intro) · [PostgreSQL full-text search](https://www.postgresql.org/docs/18/textsearch.html)
- **Realtime.** Send messages and update read state through ordinary authenticated HTTP requests. Use Server-Sent Events for live updates and reconnection. Run one authenticated stream per active client for its authorized conversations. Replay from the database, with a fresh view when the replay window has expired. [Fastify SSE](https://github.com/fastify/sse)
- **Identity.** Use Better Auth for local sign-in and database-backed sessions. The app controls invitations, workspace membership, and conversation access. Let an operator create the first owner without a hosted identity service. Use OpenID Connect when a team wants to connect its existing identity provider. [Better Auth Fastify integration](https://better-auth.com/docs/integrations/fastify) · [Better Auth PostgreSQL adapter](https://better-auth.com/docs/adapters/postgresql) · [OIDC configuration](https://better-auth.com/docs/plugins/generic-oauth)
- **Deployment.** Ship a versioned container image and a Compose example for the app and PostgreSQL. Store uploads in a persistent volume for the single-host installation, with S3-compatible storage as an optional backend. The core installation runs without a managed cloud account. Self-hosted LiveKit is the proposed calling provider when calls are built. [Compose](https://docs.docker.com/compose/intro/compose-application-model/) · [LiveKit self-hosting](https://docs.livekit.io/transport/self-hosting/)
- **Tests.** Use Vitest for application and API behavior and Playwright with multiple browser contexts for two-person chat, reconnects, permissions, and webhook delivery through the browser. Run integration checks against PostgreSQL and rehearse installation and restore from the published Compose example. [Playwright browser contexts](https://playwright.dev/docs/browser-contexts)

The core records are users, sessions, workspace memberships, conversations, conversation memberships, messages, attachments, reactions, read positions, notification settings, integration grants, and audit events. Threads belong to their parent conversation and inherit its visibility. Give events stable identifiers and messages a server-assigned order within each conversation.

Send a message with a client-generated idempotency key scoped to the author and conversation. Commit the message and an event to publish in the same transaction, then deliver the event through the realtime connection. Reconnect from the last fully applied cursor and replay edits and deletes as well as new messages. If replay can no longer cover the gap, refresh the authorized conversation view. Acknowledge sends only after persistence and advance each read position only to content the user marked or saw, using the greatest acknowledged position across devices. Authorize current membership before returning history, files, events, or search results, including counts and snippets. Treat typing and presence as transient state if added. [Ember reconnect handling](https://github.com/NYLLON-SOFTWARE/ember-cloudflare/blob/v0.5.0/apps/web/src/hooks/use-room.ts#L258-L336) · [Ember search authorization](https://github.com/NYLLON-SOFTWARE/ember-cloudflare/blob/v0.5.0/apps/worker/src/searches.ts#L76-L105)

Build agent participation into the existing conversation model. Keep message authorship independent of browser login so messages can identify a person, an integration, or an agent. Agents get their own identities, visible human owners, and explicit channel access. Their posts and replies use the same timeline, events, permissions, and permalinks as other messages. Start with [handoffs between existing agent sessions](agent-participation.md) over MCP and HTTP.

## Custom roles and mentions

In **Settings → Workspace → Roles**, owners and admins can create a named role such as Engineering, choose a unique mention handle such as `@engineering`, and assign workspace members. **People** shows each member’s roles and lets administrators update them. A person can hold several custom roles. The first version uses these roles to choose audiences for mentions. Owner, Admin, and Member continue to govern workspace permissions. Channel membership governs who can read a channel.

The `@` picker can show people and roles in separate sections. A role option can show the number of its members who can read the current conversation. On send, resolve the role by its stable ID and notify its current members who can read the channel or DM. Deduplicate recipients who are also mentioned by name or through another role in the same message. Store the role reference and the resolved notification recipients with the message event so retries and membership changes preserve who the original message notified. An edit can notify newly mentioned recipients while preserving deduplication for people who already received a notification for that message.

Use the same Activity and push preferences as person mentions. Decline to disclose individual role members in a private conversation unless the viewer can already discover those people there. Historical messages retain the original display text when an administrator renames or retires a role. Begin with local mentions and design federated role identities and cross-instance delivery separately.

## Open source release

The proposed license is `AGPL-3.0-only`. It lets people run, modify, and redistribute the app. Section 13 requires someone operating a modified version over a network to offer the corresponding source of that version to the users who interact with it remotely. Confirm the license before the first public release. [AGPL license text](https://opensource.org/license/agpl-3.0)

Publish the source, build instructions, install and upgrade guide, and versioned images. Include sample workspace data and generic integration examples. Opper can connect its own identity provider and deploy notifications through configuration and documented webhooks.

## Federation between instances

Each installation still owns one workspace. Federation lets people from two installations participate in one shared channel from their own workspaces. The receiving operator configures reachable Eldstad origins. Sharing starts in the channel, where the owner creates an invite. The receiving workspace owner accepts it from their own sidebar. Local sign-in remains authoritative for each instance's users.

Give an installation a persistent identity that survives a hostname change. Give participants, channels, messages, and events stable public identifiers that can be qualified by their origin when another instance receives them. Keep event envelopes versionable and preserve the identity and author of each event. The first local build should establish these properties alongside the durable event log.

The first federation slice covers workspace and private channels shared with one receiving workspace owner and human-authored text posts and thread replies. The home instance owns membership, message storage, and final ordering. The receiving instance reads from the home and submits writes through a durable queue with deduplication. If the home is unreachable, a remote submission stays pending until the home accepts or rejects it. Peers use authenticated HTTPS outside local testing. The home checks the current channel grant when accepting a write or serving history. Edits by authors on the home workspace appear on the receiving instance through its normal refresh. Editing from the receiving workspace, deletion notices, and larger history windows with cursor-based reads are future work.

Make the sharing boundary visible before enabling it. A newly connected peer can read messages from the grant onward. Apply that same history window to thread roots and replies so they cannot expose earlier content. Disconnecting a peer stops future reads and delivery. Copies already received remain subject to the remote operator's retention and deletion practices. A later federation milestone can let agents from different instances participate in the same shared channel with explicit grants. Rich attachments and DMs also need their own sharing rules.

The first federation acceptance test uses two Compose installations with independent accounts and databases. A user from each sends and replies in a shared channel. The instances converge after a peer outage and replay without duplicates. After revocation takes effect at the channel home, the home rejects new writes and history requests, including requests that started under the earlier grant. A private local channel stays undiscoverable from the peer.

Decide before building the wire protocol whether interoperability with Matrix clients or servers is part of the goal. If it is, evaluate a Matrix homeserver and client integration early because Matrix defines its own room state and federation behavior. [Matrix server-to-server specification](https://spec.matrix.org/latest/server-server-api/)

## Acceptance scenarios

1. Two people sign in, join a channel, exchange messages and thread replies, and open a message permalink on a phone. Their unread positions converge across devices after reconnecting.
2. A client loses its connection after the server commits a send and retries. Both people see one durable message. Replies, mentions, edits, and deletions missed while offline appear on reconnect. An expired cursor reloads the authorized view. A delayed read from a second device leaves newer messages unread. Marking the channel read leaves the thread's new-reply indicator visible until the thread is read separately.
3. A guest can use the assigned channel, and an unrelated member cannot discover a private channel through search or a link. Revoking access blocks history, downloads, and live delivery to a previously connected device and to one whose connection was being established at the time.
4. A CI deploy uses the Slack-compatible webhook and retries with the same idempotency key. The team sees one card in the configured channel and discusses it in a thread.
5. A team member joins a huddle on a supported phone and another shares a screen. The conversation remains available if the calling provider is unavailable.
6. An operator restores a backup to a fresh deployment, opens an existing message link and attachment, and verifies that private membership and revoked credentials still behave correctly.

## Implementation dependencies

Build the one-instance channel and thread flow first, with stable identities and a durable event log. A working thread and integration identity are enough to test the deploy webhook. Native agent participation builds on existing channel membership and the ability to attribute messages to different kinds of authors. The two-instance federation pilot needs channel permissions, event replay, and the Compose installation. It can proceed independently of calls.

Add the quick switcher after one-to-one DMs so selecting a person can reuse the same conversation flow as the DM picker.

## Decisions to revisit before an Opper pilot

- Confirm the hosting account, identity provider, operator, and recovery owner.
- Agree on retention, backup recovery targets, who can run a workspace export, and what pilot data can be entered.
- Pick the pilot workflow and calling provider. Decide whether native clients or Discord history import are worth adding based on how the team uses the app.
