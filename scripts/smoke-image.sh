#!/usr/bin/env bash
set -euo pipefail

image=${1:?Pass a locally built image}
revision=${2:?Pass its Git revision}
version=${3:-}
test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")" = "$revision"

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
umask 077
scratch=$(mktemp -d)
project="eldstad-smoke-$(openssl rand -hex 6)"
setup_token=$(openssl rand -hex 32)
export ELDSTAD_IMAGE="$image" ELDSTAD_PORT=0 ELDSTAD_PUBLIC_ORIGIN=http://localhost:3000
export ELDSTAD_POSTGRES_IMAGE=postgres:19-alpine ELDSTAD_POSTGRES_VOLUME=
export ELDSTAD_AUTH_SECRET="$(openssl rand -hex 32)" ELDSTAD_DB_PASSWORD="$(openssl rand -hex 32)"
export ELDSTAD_SETUP_TOKEN="$setup_token"

compose_files=(-f "$root/compose.production.yaml")
if [[ -n "${ELDSTAD_SMOKE_SUBNET:-}" ]]; then
  cat > "$scratch/network.yaml" <<'YAML'
networks:
  default:
    ipam:
      config:
        - subnet: ${ELDSTAD_SMOKE_SUBNET:?}
YAML
  compose_files+=(-f "$scratch/network.yaml")
fi
compose() {
  docker compose -p "$project" --env-file "$scratch/empty.env" "${compose_files[@]}" "$@"
}
cleanup() {
  local result=$?
  if (( result != 0 )); then compose logs --no-color || true; fi
  compose down --volumes || result=1
  rm -f -- "$scratch/empty.env" "$scratch/network.yaml"
  rmdir -- "$scratch"
  exit "$result"
}
: > "$scratch/empty.env"
trap cleanup EXIT
compose up --detach --no-build --wait --wait-timeout 60
address=$(compose port app 3000)

node --input-type=module - "$address" "$revision" "$version" <<'JS'
import assert from "node:assert/strict";

const [, , address, revision, version] = process.argv;
const origin = process.env.ELDSTAD_PUBLIC_ORIGIN;
async function request(path, status = 200, { body, ...headers } = {}) {
  const response = await fetch(`http://${address}${path}`, {
    method: body ? "POST" : "GET",
    headers: { Origin: origin, ...(body && { "Content-Type": "application/json" }), ...headers },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
    redirect: "error",
  });
  assert.equal(response.status, status, path);
  return response;
}

assert.deepEqual(await (await request("/healthz")).json(), { ready: true });
assert.deepEqual(await (await request("/version")).json(), { revision, ...(version && { version }) });
const html = await (await request("/", 200, { Accept: "text/html" })).text();
const asset = html.match(/src="(\/assets\/index-[\w-]+\.js)"/)?.[1];
assert.ok(asset, "The frontend entrypoint is missing");
await (await request(asset)).body.cancel();
const initial = await (await request("/api/session")).json();
assert.equal(initial.setupRequired, true);
assert.equal(initial.demo, false);

const owner = { email: "owner@example.test", password: "Disposable image smoke test password" };
const setup = { ...owner, name: "Test Owner", workspaceName: "Image smoke test" };
await (await request("/api/workspace/setup", 404, { body: { ...setup, token: "invalid-smoke-test-token" } })).body.cancel();
await (await request("/api/workspace/setup", 201, { body: { ...setup, token: process.env.ELDSTAD_SETUP_TOKEN } })).body.cancel();
const login = await request("/api/auth/sign-in/email", 200, { body: owner });
const cookie = login.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
assert.ok(cookie, "Sign-in returned no session cookie");
await login.body.cancel();
const { setupRequired, user } = await (await request("/api/session", 200, { Cookie: cookie })).json();
assert.equal(setupRequired, false);
assert.equal(user.email, owner.email);
console.log(`Verified image revision ${revision}, readiness, web assets, and owner sign-in`);
JS
