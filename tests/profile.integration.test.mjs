import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

const profilePath = "/api/profile";
const uploadPath = profilePath + "/avatar";
const avatarPath = (id) => profilePath + "/avatars/" + id;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf9sAAAAASUVORK5CYII=", "base64");
const webp = Buffer.from("UklGRlgAAABXRUJQVlA4WAoAAAAQAAAAAQAAAQAAQUxQSAUAAAAAsAAAAABWUDggLAAAAHABAJ0BKgIAAgACADQloAJ0AUAAAP7Xlf/rgP/+cB//zgP6YPLM4V58AAAA", "base64");
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAACAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAABv/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAHCP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AFaixU//2Q==", "base64");

function patch(cookie, name) {
  return { method: "PATCH", cookie, body: { name } };
}

function upload(cookie, bytes) {
  return { method: "PUT", cookie, body: bytes, type: "application/octet-stream" };
}

async function directoryVersion(cookie) {
  const { profileVersion } = await json("/api/chat/channels", { cookie });
  assert.match(profileVersion, /^\d+$/);
  return BigInt(profileVersion);
}

test("profile changes update active chat projections and avatars are versioned and scoped to members", async () => {
  const [owner, teammate] = await signInDemo();
  const { user: original } = await json("/api/session", { cookie: owner });
  const { user: originalTeammate } = await json("/api/session", { cookie: teammate });
  const originalVersion = await directoryVersion(teammate);
  assert.equal(original.avatarId, undefined, "use a fresh disposable test workspace");
  const edit = "Profile Å " + randomUUID().slice(0, 6);
  assert.equal((await request(profilePath, patch(undefined, edit))).status, 401);
  assert.equal((await request(uploadPath, upload(undefined, png))).status, 401);
  assert.equal((await request(avatarPath(randomUUID()))).status, 401);
  assert.equal((await request(avatarPath(randomUUID()), { cookie: teammate })).status, 404);
  for (const invalid of [" ", "Invalid\u0000Name", "Invalid\ud800Name", "x".repeat(81)]) {
    assert.equal((await request(profilePath, patch(owner, invalid))).status, 400);
  }
  const foreignOrigin = await request(profilePath, {
    ...patch(owner, edit), headers: { Origin: "https://different.example.test" },
  });
  assert.equal(foreignOrigin.status, 403);
  assert.equal((await request(profilePath, {
    ...patch(owner, edit), body: { name: edit, userId: originalTeammate.id },
  })).status, 400);

  const { message } = await json("/api/chat/messages", {
    method: "POST", cookie: owner, body: { body: "Checking profile attribution", idempotencyKey: randomUUID(), threadId: null },
  });
  try {
    const { user: renamed } = await json(profilePath, patch(owner, "  " + edit + "  "));
    assert.deepEqual(renamed, { ...original, name: edit });
    assert.equal(await directoryVersion(teammate), originalVersion + 1n);
    assert.deepEqual((await json(profilePath, patch(owner, edit))).user, renamed);
    assert.equal(await directoryVersion(teammate), originalVersion + 1n, "saving the current name is a no-op");
    assert.deepEqual((await json("/api/session", { cookie: owner })).user, renamed);
    assert.deepEqual((await json("/api/session", { cookie: teammate })).user, originalTeammate);

    const invalidImage = await request(uploadPath, upload(owner, Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")));
    assert.equal(invalidImage.status, 415);
    assert.equal((await request(uploadPath, upload(owner, png.subarray(0, 24)))).status, 415);
    const oversizedDimensions = Buffer.from(png);
    oversizedDimensions.writeUInt32BE(1025, 16);
    assert.equal((await request(uploadPath, upload(owner, oversizedDimensions))).status, 415);
    assert.equal((await request(uploadPath, upload(owner, Buffer.alloc(256 * 1024 + 1)))).status, 413);
    assert.equal((await request(uploadPath, { ...upload(owner, png), type: "image/png" })).status, 415);
    const { user: withAvatar } = await json(uploadPath, upload(owner, png));
    assert.match(withAvatar.avatarId, /^[0-9a-f-]{36}$/);
    assert.deepEqual((await json(uploadPath, upload(owner, png))).user, withAvatar);
    assert.equal(await directoryVersion(teammate), originalVersion + 2n, "upload retries keep the same id and version");

    const assetUrl = avatarPath(withAvatar.avatarId);
    assert.equal((await request(assetUrl)).status, 401);
    const asset = await request(assetUrl, { cookie: teammate });
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get("content-type"), "image/png");
    assert.match(asset.headers.get("cache-control") ?? "", /private.*no-store/);
    assert.equal(asset.headers.get("x-content-type-options"), "nosniff");
    assert.equal(asset.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.deepEqual(Buffer.from(await asset.arrayBuffer()), png);

    const history = await json("/api/chat", { cookie: teammate });
    assert.deepEqual(history.messages.find(({ id }) => id === message.id)?.author,
      { id: original.id, name: edit, avatarId: withAvatar.avatarId });
    const { people } = await json("/api/chat/direct-messages/people", { cookie: teammate });
    assert.deepEqual(people.find(({ id }) => id === original.id), { id: original.id, name: edit, avatarId: withAvatar.avatarId });
    const { channel } = await json("/api/chat/direct-messages", { method: "POST", cookie: teammate, body: { userId: original.id } });
    assert.equal(channel.name, edit);
    assert.equal(channel.direct?.peerId, original.id);
    assert.equal(channel.direct?.avatarId, withAvatar.avatarId);

    const { user: replaced } = await json(uploadPath, upload(owner, webp));
    assert.notEqual(replaced.avatarId, withAvatar.avatarId);
    assert.equal((await request(assetUrl, { cookie: teammate })).status, 404);
    const replacement = await request(avatarPath(replaced.avatarId), { cookie: teammate });
    assert.equal(replacement.headers.get("content-type"), "image/webp");
    assert.deepEqual(Buffer.from(await replacement.arrayBuffer()), webp);
    assert.equal(await directoryVersion(teammate), originalVersion + 3n);

    const { user: withJpeg } = await json(uploadPath, upload(owner, jpeg));
    const jpegAsset = await request(avatarPath(withJpeg.avatarId), { cookie: teammate });
    assert.equal(jpegAsset.headers.get("content-type"), "image/jpeg");
    assert.deepEqual(Buffer.from(await jpegAsset.arrayBuffer()), jpeg);
    assert.deepEqual((await json(uploadPath, { method: "DELETE", cookie: owner })).user, renamed);
    assert.equal((await request(avatarPath(withJpeg.avatarId), { cookie: teammate })).status, 404);
    assert.deepEqual((await json(uploadPath, { method: "DELETE", cookie: owner })).user, renamed);
    assert.equal(await directoryVersion(teammate), originalVersion + 5n);
  } finally {
    await json(uploadPath, { method: "DELETE", cookie: owner });
    await json(profilePath, patch(owner, original.name));
  }
});
