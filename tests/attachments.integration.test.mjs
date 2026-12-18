import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAIAAADkharWAAABuUlEQVR4nA3LQceAMBgA4O/nfMSIiIiIERHRfYfZJnlNWpJX8u2222677bbb/uPXc39+fhkvmCBMlWyt2FYzaJhu2d6xo2cnZdfA7pHhxJ6ZvQv7+/mVvJCCSFXKtZJbLaGRupV7J49enlReg7xHiZN8Zvku8gvACxAEVAlrBVsN0IBuYe/g6OGkcA1wj4ATPDO8C3zB8MIIYlRp1spstYHG6NbsnTl6c1JzDeYeDU7mmc27mC8gL1AQVCWuFW41QoO6xb3Do8eT4jXgPSJO+Mz4LvgFywsriFWlXSu71RYaq1u7d/bo7UntNdh7tDjZZ7bvYr/geOEEcap0a+W22kHjdOv2zh29O6m7BnePDif3zO5d3Bc8L7wgXpV+rfxWe2i8bv3e+aP3J/XX4O/R4+Sf2b+L/0LgRRAkqDKsVdjqAE3Qbdi7cPThpOEawj0GnMIzh3cJX4i8iIJEVca1ilsdoYm6jXsXjz6eNF5DvMeIU3zm+C7xC4kXSZCkyrRWaasTNEm3ae/S0aeTpmtI95hwSs+c3iV9IfMiC5JVmdcqb3WGJus2710++nzSfA35HjNO+Znzu+S/f7096gE+S60aAAAAAElFTkSuQmCC", "base64");
const PDF = Buffer.from("%PDF-1.4\n% File bytes for the download test\n%%EOF\n");
const IMAGE_NAME = "Skärmbild från iPhone.png";
const FILE_NAME = "Launch checklist.pdf";
const channelsPath = "/api/chat/channels";
const filePath = (channelId, fileId) => channelsPath + "/" + channelId + "/attachments/" + fileId;
const sendPath = (channelId) => "/api/chat/messages?channelId=" + channelId;

function upload(cookie, channelId, fileId, name, bytes) {
  return request(filePath(channelId, fileId), {
    cookie, method: "PUT", body: bytes, type: "application/octet-stream",
    headers: { "X-Eldstad-Filename": encodeURIComponent(name) },
  });
}

async function uploaded(cookie, channelId, fileId, name, bytes) {
  const response = await upload(cookie, channelId, fileId, name, bytes);
  assert.equal(response.status, 200, "stage the upload");
  return (await response.json()).attachment;
}

async function createChannel(cookie, visibility) {
  const { channel } = await json(channelsPath, {
    cookie, method: "POST", body: { name: "upload-" + randomUUID().slice(0, 10), visibility },
  }, 201);
  return channel.id;
}

function message(body, threadId = null, attachmentIds) {
  return { body, threadId, ...(attachmentIds && { attachmentIds }), idempotencyKey: randomUUID() };
}

function snapshot(cookie, channelId) {
  return json("/api/chat?channelId=" + channelId, { cookie });
}

test("private thread image previews and file downloads follow current channel membership", async () => {
  const [owner, member] = await signInDemo();
  const channelId = await createChannel(owner, "private");
  const { user: teammate } = await json("/api/chat", { cookie: member });
  const membership = channelsPath + "/" + channelId + "/members/" + teammate.id;
  const imageId = randomUUID();
  const pdfId = randomUUID();
  assert.equal((await upload(member, channelId, imageId, IMAGE_NAME, PNG)).status, 404);
  assert.equal((await request(membership, { cookie: owner, method: "PUT" })).status, 204);

  const { message: root } = await json(sendPath(channelId), {
    cookie: owner, method: "POST", body: message("Phone upload check"),
  });
  const image = await uploaded(owner, channelId, imageId, IMAGE_NAME, PNG);
  const pdf = await uploaded(owner, channelId, pdfId, FILE_NAME, PDF);
  assert.deepEqual(image, { id: imageId, name: IMAGE_NAME, size: PNG.byteLength, contentType: "image/png", preview: true });
  assert.equal(pdf.name, FILE_NAME);
  assert.equal(pdf.preview, false);
  assert.equal(pdf.size, PDF.byteLength);
  for (const cookie of [owner, member]) {
    assert.equal((await request(filePath(channelId, imageId), { cookie })).status, 404, "drafts stay unpublished");
  }
  assert.equal((await request(filePath(channelId, imageId), { cookie: member, method: "DELETE" })).status, 404);
  const unauthorizedSend = await request(sendPath(channelId), {
    cookie: member, method: "POST", body: message("Attempt with another uploader’s file", root.id, [imageId]),
  });
  assert.equal(unauthorizedSend.status, 404);

  const send = { cookie: owner, method: "POST", body: message("", root.id, [imageId, pdfId]) };
  const { message: reply } = await json(sendPath(channelId), send);
  assert.equal(reply.threadId, root.id);
  assert.equal(reply.body, "");
  assert.deepEqual(reply.attachments, [image, pdf]);
  assert.deepEqual((await json(sendPath(channelId), send)).message, reply, "send retries reuse the same message and both files");
  const changed = await request(sendPath(channelId), { ...send, body: { ...send.body, attachmentIds: [pdfId] } });
  assert.equal(changed.status, 409);
  assert.deepEqual((await snapshot(member, channelId)).messages.find(({ id }) => id === reply.id).attachments, [image, pdf]);

  const imageUrl = filePath(channelId, imageId) + "/preview";
  const pdfUrl = filePath(channelId, pdfId);
  const preview = await request(imageUrl, { cookie: member });
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get("content-type") ?? "", /^image\/png\b/);
  assert.match(preview.headers.get("content-disposition") ?? "", /^inline\b/);
  assert.equal(preview.headers.get("x-content-type-options"), "nosniff");
  assert.match(preview.headers.get("cache-control") ?? "", /no-store/);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), PNG);

  const download = await request(pdfUrl, { cookie: member });
  assert.equal(download.status, 200);
  assert.match(download.headers.get("content-disposition") ?? "", /^attachment\b.*Launch checklist\.pdf/);
  assert.match(download.headers.get("cache-control") ?? "", /no-store/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), PDF);
  assert.equal((await request(pdfUrl + "/preview", { cookie: member })).status, 404);
  assert.equal((await request(pdfUrl)).status, 401);

  assert.equal((await request(membership, { cookie: owner, method: "DELETE" })).status, 204);
  for (const path of [imageUrl, filePath(channelId, imageId), pdfUrl]) {
    assert.equal((await request(path, { cookie: member })).status, 404);
    const ownerResponse = await request(path, { cookie: owner });
    assert.equal(ownerResponse.status, 200);
    await ownerResponse.arrayBuffer();
  }
});

test("uploads retry safely, are channel-scoped, and can be discarded before sending", async () => {
  const [owner] = await signInDemo();
  const channelId = await createChannel(owner, "workspace");
  const otherId = await createChannel(owner, "workspace");
  const fileId = randomUUID();
  const [first, retried] = await Promise.all([
    uploaded(owner, channelId, fileId, FILE_NAME, PDF),
    uploaded(owner, channelId, fileId, FILE_NAME, PDF),
  ]);
  assert.deepEqual(first, retried);
  assert.equal((await upload(owner, channelId, fileId, FILE_NAME, PNG)).status, 409);
  assert.equal((await request(sendPath(otherId), {
    cookie: owner, method: "POST", body: message("Wrong channel", null, [fileId]),
  })).status, 404);

  const { message: posted } = await json(sendPath(channelId), {
    cookie: owner, method: "POST", body: message("Checklist for the workspace", null, [fileId]),
  });
  assert.deepEqual(posted.attachments, [first]);
  assert.equal((await request(filePath(channelId, fileId), { cookie: owner, method: "DELETE" })).status, 409);

  const abandonedId = randomUUID();
  await uploaded(owner, channelId, abandonedId, "To remove.pdf", PDF);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.equal((await request(filePath(channelId, abandonedId), { cookie: owner, method: "DELETE" })).status, 204);
  }
  assert.equal((await request(sendPath(channelId), {
    cookie: owner, method: "POST", body: message("Discarded draft", null, [abandonedId]),
  })).status, 404);
  assert.equal((await upload(owner, channelId, randomUUID(), "", PNG)).status, 400);
  assert.equal((await upload(owner, channelId, randomUUID(), "too-large.bin", Buffer.alloc(20 * 1024 * 1024 + 1))).status, 413);
});

test("video previews support private playback and seeking only after publication", async () => {
  // One black 16x16 VP8 frame in a WebM container.
  const clip = Buffer.from("GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIG7TbuMU6uEElTDZ1OsggEI7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmlSrXsYMPQkBNgIRMYXZmV0GETGF2ZhZUrmvIrgEAAAAAAAA/14EBc8WIAAAAAAAAAAGcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QCYloA4JCwgRC6gRCagQJVsIRVuYEBElTDZ6xzc6ljwItjxYgAAAAAAAAAAWfImEWjh0VOQ09ERVJEh4tMYXZjIGxpYnZweB9DtnWo54EAo6OBAACAEAIAnQEqEAAQAABHCIWFiIWEiAICAAwNYAD+/6tQgA==", "base64");
  const [cookie, outsider] = await signInDemo();
  const channelId = await createChannel(cookie, "private");
  const id = randomUUID();
  const path = filePath(channelId, id);
  const preview = path + "/preview";
  const headers = { Range: "bytes=0-1" };
  const disguised = await uploaded(cookie, channelId, randomUUID(), "fake.mp4", Buffer.from("plain text"));
  assert.equal(disguised.preview, false);
  const video = await uploaded(cookie, channelId, id, "clip.webm", clip);
  assert.equal(video.contentType, "video/webm");
  assert.equal(video.preview, true);
  assert.equal((await request(preview, { cookie, headers })).status, 404);
  const { message: sent } = await json(sendPath(channelId), { cookie, method: "POST", body: message("", null, [id]) });
  assert.deepEqual(sent.attachments, [video]);
  assert.equal((await request(preview, { cookie: outsider, headers })).status, 404);
  const response = await request(preview, { cookie, headers });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 0-1/" + clip.length);
  assert.equal(response.headers.get("content-type"), "video/webm");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), clip.subarray(0, 2));
  assert.deepEqual(Buffer.from(await (await request(path, { cookie })).arrayBuffer()), clip);
});
