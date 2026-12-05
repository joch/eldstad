import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { json, request, signInDemo } from "./demo-api.mjs";

async function deliver(url, body, { type, key, status = 200, result = "ok" } = {}) {
  const response = await request(url, { method: "POST", body, type, key });
  assert.equal(response.status, status);
  assert.match(response.headers.get("content-type") ?? "", /^text\/plain/);
  assert.equal(await response.text(), result);
}

test("Slack webhooks are post-only, idempotent, threadable, and can be retired independently", async () => {
  const settings = "/api/chat/webhooks";
  const [owner, member] = await signInDemo();
  assert.equal((await request(settings)).status, 401);
  assert.equal((await request(settings, { cookie: member })).status, 403);
  assert.equal((await request(settings, { method: "POST", cookie: member, body: { name: "Denied" } })).status, 403);
  assert.equal((await json("/api/chat", { cookie: owner })).channel.canManageWebhooks, true);
  assert.equal((await json("/api/chat", { cookie: member })).channel.canManageWebhooks, false);

  const suffix = randomUUID();
  const name = `Deploys ${suffix}`;
  const create = (sender) => json(settings, { method: "POST", cookie: owner, body: { name: sender } }, 201);
  const issued = await create(name);
  const other = await create(`Monitor ${suffix}`);
  const { webhooks } = await json(settings, { cookie: owner });
  assert.deepEqual(webhooks.find((item) => item.id === issued.webhook.id), issued.webhook);
  assert.ok(webhooks.every((item) => !("url" in item) && !("secret" in item)));
  assert.equal((await request(issued.url)).status, 404);

  const key = `ci-run:${suffix}`;
  const body = {
    text: `Staging build ${suffix}`,
    channel: "#ignored-channel",
    username: "Ignored name",
    blocks: [
      { type: "header", text: { type: "plain_text", text: "Deployed to staging" } },
      { type: "section", text: { type: "mrkdwn", text: "*iOS* check pending" } },
      { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Build log" }, url: "https://example.test/build" }] },
    ],
  };
  await Promise.all([deliver(issued.url, body, { key }), deliver(issued.url, body, { key })]);
  await deliver(issued.url, { ...body, text: "Different build" }, { key, status: 409, result: "idempotency_conflict" });
  await deliver(issued.url, { ...body, thread_ts: "1795444800.000001" }, { status: 400, result: "invalid_payload" });
  await deliver(issued.url, "{broken", { status: 400, result: "invalid_payload" });
  await deliver(issued.url, { text: " " }, { status: 400, result: "no_text" });
  await deliver(issued.url, { text: "A".repeat(50_000) }, { status: 413, result: "msg_too_long" });

  const messages = (await json("/api/chat", { cookie: member })).messages;
  const posts = messages.filter((message) => message.author.id === issued.webhook.id);
  assert.equal(posts.length, 1);
  const [post] = posts;
  assert.deepEqual(post.author, { id: issued.webhook.id, name, kind: "integration" });
  assert.equal(post.threadId, null);
  assert.ok(post.slack.cards.some((card) => card.parts.some((part) => part.type === "link" && part.href === "https://example.test/build")));

  const reply = await json("/api/chat/messages", {
    method: "POST", cookie: member,
    body: { body: "Checking the deploy now.", idempotencyKey: randomUUID(), threadId: post.id },
  });
  assert.equal(reply.message.threadId, post.id);

  const rotatePath = `${settings}/${issued.webhook.id}/rotate`;
  assert.equal((await request(rotatePath, { method: "POST", cookie: member, body: {} })).status, 403);
  const replacement = await json(rotatePath, { method: "POST", cookie: owner, body: {} });
  assert.ok(replacement.url !== issued.url);
  assert.equal(replacement.webhook.id, issued.webhook.id);
  assert.ok(replacement.webhook.rotatedAt);
  await deliver(issued.url, body, { key, status: 403, result: "invalid_token" });
  await deliver(replacement.url, body, { key });

  const legacy = new URLSearchParams({ payload: JSON.stringify({
    attachments: [{ title: `Alert ${suffix}`, text: "*Firing*", color: "danger" }],
  }) }).toString();
  await deliver(other.url, legacy, { type: "application/x-www-form-urlencoded" });
  await deliver(other.url, legacy, { type: "application/x-www-form-urlencoded" });
  const refreshed = (await json("/api/chat", { cookie: owner })).messages;
  assert.equal(refreshed.filter((message) => message.author.id === issued.webhook.id).length, 1);
  assert.equal(refreshed.filter((message) => message.author.id === other.webhook.id).length, 2);

  const { channel } = await json("/api/chat", { cookie: owner });
  const removePost = (cookie) => request(`/api/chat/channels/${channel.id}/messages/${post.id}`, { method: "DELETE", cookie });
  assert.equal((await removePost(member)).status, 404);
  assert.equal((await removePost(owner)).status, 204);
  await deliver(replacement.url, body, { key, status: 409, result: "idempotency_conflict" });

  const deletePath = `${settings}/${issued.webhook.id}`;
  assert.equal((await request(deletePath, { method: "DELETE" })).status, 401);
  assert.equal((await request(deletePath, { method: "DELETE", cookie: member })).status, 403);
  assert.equal((await request(`${settings}/${randomUUID()}`, { method: "DELETE", cookie: owner })).status, 404);
  const deleted = await request(deletePath, { method: "DELETE", cookie: owner });
  assert.equal(deleted.status, 204);
  assert.equal(await deleted.text(), "");
  assert.equal((await request(deletePath, { method: "DELETE", cookie: owner })).status, 204);
  assert.equal((await request(rotatePath, { method: "POST", cookie: owner, body: {} })).status, 404);
  await deliver(replacement.url, body, { key, status: 403, result: "invalid_token" });
  await deliver(other.url, legacy, { type: "application/x-www-form-urlencoded" });

  const available = (await json(settings, { cookie: owner })).webhooks;
  assert.ok(!available.some((item) => item.id === issued.webhook.id));
  assert.ok(available.some((item) => item.id === other.webhook.id));
  const history = (await json("/api/chat", { cookie: member })).messages;
  const removed = history.find((message) => message.id === post.id);
  assert.equal(removed?.deleted, true);
  assert.equal(removed.body, "");
  assert.equal(removed.slack, undefined);
  assert.ok(history.some((message) => message.id === reply.message.id && message.threadId === post.id));
});

test("one incoming webhook accepts Slack messages and Discord embeds with a shared credential lifecycle", async () => {
  const [owner, member] = await signInDemo();
  const settings = "/api/chat/webhooks";
  const suffix = randomUUID();
  const name = `Alerts ${suffix}`;
  const issued = await json(settings, { method: "POST", cookie: owner, body: { name } }, 201);
  assert.deepEqual(Object.keys(issued).sort(), ["url", "webhook"]);
  const incoming = new URL(issued.url);
  assert.match(incoming.pathname, /^\/api\/hooks\/incoming\/[a-f0-9-]+\/[A-Za-z0-9_-]+$/);
  const oldSlackUrl = incoming.pathname.replace("/incoming/", "/");
  const oldDiscordUrl = incoming.pathname.replace("/incoming/", "/discord/");
  assert.equal((await request(oldSlackUrl, { method: "POST", body: { text: "Old Slack URL" } })).status, 404);
  assert.equal((await request(oldDiscordUrl, { method: "POST", body: { content: "Old Discord URL" } })).status, 404);
  const confirmed = new URL(incoming);
  confirmed.searchParams.set("wait", "true");
  const key = `alert:${suffix}`;
  const payload = {
    content: `**Firing** ${suffix}`,
    username: "Ignored override",
    channel_id: "123456",
    allowed_mentions: { parse: ["everyone"] },
    embeds: [{
      title: "High latency",
      url: "https://example.test/dashboard",
      description: "Check the [runbook](https://example.test/runbook).",
      color: 0xe11d48,
      author: { name: "Monitoring" },
      fields: [{ name: "Service", value: "`api`" }, { name: "Region", value: "eu" }],
      footer: { text: "Production" },
    }, { title: "Unsafe link", url: "javascript:alert(1)" }],
  };
  const first = await json(confirmed, { method: "POST", body: payload, key });
  assert.deepEqual(await json(confirmed, { method: "POST", body: payload, key }), first);
  const summary = await request(incoming, {
    method: "POST", body: { embeds: [{ title: "Recovered", description: "Latency is normal." }] },
  });
  assert.equal(summary.status, 204);
  assert.equal(await summary.text(), "");
  const slackBody = { text: `*Slack alert* ${suffix}` };
  await deliver(incoming, slackBody, { key, status: 409, result: "idempotency_conflict" });
  await deliver(incoming, slackBody);

  const { channel, messages } = await json("/api/chat", { cookie: member });
  const posts = messages.filter((message) => message.author.id === issued.webhook.id);
  assert.equal(posts.length, 3);
  const post = posts.find((message) => message.id === first.id);
  assert.ok(post);
  const previewPath = `/api/chat/channels/${channel.id}/messages/${post.id}/link-preview/0`;
  assert.equal((await request(previewPath, { method: "DELETE", cookie: owner })).status, 404);
  assert.deepEqual(post.author, { id: issued.webhook.id, name, kind: "integration" });
  assert.equal(post.body, `Firing ${suffix}`);
  assert.equal(first.content, post.body);
  assert.equal(post.threadId, null);
  assert.deepEqual(post.slack.text[0], { type: "bold", text: "Firing" });
  assert.equal(post.slack.cards[0].color, "#e11d48");
  assert.deepEqual(post.slack.cards[0].parts.map((part) => part.type), ["context", "heading", "text", "fields", "context"]);
  assert.equal(post.slack.cards[0].parts[1].text[0].href, "https://example.test/dashboard");
  assert.equal(post.slack.cards[0].parts[2].text[1].href, "https://example.test/runbook");
  assert.deepEqual(post.slack.cards[0].parts[3].fields[0], [{ type: "bold", text: "Service\n" }, { type: "code", text: "api" }]);
  assert.deepEqual(post.slack.cards[1].parts[0].text, [{ type: "text", text: "Unsafe link" }]);
  assert.ok(posts.some((message) => message.body === "Recovered\nLatency is normal."));
  assert.ok(posts.some((message) => message.body === `Slack alert ${suffix}`
    && message.slack.text[0]?.type === "bold"));

  const send = (url, body, options = {}) => request(url, { method: "POST", body, ...options });
  assert.equal((await send(confirmed, { ...payload, content: "Different" }, { key })).status, 409);
  for (const body of [
    { content: " ", embeds: [] },
    { content: 123 },
    { content: "before\u0000after" },
    { content: "A".repeat(2001) },
    { embeds: Array.from({ length: 11 }, () => ({ title: "Too many" })) },
    { embeds: [{ description: "A".repeat(4000) }, { description: "A".repeat(4000) }] },
    { content: "Forum message", thread_name: "Wrong destination" },
  ]) {
    const response = await send(incoming, body);
    assert.equal(response.status, 400);
    assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  }
  await deliver(incoming, { text: "Slack", embeds: [{ title: "Discord" }] }, { status: 400, result: "invalid_payload" });
  await deliver(incoming, { blocks: [], content: "Discord" }, { status: 400, result: "invalid_payload" });
  assert.equal((await send(`${incoming}?thread_id=123456`, payload)).status, 400);
  assert.equal((await send(`${incoming}?wait=yes`, payload)).status, 400);
  assert.equal((await send(incoming, new URLSearchParams({ payload: JSON.stringify(payload) }).toString(), {
    type: "application/x-www-form-urlencoded",
  })).status, 415);

  const replacement = await json(`${settings}/${issued.webhook.id}/rotate`, { method: "POST", cookie: owner, body: {} });
  assert.notEqual(replacement.url, incoming.href);
  assert.equal((await send(incoming, payload)).status, 403);
  await deliver(incoming, slackBody, { status: 403, result: "invalid_token" });
  assert.equal((await send(replacement.url, payload, { key })).status, 204);
  await deliver(replacement.url, slackBody);
  const { webhooks } = await json(settings, { cookie: owner });
  assert.ok(webhooks.every((webhook) => !("url" in webhook)));
  assert.equal((await request(`${settings}/${issued.webhook.id}`, { method: "DELETE", cookie: owner })).status, 204);
  assert.equal((await send(replacement.url, payload)).status, 403);
  await deliver(replacement.url, slackBody, { status: 403, result: "invalid_token" });
});

test("Discord and Slack webhook images survive delivery and appear in channel history", async () => {
  const [owner, member] = await signInDemo();
  const { url, webhook } = await json("/api/chat/webhooks", {
    method: "POST", cookie: owner, body: { name: `Media ${randomUUID()}` },
  }, 201);
  const confirmed = new URL(url);
  confirmed.searchParams.set("wait", "true");
  const backdrop = { url: "https://example.test/backdrop.jpg", alt: "Movie still" };
  const poster = { url: "https://example.test/poster.jpg", alt: "Movie poster" };
  const title = "New movie";
  const embeds = [{
    title,
    image: { url: backdrop.url, description: backdrop.alt },
    thumbnail: { url: poster.url, description: poster.alt },
  }];
  const key = randomUUID();
  const discord = await json(confirmed, { method: "POST", body: { embeds }, key });
  assert.equal(discord.content, title);
  assert.deepEqual(await json(confirmed, { method: "POST", body: { embeds }, key }), discord);
  const changedImage = await request(confirmed, {
    method: "POST", key, body: { embeds: [{ ...embeds[0], image: { url: poster.url } }] },
  });
  assert.equal(changedImage.status, 409);
  const thumbnailOnly = await json(confirmed, {
    method: "POST", body: { embeds: [{ thumbnail: embeds[0].thumbnail }] },
  });
  assert.equal(thumbnailOnly.content, poster.alt);
  const unsafe = await request(confirmed, {
    method: "POST", body: { embeds: [{ image: { url: "javascript:alert(1)" }, thumbnail: { url: "attachment://poster.png" } }] },
  });
  assert.equal(unsafe.status, 400);
  assert.deepEqual(await unsafe.json(), { message: "no_text" });

  await deliver(url, {
    text: "Slack movie alert",
    blocks: [
      { type: "section", text: { type: "plain_text", text: title }, accessory: { type: "image", image_url: poster.url, alt_text: poster.alt } },
      { type: "image", image_url: backdrop.url, alt_text: backdrop.alt },
      { type: "context", elements: [{ type: "image", image_url: poster.url, alt_text: poster.alt }] },
      { type: "image", image_url: "data:image/svg+xml,bad", alt_text: "Unsupported" },
    ],
    attachments: [{ title: "Legacy image", image_url: backdrop.url }, { title: "Legacy thumbnail", thumb_url: poster.url }],
  });
  await deliver(url, { blocks: [{ type: "image", image_url: backdrop.url, alt_text: backdrop.alt }] });

  const posts = (await json("/api/chat", { cookie: member })).messages.filter((message) => message.author.id === webhook.id);
  assert.equal(posts.length, 4);
  const [discordCard] = posts.find((message) => message.id === discord.id).slack.cards;
  assert.deepEqual(discordCard.thumbnail, poster);
  assert.deepEqual(discordCard.parts.at(-1), { type: "image", image: backdrop });
  assert.deepEqual(posts.find((message) => message.id === thumbnailOnly.id).slack.cards[0].thumbnail, poster);
  const [blockCard, legacyImage, legacyThumbnail] = posts.find((message) => message.body === "Slack movie alert").slack.cards;
  assert.deepEqual(blockCard.parts, [
    { type: "text", text: [{ type: "text", text: title }], thumbnail: poster },
    { type: "image", image: backdrop },
    { type: "image", image: poster, compact: true },
  ]);
  assert.deepEqual(legacyImage.parts.at(-1), { type: "image", image: { url: backdrop.url } });
  assert.deepEqual(legacyThumbnail.thumbnail, { url: poster.url });
  assert.equal(posts.find((message) => message.body === backdrop.alt).slack.cards[0].parts[0].image.url, backdrop.url);
});
