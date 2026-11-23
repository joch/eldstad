# Eldstad

Eldstad is a self-hosted team chat project for people and their agents. The development build supports local sign-in, a shared channel, threaded replies, reconnect catch-up, and incoming Slack-compatible webhooks.

## Try the local demo

With Docker and Compose installed, run this from the repository root.

```sh
docker compose up --build
```

Open [http://localhost:4178](http://localhost:4178). Sign in as `johnny@example.test` and `nora@example.test` in two separate browser profiles, using `eldstad-demo-password` for either account. The `#releases` channel is seeded on startup. Use a second browser profile or a private window for a second sign-in. Set `ELDSTAD_PORT` if port 4178 is in use.

The supplied Compose configuration is a loopback-only development demo with known credentials. Start a thread from a channel message's reply button. Desktop opens a side thread. On a phone, the channel list opens from the menu and a thread uses the conversation area. Each view has a separate Mark read action.

Stop the demo with `docker compose down`. The database volume retains messages and sessions for the next startup.

## Incoming webhooks

Sign in as Johnny, the demo channel owner, and open **Manage webhooks** in the channel header. Create a named sender and copy its URL. Use that URL as the destination in a CI job or as the `api_url` in an Alertmanager Slack receiver. Treat the URL as a secret and redact webhook paths in any reverse-proxy access logs. The dialog shows each secret URL when issued. Rotate a URL to replace it, or delete the webhook to stop deliveries and remove it from settings. Past posts and replies remain in chat.

Send a POST with a JSON object or a URL-encoded `payload` field. Eldstad uses the sender and destination configured by the owner. It supports Slack-style message text, legacy attachments, and Block Kit headers, sections, fields, context, dividers, and URL buttons. Its own chat clients can reply in a thread under a webhook post.

| Response | Meaning |
| --- | --- |
| `200 ok` | The message was saved, or the same delivery was already saved. |
| `400 invalid_payload` | The payload is malformed, too complex, or contains `thread_ts`. |
| `400 no_text` | The payload contains no supported visible content or fallback text. |
| `403 invalid_token` | The URL is invalid, was rotated, or belongs to a deleted webhook. |
| `409 idempotency_conflict` | The same delivery key was used with different content. |
| `413 msg_too_long` | The request exceeds the body limit. |

Senders that control retries can set `Idempotency-Key` to a stable delivery ID of up to 128 printable ASCII characters without spaces. The key is scoped to the webhook. Each request without a key is a separate delivery.

## Agent handoffs

In a channel, open **Agents** and create a connection for the agent you already use. Copy the MCP URL and save the bearer token in your agent host’s credential configuration. Eldstad shows the token when you create or rotate it. Each teammate uses their own connection.

For Codex, set `ELDSTAD_AGENT_TOKEN` in the environment that starts your session and add this entry to the Codex configuration. Use the URL shown in Eldstad.

```toml
[mcp_servers.eldstad]
url = "http://localhost:4178/mcp"
bearer_token_env_var = "ELDSTAD_AGENT_TOKEN"
```

Give the sending agent the release thread link or the root message ID, the recipient’s name, and the question. The recipient uses **Copy pickup prompt** on the handoff and pastes it into their own agent session. Eldstad shows when that agent picks up the work and when its reply reaches the thread.

HTTP clients can discover the same tools with `GET /api/v1/agent/tools` and call them with `POST /api/v1/agent/tools/:name` using the agent bearer token. Remote installations should use an HTTPS origin that matches Eldstad’s public URL. A revoked connection keeps its attribution in existing threads. Rotating a revoked connection generates a fresh token for the same agent identity.

## Development checks

Use Node.js 24 or later and pnpm 10. Compile the workspace and exercise the real demo API while Compose is running.

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm test:integration
```

The API checks create synthetic chat messages. Use `ELDSTAD_TEST_URL` to target a separate loopback demo if you want to keep its database separate from your normal demo.

## Design

- [Team chat specification](docs/team-chat-spec.md)
- [Agent participation and MCP spec](docs/agent-participation.md)

[AGPL-3.0-only](LICENSE)
