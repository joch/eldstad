# Contributing to Eldstad

Report bugs and feature requests through [GitHub Issues](https://github.com/joch/eldstad/issues/new/choose). Include the Eldstad version or commit and steps to reproduce a bug. Share test data or redacted logs. Use the [private reporting process](SECURITY.md) for vulnerabilities.

## Build and test

Use Node.js 26 and the pnpm version declared in `package.json`.

```sh
npm install --global "$(node -p 'require("./package.json").packageManager')"
pnpm install --frozen-lockfile
pnpm test
```

`pnpm test` builds all packages and runs the server and web unit tests. To exercise the demo API, start a disposable [Compose demo](README.md#try-the-local-demo) in a separate project.

```sh
ELDSTAD_POSTGRES_IMAGE=postgres:19-alpine ELDSTAD_PORT=4188 docker compose -p eldstad-test up --build --wait
ELDSTAD_TEST_URL=http://localhost:4188 pnpm test:integration
ELDSTAD_PORT=4188 docker compose -p eldstad-test down --volumes
```

The API tests create synthetic messages and other records. If port 4188 is in use, choose a different port in all three commands.

The agent OAuth integration suite also needs a connection URL to the database used by the disposable demo. Set `ELDSTAD_AGENT_OAUTH_TEST_DATABASE_URL` alongside `ELDSTAD_TEST_URL` when running `node --test tests/agent-oauth.integration.test.mjs`. The suite registers local test clients and completes OAuth flows without contacting a third-party identity provider.

CI builds the Compose demo and exercises its API. It also runs the built-in agent integration suite with a disposable PostgreSQL database and local provider fixtures. To run that suite locally, point `ELDSTAD_BUILT_IN_AGENT_TEST_DATABASE_URL` at a fresh disposable PostgreSQL database on loopback. For example, with a test database on port 55432, run this after building.

```sh
ELDSTAD_BUILT_IN_AGENT_TEST_DATABASE_URL=postgres://eldstad:eldstad@127.0.0.1:55432/built_in_agents \
  node --test tests/built-in-agents.integration.test.mjs
```

CI skips cases that require extra fixtures. These cover the non-demo workspace, direct messages, legacy and admin-approved federation, guest access and onboarding, Google and company sign-in, passkeys and two-factor authentication, password reset, signup, member profiles, role mentions, push, and shared-channel draft access. The matching files in `tests/` declare their environment variables. Use a separate disposable database for each suite that requires one. Use a local SMTP inbox such as Mailpit for signup, guest onboarding, and recovery email tests. The guest access suite also needs a configured email verification method to create its test invitation.

The workspace invitation email suite runs with local PostgreSQL, a Dash fixture, and Mailpit. To run it separately, set `ELDSTAD_INVITE_EMAIL_TEST_SMTP_DATABASE_URL` and `ELDSTAD_INVITE_EMAIL_TEST_DASH_DATABASE_URL` to different empty PostgreSQL databases, and point `ELDSTAD_INVITE_EMAIL_TEST_SMTP_URL` and `ELDSTAD_INVITE_EMAIL_TEST_INBOX_URL` at a fresh Mailpit server. Use `127.0.0.1` with explicit ports for each fixture and run `node --test tests/workspace-invitation-email.integration.test.mjs` after building.

## Repository layout

- `apps/server` serves the API and web app, runs workers, and owns PostgreSQL migrations.
- `apps/web` contains the React client and styles.
- `packages/protocol` contains the types and contracts shared by the client and server.
- `tests` contains integration suites and fixtures.

Server route handlers use [`ChatStore`](apps/server/src/store.ts) for persistence. The [schema types](apps/server/src/database-schema.ts), [SQL migrations](apps/server/migrations), and feature-specific `store-*.ts` modules live alongside it. On the web, [`chat.tsx`](apps/web/src/chat.tsx) coordinates workspace state and navigation with separate modules for the composer, message rows, timeline, and sidebar. [`styles.css`](apps/web/src/styles.css) imports the styles by feature in cascade order.

Keep changes focused and describe how you verified them when opening a pull request. For schema changes, add a numbered migration and check both a fresh installation and an upgrade from an existing database copied to a disposable test instance.
