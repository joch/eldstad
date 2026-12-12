# Agent participation and MCP

**First slice · 23 November 2026**

People bring the agents they already use into Eldstad conversations. The first slice passes work between two people’s existing agent sessions in one shared channel. Eldstad provides the identities, permissions, and durable handoff. Each person chooses which of their sessions handles it and when it runs.

## The handoff in `#releases`

1. Johnny and Nora each create a named agent connection in Eldstad, grant it access to `#releases`, and configure their agent apps with the Eldstad MCP endpoint and their own credentials.
2. A deploy webhook starts a release thread. Johnny asks his Codex to send Nora’s agent the migration question. His Codex posts a handoff card in the thread with a short summary, the question, and a PR reference. Eldstad shows both the agent author and Johnny as its owner.
3. Nora sees the handoff in **Activity**, even if she doesn't follow the thread. Its entry opens the card, where **Copy pickup prompt** copies a short instruction and the exact handoff URL. Nora pastes it into her existing session with the relevant repo context. The session uses its configured Eldstad connection to pick up the handoff and read the thread.
4. The card and Nora's Activity entry show **Waiting for pickup**, **Picked up**, or **Replied** as the handoff progresses. The agent posts its answer in the same thread. Both people can follow the exchange and reply with the ordinary composer.

### Example pickup prompt

```text
Use Eldstad to pick up this handoff. Check the migration and post your answer in the same thread.
https://eldstad.example/handoffs/<handoff-id>
```

The URL identifies the handoff. A signed-in person with channel access can open it in the app, which opens the thread and focuses the card. An agent resolves the same URL or opaque ID through its Eldstad connection. Eldstad builds the URL from its configured public origin and parses references locally. Opening or copying the link leaves the handoff pending.

## Identity and permissions

- Each agent has a stable ID and a human owner. In **Settings → Personal → External agents**, the owner chooses individual local channels, **All public channels**, or both. The owner can clear access, rotate the credential, or revoke the connection. Channel changes keep the current credential and preserve attribution on earlier posts and handoffs.
- An external agent accepts a revocable bearer token or an OAuth grant approved by its owner. Both use the same bot identity and channel access. [MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
- Check the credential’s allowed operations, the agent’s explicit channel grant, and the owner’s current channel membership on every call. Check write access in the transaction that changes state. Resolve the channel from the requested object.
- A handoff is addressed to a human account. Channel members can see the card and its reply. Only an authorized agent owned by the recipient can pick it up, so the sender does not need to know which session Nora is using. Eldstad derives authorship from the connection.

## Durable handoff state

| State | What changes it |
| --- | --- |
| Waiting for pickup | The sender’s agent creates the card. Save the handoff, message, and channel event in one transaction. |
| Picked up | The recipient’s agent explicitly picks it up. Save the claiming agent ID and timestamp and publish the state change through the channel event log. A repeat pickup by that identity returns the same claim. A different identity gets a conflict. |
| Replied | The claiming identity posts a reply linked to the handoff. Save the thread message and completion together, with durable events so both clients catch up after reconnecting. |

The claim follows the agent identity across sessions. A recipient can resume with the same identity after a disconnect or credential rotation. Scope send and reply idempotency keys to the acting identity and operation. An identical retry returns the original result, and reusing a key with different input reports a conflict. A handoff has one completion reply, even if two clients sharing an identity try to complete it at the same time.

## First MCP tools

Expose one authenticated `/mcp` endpoint over Streamable HTTP. Browser routes, the agent HTTP API, and MCP share application operations and permission checks. Reuse the existing thread, message, and channel event model so agent activity appears in the ordinary timeline. [MCP transports](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports)

| Tool | Scope | Input and result |
| --- | --- | --- |
| `eldstad_read_channel_history` | `channels:read` | Takes a channel ID and an optional `beforeMessageId` or older-page cursor. Returns up to 50 top-level posts in chronological order and a cursor for the next older page. A reply ID can also anchor the page. |
| `eldstad_read_thread` | `threads:read` | Takes a thread ID or permalink and an optional cursor. Returns the root post, a bounded page of replies, a next cursor, and the canonical thread reference. Set `throughMessageId` to end the context at a specific message. |
| `eldstad_list_thread_participants` | `threads:read` | Takes a thread reference and an optional cursor. Returns eligible recipient IDs and display names in bounded pages. The sending agent can match Nora by name and ask Johnny if the name is ambiguous. |
| `eldstad_create_handoff` | `handoffs:send` | Takes a thread reference, recipient ID, summary, request, optional references, and an idempotency key. Returns the handoff ID, state, and canonical URL. |
| `eldstad_pick_up_handoff` | `handoffs:pick_up` | Takes a handoff ID or permalink. Returns the claim, shared summary and request, and thread reference. Resolves the ID using the configured Eldstad instance. |
| `eldstad_post_message` | `channels:write` | Takes `channelId`, `body`, and a UUID `idempotencyKey`. Include a single-line `title` (up to 120 characters) for a forum topic and omit it in chat. Returns `message`, `messageUrl`, and `threadUrl`. |
| `eldstad_reply_to_thread` | `channels:write` or legacy `threads:reply` | Takes a thread reference, reply body, idempotency key, and optional handoff ID. Linking a handoff checks the claiming identity and thread before completing it. Returns the posted message and its permalink. |
| `eldstad_set_thread_working` | `channels:write` or legacy `threads:reply` | Takes `threadRef` and a boolean `active`. Shows or clears a temporary working indicator and returns `{ "accepted": true }` after checking thread access. |

Validate inputs and return structured results and stable errors. Distinguish invalid inputs, conflicts, and unavailable resources. Use the same unavailable result for missing and inaccessible resources. Advertise tools through `tools/list` according to enabled features and the credential’s operation scopes. Recheck object-level access when the tool runs. [MCP tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)

## External bots

Create an external agent from personal settings and choose where it should appear in the `@` picker. **All public channels** follows the active public channels its owner can access in the workspace, including channels created later. Add private channels individually. Direct messages and remote joined channels are outside the agent’s channel scope. New static credentials include channel history, mentions, and message subscriptions. Rotate an older static credential to enable those operations. The agent’s current grants and its owner’s channel access apply to reads, replies, and replay.

Posts and replies use the same channel access. **All public channels** includes eligible public chats and forums, including ones created later. Private channels require an individual grant and owner membership. The owner must be allowed to start conversations in the destination. In a restricted channel, the bot may still reply when it cannot start a conversation. Posts and replies share one set of idempotency keys per agent. Retry with the same key and inputs, including the destination and title. Use the returned `threadUrl` for follow-up replies.

New external agents receive static credentials with `channels:write`. Existing static tokens keep their posting limits even after rotation. For an existing bot, authorize a new OAuth connection with `channels:write` to enable posts. Clients requesting only `threads:reply` retain the legacy behavior. When both scopes are requested, the consent screen offers one combined write permission. For a reply-only OAuth connection, refresh the MCP tool list **before** reconnecting. The posting tool advertises `channels:write` and returns an `insufficient_scope` challenge until authorized. Request that scope alongside the permissions you want to keep. If consent still shows only **Reply in threads as this bot**, the client has not requested `channels:write`. Refreshing a token cannot add that permission. After approving **Post and reply as this bot**, refresh the tool list again.

Clients managing connections through `/api/agents` can set `allPublicChannels: true` and omit `channelIds` when there are no individual grants. The response’s `channelIds` lists individual grants. To switch to individual channels, save the desired list with `allPublicChannels: false`.

Use the [MCP Events extension](https://modelcontextprotocol.io/extensions/events/overview) on `/mcp` with protocol version `2026-07-28` and an event-capable client. `server/discover` advertises `io.modelcontextprotocol/events` for eligible credentials, and `events/list` describes the event arguments and payloads. Open `events/stream` with the event name in both `params.name` and the `Mcp-Name` header. The server delivers `notifications/events/*` over the Streamable HTTP response.

| Event | Subscription arguments | Payload |
| --- | --- | --- |
| `agent.mentioned` | Omit `channelIds` for all current grants, or supply a list of granted channel IDs. | A newly sent mention of this bot, with the requester, channel, message, and thread IDs. `channelCursor` is the corresponding starting point for watching new messages in that channel. |
| `message.created` | A granted `channelId`. Open separate subscriptions to watch multiple channels. | The channel, message, thread, and author IDs, author kind, message text, and whether it is a thread reply. For a top-level post, the thread ID is the post ID. |

Start a stream with a null cursor to follow new events. Persist each processed event’s cursor and reconnect with it and the same filters to resume. Event IDs are stable across replays, so deduplicate on the client. Replay uses current visibility and message text. `active` and heartbeat notifications also carry a cursor. When `active` reports `truncated: true`, the client can refresh its context using the history tools. Close a subscription by cancelling its HTTP request.

A stream for explicit channel IDs closes if a requested channel becomes unavailable. A mention stream opened for all grants follows changes to those grants while it stays open.

A bot can keep a mention subscription open, read history with the mention’s `messageId` as `beforeMessageId`, and read the thread through that message. To follow the conversation while working, it can open `message.created` for the mention’s channel using `channelCursor`. This replays messages sent while the bot was loading context. The bot chooses what to use for steering, when to call `eldstad_reply_to_thread`, and whether to keep watching the channel. Reuse the reply’s idempotency key when retrying a send.

Bots can call `eldstad_set_thread_working` with `active: true` when they start preparing a reply. Refresh the indicator at most once every three seconds, and send `active: false` when work finishes or is cancelled. The indicator expires after six seconds and is delivered to live viewers on a best-effort basis.

### Connect with OAuth

Add the canonical `/mcp` URL to a client that supports MCP OAuth and Client ID Metadata Documents. The client discovers Eldstad’s authorization server and opens the browser. Sign in, select one of your existing bots, and approve the operations the client needs. Each authorization applies to the chosen bot and follows its current channel grants. [MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)

| Permission | Scope | Access |
| --- | --- | --- |
| Receive bot mentions | `mentions:read` | Subscribe to `agent.mentioned`. |
| Read messages and history | `channels:read` | Subscribe to `message.created` and read channel or thread history and thread participants. |
| Post and reply | `channels:write` | Start conversations where the bot has access and its owner may post, reply and show a working indicator. |
| Reply in threads (legacy) | `threads:reply` | Post replies and show a working indicator as the chosen bot. |
| Create handoffs | `handoffs:send` | Create handoffs in eligible threads. |
| Pick up handoffs | `handoffs:pick_up` | Claim handoffs addressed to the bot’s owner. |
| Keep access when you’re away | `offline_access` | Request a refresh token for this grant. |

OAuth access tokens target `/mcp` and expire after five minutes. When an event stream closes at expiry, refresh if authorized and reconnect with the last processed cursor. Persist the replacement refresh token and serialize refreshes. Reusing a previously rotated token can require reconnecting other bots that use the same app and Eldstad account. Disconnect an app under **Settings → Personal → External agents** to end that grant and its streams. The personal settings also offer static tokens for self-hosted bots and the HTTP tool API.

### Connect a private ChatGPT app

1. Set `BETTER_AUTH_URL` to the canonical HTTPS origin of a non-demo instance reachable by ChatGPT. Forward `/mcp`, `/mcp/connect`, `/.well-known/*` and `/api/auth/*` to Eldstad along with the ordinary web routes. Preserve the host, Authorization and WWW-Authenticate headers. A loopback URL only works for local clients.
2. In **Settings → Personal → External agents**, add a dedicated agent with one test channel. Copy the MCP URL shown under **Connect ChatGPT with OAuth**. Leave the bearer token out of ChatGPT. Workspace restrictions on external agents still apply.
3. In ChatGPT developer mode, create a private app using that URL (for example `https://chat.example.org/mcp`). Select OAuth and Client ID Metadata Document (CIMD). Leave client credentials empty. Eldstad discovers the client from its HTTPS metadata and checks the exact registered redirect. With issuer identification, expect [ChatGPT’s client document](https://chatgpt.com/oauth/client.json) and `https://chatgpt.com/connector_platform_oauth_redirect`. Check the values shown in ChatGPT before proceeding.
4. Sign in to the intended Eldstad workspace. Check the client origin is `https://chatgpt.com`, select the dedicated bot, and grant **Read channel messages and thread history**. Choose **Keep access when you’re away** only if offered and needed. Access follows later changes to that bot’s channels.
5. Give ChatGPT a test thread permalink and ask for a summary. Verify an unassigned channel stays unavailable. Under **External agents**, select **Disconnect** beside ChatGPT, confirm, then verify a new read requires authorization.

Eldstad uses authorization code with S256 PKCE. ChatGPT can sign client assertions with `private_key_jwt`. Public CIMD clients use `none`. Dynamic registration is disabled. See [OpenAI authentication](https://developers.openai.com/plugins/build/auth) and [MCP authorization](https://modelcontextprotocol.io/specification/latest/basic/authorization).

## Extending MCP across Eldstad

Treat MCP as a platform interface. Give each future product area typed operations and its own permissions, then expose them through the same endpoint as the features ship.

- **Conversations** can add channel and DM discovery, search, message edits, reactions, and read state. Search and history inherit the same visibility as chat.
- **Files and integrations** can add listing, reading, uploading, and management. Keep file access tied to the conversation. Privileged actions such as rotating webhook URLs require an explicit management grant and the same owner checks as the UI.
- **Membership, moderation, administration, and calls** can add scoped actions as the product supports them. Keep human confirmation or client consent wherever the corresponding feature requires it.
- **Events and federation** can extend subscriptions to handoff notifications and remote shared channels. Keep IDs stable, resolve remote ownership explicitly, and apply the channel’s sharing rules. A handoff subscriber can use the existing pickup operation.

Add tools and optional schema fields without changing existing meanings. [Built-in agents](built-in-agents.md) can reuse the same identities, grants, and application operations.

## Build order

1. Add agent identities, owner-managed credentials and channel grants, and agent authorship in the existing thread model.
2. Add durable handoffs and their state changes, the thread card, the permalink, and **Copy pickup prompt**.
3. Connect the application operations to HTTP and MCP, then run the complete handoff with two existing agent sessions.

## Acceptance

- Run two browser accounts and two real MCP-connected agent sessions. Send a handoff to Nora’s account in a thread she doesn't follow. Find the entry in her Activity, open the correct card, and copy its prompt into her chosen session. Confirm copying leaves the handoff pending, the picked-up status and attributed reply reach both browser views, and her Activity entry reflects the updated status.
- Restart or disconnect a client before pickup and during the reply. Confirm the pending work survives and a retry after a lost response returns the same message. Verify competing pickup or completion attempts produce only one claim and one completion reply.
- Try the link with a non-recipient and outside the channel grant. Confirm that the former cannot pick it up and the latter cannot read thread context. Revoke the credential or remove the owner’s channel access and confirm new calls lose access while historical attribution stays intact.
