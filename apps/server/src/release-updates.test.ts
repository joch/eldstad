import assert from "node:assert/strict";
import test from "node:test";
import { createReleaseUpdateCheck, releaseVersion } from "./release-updates.js";

const manifestDigest = `sha256:${"a".repeat(64)}`;
const configDigest = `sha256:${"b".repeat(64)}`;
const registry = "https://ghcr.io/v2/joch/eldstad";
const blobUrl = "https://pkg-containers.githubusercontent.com/eldstad/test";

function registryFixture(latestVersion: string) {
  const requests: Request[] = [];
  const request: typeof fetch = async (input, init) => {
    const incoming = new Request(input, init);
    requests.push(incoming);
    switch (incoming.url) {
      case "https://ghcr.io/token?service=ghcr.io&scope=repository%3Ajoch%2Feldstad%3Apull":
        return Response.json({ token: "read-only-test-token" });
      case `${registry}/manifests/stable`:
        return Response.json({ manifests: [
          { digest: configDigest, platform: { os: "linux", architecture: "arm64" } },
          { digest: manifestDigest, platform: { os: "linux", architecture: "amd64" } },
        ] });
      case `${registry}/manifests/${manifestDigest}`:
        return Response.json({ config: { digest: configDigest } });
      case `${registry}/blobs/${configDigest}`:
        return Response.redirect(blobUrl, 307);
      case blobUrl:
        return Response.json({ config: { Labels: { "org.opencontainers.image.version": latestVersion } } });
      default:
        throw new Error("Unexpected registry request.");
    }
  };
  return { request, requests };
}

test("checks the public stable release numerically and shares the result across concurrent requests", async () => {
  const fixture = registryFixture("v0.10.0");
  const check = createReleaseUpdateCheck(releaseVersion("v0.9.9"), fixture.request);
  const expected = { currentVersion: "v0.9.9", latestVersion: "v0.10.0", status: "available" };
  assert.deepEqual(await Promise.all([check(), check()]), [expected, expected]);
  assert.deepEqual(await check(), expected);
  assert.equal(fixture.requests.length, 5);
  assert.deepEqual(fixture.requests.map(({ headers }) => headers.get("authorization")),
    [null, "Bearer read-only-test-token", "Bearer read-only-test-token", "Bearer read-only-test-token", null]);
  assert.ok(fixture.requests.every(({ redirect }) => redirect !== "follow"));
});

test("does not prompt for a downgrade or check unversioned builds", async () => {
  const fixture = registryFixture("v0.10.0");
  for (const version of [undefined, "v0.9.0-dev", "v01.0.0", `v${"9".repeat(129)}.0.0`]) {
    assert.deepEqual(await createReleaseUpdateCheck(releaseVersion(version), fixture.request)(), {
      currentVersion: null, latestVersion: null, status: "unversioned",
    });
  }
  assert.equal(fixture.requests.length, 0);
  assert.deepEqual(await createReleaseUpdateCheck(releaseVersion("v1.0.0"), fixture.request)(), {
    currentVersion: "v1.0.0", latestVersion: "v0.10.0", status: "current",
  });
});

test("reports a registry outage quietly and retries once its failure cache expires", async () => {
  let now = 0;
  let attempts = 0;
  const fixture = registryFixture("v0.2.0");
  const check = createReleaseUpdateCheck(releaseVersion("v0.1.0"), async (...args) => {
    attempts += 1;
    return attempts === 1 ? Response.json({}, { status: 503 }) : fixture.request(...args);
  }, () => now);
  const unavailable = { currentVersion: "v0.1.0", latestVersion: null, status: "unavailable" };
  assert.deepEqual(await check(), unavailable);
  assert.deepEqual(await check(), unavailable);
  assert.equal(attempts, 1);
  now += 60 * 60 * 1_000;
  assert.deepEqual(await check(), { currentVersion: "v0.1.0", latestVersion: "v0.2.0", status: "available" });
  assert.equal(attempts, 6);
});
