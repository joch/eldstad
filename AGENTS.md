# Eldstad app

- The web and server share API contracts in `packages/protocol`. Update both consumers when changing a contract. See [CONTRIBUTING.md](CONTRIBUTING.md) for the code layout and test commands.
- For parallel local stacks, set a distinct Compose project with `-p` and choose an unused `ELDSTAD_PORT`. Point `ELDSTAD_TEST_URL` at that stack so demo API tests don’t hit the default port of another session. Owner setup, sign-in settings, and built-in agents need a disposable non-demo workspace.
- The server applies migrations at startup, in filename order. Check `apps/server/migrations/` against current `main` for number collisions before landing. Preserve migrations already applied to the pilot or production.
- App images are released by version tags. See [the operations runbook](docs/operations.md) for the pilot, backups, upgrades, and release verification. The marketing site lives in `joch/eldstad-site`.
