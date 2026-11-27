# Backups and upgrades

These instructions use the [workspace Compose installation](../README.md#run-a-workspace). Use the same Compose project and environment file for setup, maintenance, and upgrades.

## Back up

Put the workspace in a maintenance window and stop the app before taking the database and file backups so they describe the same workspace state. Keep PostgreSQL running for `pg_dump`.

```sh
(
  set -e
  umask 077
  backup_dir=$(mktemp -d "${HOME}/eldstad-backup.XXXXXX")
  printf 'Backup directory %s\n' "$backup_dir"
  docker compose --env-file .env.workspace -f compose.yaml -f compose.pilot.yaml stop app
  docker compose --env-file .env.workspace -f compose.yaml -f compose.pilot.yaml \
    exec -T db pg_dump -U eldstad -d eldstad -Fc > "$backup_dir/eldstad.dump"
  docker compose --env-file .env.workspace -f compose.yaml -f compose.pilot.yaml \
    run --rm --no-deps -T app tar -C /var/lib/eldstad/uploads -czf - . > "$backup_dir/eldstad-uploads.tar.gz"
  cp .env.workspace "$backup_dir/"
  git rev-parse HEAD > "$backup_dir/revision.txt"
  docker compose --env-file .env.workspace -f compose.yaml -f compose.pilot.yaml start app
)
```

The tar command covers the default uploads volume. For [S3-compatible storage](../README.md#images-and-files), back up the attachment objects using the storage provider during the same maintenance window. Move the backups to protected storage. Protect `ELDSTAD_AUTH_SECRET` with the backup so stored credentials stay decryptable. If a backup command fails after the app stops, resolve the failure and check the app is running before ending maintenance.

## Rehearse a restore

Check out the Eldstad revision recorded with the backup. Create a private `.env.restore` from `.env.example` with an unused loopback port, its matching localhost origin, a fresh database password, and the backup's `ELDSTAD_AUTH_SECRET`. Use a new project name so the restore gets an empty database and uploads volume. Keep outbound network access restricted during the rehearsal to avoid delivering notifications, federation traffic, or agent tasks from restored data.

```sh
backup_dir=/path/to/eldstad-backup
eldstad_restore() {
  docker compose -p eldstad-restore --env-file .env.restore \
    -f compose.yaml -f compose.pilot.yaml "$@"
}
eldstad_restore build app
eldstad_restore up -d --wait db
eldstad_restore exec -T db pg_restore -U eldstad -d eldstad --exit-on-error < "$backup_dir/eldstad.dump"
eldstad_restore run --rm --no-deps -T app tar -C /var/lib/eldstad/uploads -xzf - < "$backup_dir/eldstad-uploads.tar.gz"
eldstad_restore up -d --wait
```

For S3-compatible storage, restore the objects into a separate bucket and configure the rehearsal to use it. Sign in and check that existing conversations and attachments open. Authentication methods tied to the public hostname need separate verification at that hostname.

## Upgrade

After taking and verifying the backup, update the source checkout to the revision you intend to deploy. Before touching a real workspace, start that revision against a disposable copy of the database and verify the upgrade. Eldstad applies pending migrations on startup.

```sh
docker compose --env-file .env.workspace -f compose.yaml -f compose.pilot.yaml up --build -d --wait
```

Confirm that `/healthz` returns HTTP 200 from the public origin and that you can sign in, read an existing conversation, and open an existing attachment. Check any optional services you use. If an upgrade fails after a migration runs, recover the previous revision with its matching database, uploads, and environment backup.
