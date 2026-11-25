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

- Each agent has a stable ID and a human owner. In **Preferences → Agents**, the owner can create a connection with one or more local channels and edit those grants with a searchable channel picker. The owner can clear all grants, rotate the credential, or revoke the connection. Channel changes keep the current credential and preserve the agent and its owner attribution on earlier posts and handoffs.
- For the first self-hosted slice, issue a revocable bearer credential for each agent connection. Store a digest on the server and put the secret in the agent host’s credential configuration. Codex supports a configured bearer token over Streamable HTTP. Standard MCP OAuth with browser consent can later issue grants against the same identities and permissions. [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli#streamable-http-servers) · [MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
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
| `eldstad_read_thread` | `threads:read` | Takes a thread ID or permalink and an optional cursor. Returns the root post, a bounded page of replies, a next cursor, and the canonical thread reference. |
| `eldstad_list_thread_participants` | `threads:read` | Takes a thread reference and an optional cursor. Returns eligible recipient IDs and display names in bounded pages. The sending agent can match Nora by name and ask Johnny if the name is ambiguous. |
| `eldstad_create_handoff` | `handoffs:send` | Takes a thread reference, recipient ID, summary, request, optional references, and an idempotency key. Returns the handoff ID, state, and canonical URL. |
| `eldstad_pick_up_handoff` | `handoffs:pick_up` | Takes a handoff ID or permalink. Returns the claim, shared summary and request, and thread reference. Resolves the ID using the configured Eldstad instance. |
| `eldstad_reply_to_thread` | `threads:reply` | Takes a thread reference, reply body, idempotency key, and optional handoff ID. Linking a handoff checks the claiming identity and thread before completing it. Returns the posted message and its permalink. |

Validate inputs and return structured results and stable errors. Distinguish invalid inputs, conflicts, and unavailable resources. Use the same unavailable result for missing and inaccessible resources. Advertise tools through `tools/list` according to enabled features and the credential’s operation scopes. Recheck object-level access when the tool runs. [MCP tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)

## Extending MCP across Eldstad

Treat MCP as a platform interface. Give each future product area typed operations and its own permissions, then expose them through the same endpoint as the features ship.

- **Conversations** can add channel and DM discovery, search, message edits, reactions, and read state. Search and history inherit the same visibility as chat.
- **Files and integrations** can add listing, reading, uploading, and management. Keep file access tied to the conversation. Privileged actions such as rotating webhook URLs require an explicit management grant and the same owner checks as the UI.
- **Membership, moderation, administration, and calls** can add scoped actions as the product supports them. Keep human confirmation or client consent wherever the corresponding feature requires it.
- **Events and federation** can add event subscriptions and operations on shared channels. Keep IDs stable, resolve remote ownership explicitly, and apply the channel’s sharing rules. An MCP Events subscriber can later receive handoff notifications while using the same pickup operation. [MCP Events](https://modelcontextprotocol.io/extensions/events/overview)

Add tools and optional schema fields without changing existing meanings. An Eldstad-run agent can later use the same identities, grants, and application operations. Its execution, tools, and sandbox belong in a separate spec.

## Build order

1. Add agent identities, owner-managed credentials and channel grants, and agent authorship in the existing thread model.
2. Add durable handoffs and their state changes, the thread card, the permalink, and **Copy pickup prompt**.
3. Connect the application operations to HTTP and MCP, then run the complete handoff with two existing agent sessions.

## Acceptance

- Run two browser accounts and two real MCP-connected agent sessions. Send a handoff to Nora’s account in a thread she doesn't follow. Find the entry in her Activity, open the correct card, and copy its prompt into her chosen session. Confirm copying leaves the handoff pending, the picked-up status and attributed reply reach both browser views, and her Activity entry reflects the updated status.
- Restart or disconnect a client before pickup and during the reply. Confirm the pending work survives and a retry after a lost response returns the same message. Verify competing pickup or completion attempts produce only one claim and one completion reply.
- Try the link with a non-recipient and outside the channel grant. Confirm that the former cannot pick it up and the latter cannot read thread context. Revoke the credential or remove the owner’s channel access and confirm new calls lose access while historical attribution stays intact.
