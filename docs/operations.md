# Backups and upgrades

These instructions use the [workspace Compose installation](../README.md#run-a-workspace). Use the same Compose project and environment file for setup, maintenance, and upgrades. The commands below show the source-build stack. For the image stack, replace `-f compose.yaml -f compose.pilot.yaml` with `-f compose.production.yaml`.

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
    exec -T db psql -U eldstad -d eldstad -Atc 'SHOW server_version' > "$backup_dir/postgres-version.txt"
  docker compose --env-file .env.workspace -f compose.yaml -f compose.pilot.yaml \
    run --rm --no-deps -T app tar -C /var/lib/eldstad/uploads -czf - . > "$backup_dir/eldstad-uploads.tar.gz"
  cp .env.workspace "$backup_dir/"
  git rev-parse HEAD > "$backup_dir/revision.txt"
  docker compose --env-file .env.workspace -f compose.yaml -f compose.pilot.yaml start app
)
```

The tar command covers the default uploads volume. For [S3-compatible storage](../README.md#images-and-files), back up the attachment objects using the storage provider during the same maintenance window. Move the backups to protected storage. Protect `ELDSTAD_AUTH_SECRET` with the backup so stored credentials stay decryptable. If a backup command fails after the app stops, resolve the failure and check the app is running before ending maintenance.

For an image deployment, record the running image digest and the revision from the workspace's `/version` endpoint with the backup. Use the recorded digest as `ELDSTAD_IMAGE` on restore. Pull the recorded image instead of running the build command.

## Rehearse a restore

Check out the Eldstad revision recorded with the backup. Create a private `.env.restore` from `.env.example` with an unused loopback port, its matching localhost origin, a fresh database password, and the backup's `ELDSTAD_AUTH_SECRET`. Set `ELDSTAD_POSTGRES_IMAGE` to match the backup's PostgreSQL major version. Use a new project name and leave `ELDSTAD_POSTGRES_VOLUME` unset so the restore gets an empty database and uploads volume. Keep outbound network access restricted during the rehearsal to avoid delivering notifications, federation traffic, or agent tasks from restored data.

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

## Upgrade PostgreSQL from 18 to 19

Update to a version of Eldstad with both Compose settings available. Use a disposable restore to rehearse this procedure and allow enough disk space for both database volumes and the backup. Schedule a maintenance window, then follow [Back up](#back-up) with PostgreSQL 18 running and leave out the last command so the app stays stopped. Verify the backup before proceeding.

Use the same Compose project and environment file throughout. Set `backup_dir` to the verified backup directory.

```sh
backup_dir=/path/to/eldstad-backup
eldstad_workspace() {
  docker compose --env-file .env.workspace -f compose.yaml -f compose.pilot.yaml "$@"
}
eldstad_workspace stop db
```

In `.env.workspace`, set `ELDSTAD_POSTGRES_IMAGE=postgres:19-alpine` and `ELDSTAD_POSTGRES_VOLUME` to an unused Docker volume name, such as `eldstad-pilot_pgdata19`. Docker Compose creates the new database volume and continues to use the project's uploads volume. Retain the PostgreSQL 18 volume for rollback.

```sh
eldstad_workspace up -d --wait db
eldstad_workspace exec -T db psql -U eldstad -d eldstad -Atc 'SHOW server_version'
```

Confirm the reported major version is 19 before restoring the backup.

```sh
eldstad_workspace exec -T db pg_restore -U eldstad -d eldstad --single-transaction --exit-on-error < "$backup_dir/eldstad.dump"
```

After the restore completes, run `eldstad_workspace up -d --wait app`. Check readiness, sign in, and open an existing conversation and attachment before reopening the workspace to users. Keep both PostgreSQL settings in the workspace environment for future Compose commands.

If you need to roll back before reopening the workspace, run `eldstad_workspace stop app db`, restore the backed-up `.env.workspace`, then run `eldstad_workspace up -d --wait`. Confirm that PostgreSQL 18 is running and verify the workspace again. The PostgreSQL 18 volume reflects the start of maintenance. If the upgraded workspace has accepted writes, preserve the PostgreSQL 19 data and reconcile those writes before rolling back.

## Release and deploy an image

Push a version tag in the form `vMAJOR.MINOR.PATCH` to release a commit from `main`. After CI passes on the tagged commit, the workflow builds and smoke-tests the Linux amd64 and arm64 images, then publishes the verified index to GHCR under the version tag. The highest published version also advances `stable`. By default, GitHub release notes appear after the image is available and include its tag and digest.

```sh
git fetch origin main
git tag -a v0.1.0 origin/main -m "Eldstad v0.1.0"
git push origin refs/tags/v0.1.0
```

For an image-only rollout, append the Git trailer `Release-Notes: skip` to the annotated tag message. The workflow still verifies and publishes the versioned image and skips creating a GitHub Release for that tag.

Use a new version for each release. If publishing fails, rerun the workflow for the existing tag. To retry with updated release tooling from `main`, run `gh workflow run ci.yml --ref main -f version=v0.1.0` with the failed version. The workflow tests and builds that exact tagged commit. Check the GHCR package visibility after its first publish.

Deploy the verified digest as `ELDSTAD_IMAGE=ghcr.io/joch/eldstad@sha256:…`. Keep database credentials, the authentication secret, and provider keys in the deployment environment. Maintain one app container per workspace. On a managed host such as Dokploy, preserve the app and database volumes and route HTTPS to port 3000 through a private ingress network attached to the app. Keep PostgreSQL on the internal Compose network.

For each upgrade, restore the backup to a disposable stack and verify that the candidate image starts with the restored state. Keep the previous verified digest and backup available. When deploying to the live stack, stop the app before recreating it with the new image so there is one active writer during the upgrade.

```sh
docker compose --env-file .env.workspace -f compose.production.yaml pull app
docker compose --env-file .env.workspace -f compose.production.yaml stop app
docker compose --env-file .env.workspace -f compose.production.yaml up -d --no-deps --wait app
```

Check `/healthz` and `/version` over public HTTPS and verify that a signed-in user can open a conversation and an attachment. The version response contains the Git commit baked into the image. If recovery requires undoing migrations, restore the matching backup alongside the previous image.

Versioned images show their installed version in **Settings → About Eldstad**. Opening that panel checks the version of the public `stable` image on GHCR. Eldstad caches the result and sends no workspace data. When a newer version is available, use the release and deploy steps above to install it.

## Native notifications for the Apple app

To use the Eldstad-hosted push relay with the official app, follow [Dash enrollment for self-hosted workspaces](native-push-relay.md#instance-onboarding).

When releasing native **All messages** support, deploy the Dash relay update before upgrading workspaces that use it. Earlier relays do not accept the channel alert kind. Existing workspace versions can continue sending mention alerts through the updated relay.

For encrypted chat previews, update Dash first, then the workspace. Older channel-capable relays discard the preview and show generic channel text even for DMs and followed replies. The updated relay accepts existing mention and generic channel envelopes. Clients without a preview key continue to receive generic alerts. To roll back, revert the workspace first. No database or device registration changes are required.

Enable native push on a workspace you operate and trust with the APNs key for `cloud.eldstad.app`. Use a production key scoped to that app. Mount the `.p8` file read-only and set these variables in the server container's environment. With Docker Compose, use a workspace-specific override for the mount and variables.

| Variable | Value |
| --- | --- |
| `ELDSTAD_APNS_TEAM_ID` | Apple Developer Team ID |
| `ELDSTAD_APNS_KEY_ID` | APNs key ID |
| `ELDSTAD_APNS_KEY_FILE` | Absolute path to the mounted `.p8` file inside the container |

Allow outbound HTTP/2 over TLS to `api.push.apple.com` on port 443. The official TestFlight and App Store apps use the production APNs environment. Leave all three settings empty to disable native push.

On the iPhone, sign in to the workspace and choose **Alerts** in the workspace rail. Turn on notifications and allow the system prompt. Have another account mention the tester, check for the generic alert on the locked iPhone, and tap it to open the message. Verify sign-out stops delivery. To test switching, enable alerts in both workspaces, switch to the second workspace, and send a mention from the first.

To test previews, choose **Show message previews** in **Alerts**, test a mention, an ordinary post in an **All messages** channel, a DM and a followed reply with **Replies in followed threads** on. Check the sender, excerpt and applicable channel name when iOS permits previews. Tap each alert to verify the exact message or reply. Choose **Hide message previews** and confirm the next mention shows the generic alert. When signing the app, provision `cloud.eldstad.app.notification-service` on the same Apple Developer team as the app and check that both signed targets have access to the shared preview Keychain group.

## Live chat capacity

Count each tab or app session with live chat active, including multiple sessions for the same person. An app instance accepts 384 streams by default, with up to eight per account and at most 64 using the older cursor-only protocol. When the instance is full, new streams receive HTTP 503 until a slot is available. Use a direct PostgreSQL connection or a session-mode pooler so Eldstad can keep its `LISTEN` connection. When the listener reconnects, open streams catch up from their stored cursors.

Choose a positive whole number for `ELDSTAD_MAX_LIVE_STREAMS` in `.env.workspace`. Leave it empty to use the default. On a managed host, set it in the app container's environment and redeploy the app. For Compose, apply it by recreating the app with the same project and pinned image.

```dotenv
ELDSTAD_MAX_LIVE_STREAMS=600
```

```sh
docker compose --env-file .env.workspace -f compose.production.yaml \
  up -d --no-deps --no-build --pull never --wait app
```

For a source-build workspace, use `-f compose.yaml -f compose.pilot.yaml` in place of `-f compose.production.yaml`. After the app is ready, check `/healthz` through the public origin and confirm a message sent from one signed-in session appears live in another.

### Tested 600-stream setup

The local ARM64 benchmark used 300 accounts with two open streams each, four channels, and 22,000 existing messages. It ran at two posts per second for five minutes, burst at six per second for two minutes, and checked reconnect and replay after restarting the app. It used these resources.

| Component | Benchmark resources |
| --- | --- |
| Eldstad | 2 vCPUs, 1 GiB RAM |
| PostgreSQL 18 | 4 vCPUs, 1 GiB RAM |
| Traefik 3.7 | 2 vCPUs, 1 GiB RAM and 1,024 idle connections per upstream host |

On a dedicated Traefik proxy, set `--serverstransport.maxidleconnsperhost=1024`. On a shared Traefik proxy, set `maxIdleConnsPerHost: 1024` on a named transport and attach it to Eldstad's service. Forward server-sent events without response buffering. [Traefik ServersTransport](https://doc.traefik.io/traefik/reference/routing-configuration/http/load-balancing/serverstransport/)

Treat these values as the tested setup for this workload. Load-test through your own ingress before raising the limit and include a burst plus a reconnect test with your expected number of sessions.
