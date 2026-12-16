# In-chat decisions

Use a dedicated incoming webhook for each trusted producer. Create it in a private channel for sensitive requests. Anyone who can read the message can see the prompt, choices and outcome. Only the designated workspace member can answer, using their current Eldstad session. The producer polls Eldstad over HTTPS. No callback server is needed.

## Create a request

Split the issued webhook URL at `/api/hooks/incoming/<id>/<secret>`. Use its origin and ID for the API below. Send `Authorization: Bearer <secret>` on every producer request. Keep the full webhook URL and bearer out of logs, prompts, labels, links and previews. Redact authorization headers at proxies. Text can appear in notifications, history and search. Use a short, safe description that distinguishes the operation. Keep private arguments, credentials and execution details on the producer.

Send JSON to `POST /api/integrations/<id>/decisions`. Generate a fresh request UUID and an absolute UTC deadline with milliseconds, at most 24 hours ahead. Replace the illustrative values below. Obtain the case-sensitive actor ID from a verified Eldstad account (its signed-in `GET /api/chat` response includes `user.id`). Pin that ID in the producer's trusted configuration. Never select by display name or accept a requester-supplied approver.

```json
{
  "requestId": "59d42b55-3db7-4807-90ba-a87ff68fa690",
  "actorId": "fictionalMemberId",
  "heading": "Service restart",
  "text": "**Requested by** Mira Chen\n**Host** `violet.test` · **Run as** `root`\n```\nsystemctl restart preview-worker.service\n```",
  "expiresAt": "2030-01-01T10:01:00.000Z",
  "choices": [
    { "id": "approve", "label": "Approve once", "style": "primary" },
    { "id": "deny", "label": "Deny", "style": "danger" }
  ]
}
```

The optional `heading` is one plain line of up to 120 characters. Required `text` supports up to 2,000 characters and uses the same Markdown subset as ordinary chat messages. Use **bold**, *italics*, links, inline code and triple-backtick code fences. Line breaks are preserved and long code lines wrap on small screens. HTML is displayed literally. Escape untrusted input before composing Markdown and ensure dynamic values cannot close a code fence. Redact sensitive values before sending them.

The `choices` array defines the action buttons. Supply 2–5 choices with unique labels (1–48 characters), unique IDs (1–40 ASCII letters, digits, underscores or hyphens) and style `default`, `primary` or `danger`. Styles have no execution semantics. Identical retries return the existing result. Changing any input for the same webhook and request ID returns 409. Never reuse IDs, including after a channel is deleted.

## Read or cancel

Use `GET /api/integrations/<id>/decisions/<requestId>` to poll with bounded backoff. Use `DELETE` at the same path to revoke a pending request. All three methods return HTTP 200 with the current result. A click that wins the race with cancellation remains resolved.

```json
{
  "requestId": "59d42b55-3db7-4807-90ba-a87ff68fa690",
  "messageId": "334eed21-a907-4eab-85b5-9540784764ae",
  "state": "resolved",
  "actorId": "fictionalMemberId",
  "choiceId": "approve",
  "decidedAt": "2030-01-01T10:00:27.145+00:00",
  "expiresAt": "2030-01-01T10:01:00.000Z"
}
```

Only `resolved` has an actor, choice and decision time. These fields are null for `pending`, `expired` and `revoked`. Rotating or deleting a webhook invalidates the old bearer and revokes pending requests. Removing membership blocks clicks while access is absent. Explicitly cancel any outstanding request that should stay invalid after access is restored. Archived channels and community safeguards block new decisions. A removed message is unavailable.

## Consume once

Persist the immutable operation and request ID before posting. Bind the returned message ID to that record. For a privileged operation require an exact match on request, message, expected actor, explicit positive choice, original deadline and a valid decision time before expiry. Check local policy and the local deadline again at use. Atomically consume the record once before performing the operation. Repeated reads return the same decision. Eldstad records a choice and never executes the operation.

Fail closed on cancellation, denial, timeout, malformed data, mismatches and transport or API errors. Retry ambiguous creates with the identical payload. For 400 correct the input, for 403 check the credential and workspace policy, for 404 check membership or resource availability, and for 409 check conflicts or channel archival. Do not automatically create a replacement request.

The Eldstad client reads `GET /api/chat/messages/<messageId>/decision` and submits only `{"choiceId":"approve"}` by POST to that path. The server derives the actor from the session and checks current membership and expiry under the channel lock. Replays return 409. Visible clients refresh pending decisions about every five seconds and on return to the app. A failed submission triggers a status check without replaying the click.

## Attach a live window

After verifying the approval, POST to `/api/integrations/<id>/decisions/<parentRequestId>/live` with the same bearer and an ordinary decision body. Use a fresh request UUID, the same actor, and one additional field `parentChoiceId` matching the recorded choice. The producer decides which choice authorizes a window. Supply choices such as “End window” and “End and flag”. Only one child can attach. An identical retry returns its current decision with the original message ID. The original text and choice stay visible. Updates use the channel's message.updated event without creating another message or push.

Poll or DELETE the child by its own request ID. DELETE on a pending window returns revoked and displays “Window closed”. A member choice displays “Window ended” with the selected label. Expiry displays “Window expired”. The producer enforces termination and flagging. Chat clients include the child's requestId alongside choiceId when responding to live controls. The response is the full original decision with a nested live decision, requestId, plain text and events.

POST to `/api/integrations/<id>/decisions/<childRequestId>/events` with the same bearer. For example, send these two JSON bodies separately.

```json
{"eventId":"4a326b64-a4a0-4ed8-b561-18ff25c77326","stage":"start","text":"whoami"}
{"eventId":"4a326b64-a4a0-4ed8-b561-18ff25c77326","stage":"exit","text":"Exit 0"}
```

Use one UUID per invocation. Send a standalone launch-error if launch failed. Only exit may follow start, including after closure. New invocations require a pending window. Identical retries return HTTP 200 with `{"ok":true}`. Conflicting retries and invalid transitions return 409. Send nonblank plain text up to 2000 UTF-16 units without controls except LF or invisible formatting characters. Redact secrets before posting. Keep windows short and low volume since the full history travels with the message.

Run `ELDSTAD_TEST_URL=http://localhost:<isolated-port> node --test tests/decisions.integration.test.mjs` against a disposable demo stack.
