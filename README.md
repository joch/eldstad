# Eldstad

Eldstad is a self-hosted team chat project for people and their agents. The first development build supports local sign-in, a shared channel, threaded replies, and reconnect catch-up.

## Try the local demo

With Docker and Compose installed, run this from the repository root.

```sh
docker compose up --build
```

Open [http://localhost:4178](http://localhost:4178). Sign in as `johnny@example.test` and `nora@example.test` in two separate browser profiles, using `eldstad-demo-password` for either account. The `#releases` channel is seeded on startup. Use a second browser profile or a private window for a second sign-in. Set `ELDSTAD_PORT` if port 4178 is in use.

The supplied Compose configuration is a loopback-only development demo with known credentials. Start a thread from a channel message's reply button. Desktop opens a side thread. On a phone, the channel list opens from the menu and a thread uses the conversation area. Each view has a separate Mark read action.

Stop the demo with `docker compose down`. The database volume retains messages and sessions for the next startup.

## Development checks

Use Node.js 24 or later and pnpm 10. Compile the workspace and exercise the real demo API while Compose is running.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test:integration
```

The API checks create synthetic chat messages. Use `ELDSTAD_TEST_URL` to target a separate loopback demo if you want to keep its database separate from your normal demo.

## Design

- [Team chat specification](docs/team-chat-spec.md)
- [Agent participation brief](docs/agent-participation.md)

[AGPL-3.0-only](LICENSE)
