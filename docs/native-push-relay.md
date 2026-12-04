# Native push for self-hosted Eldstad

The official Apple app can receive mentions from a self-hosted workspace through an Eldstad-operated relay. The workspace keeps deciding who should receive an alert. The relay holds the Apple Push Notification service (APNs) signing key and delivers alerts only to devices that have opted in to that workspace.

The first beta targets iPhone, iPad, and Mac builds signed by Eldstad, starting with Community and one separately operated self-hosted workspace. The standalone relay uses its own PostgreSQL database and reuses [Eldstad’s APNs transport](../apps/server/src/apns.ts). The official client uses `https://dash.eldstad.cloud` as its relay origin.

```mermaid
sequenceDiagram
    participant App as Eldstad app
    participant Workspace as Self-hosted workspace
    participant Relay as Eldstad relay
    participant Apple as APNs
    App->>Workspace: Turn on Alerts while signed in
    Workspace->>Relay: Request a short-lived pairing ticket
    Workspace-->>App: Pairing ticket
    App->>Relay: Redeem ticket with device token
    Relay-->>App: Pending registration receipt
    App->>Workspace: Confirm receipt in the same session
    Workspace->>Relay: Activate that registration
    Workspace->>Relay: Opaque reference and optional encrypted preview
    Relay->>Apple: Generic alert with optional ciphertext
    Apple-->>App: Deliver notification
    App->>Workspace: Resolve the reference after a tap
```

## Instance onboarding

After [workspace setup](../apps/web/src/workspace-onboarding.tsx) creates the first owner and signs them in, offer **Connect to Eldstad services** and **Skip for now**. Existing owners can connect under **Workspace settings → Notifications**. Members turn on **Alerts** separately on each device.

1. The owner selects **Connect to Eldstad services**. The server verifies the active owner session, requests enrollment with its instance ID and workspace origin, and requests a short-lived dashboard claim. All calls are outbound HTTPS, including for private or VPN-only workspaces. The relay never fetches a workspace URL.
2. The instance stores the pending enrollment and authenticates further requests with a server-held secret. Open the dashboard using the link returned to the owner, then confirm the workspace there. Repeat the setup step to replace an expired or lost link. The beta shows **Pending approval** until an operator approves that instance. The owner can finish workspace setup meanwhile.
3. Approval activates the instance's stored, revocable relay credential. Setup and Settings show **Connected** once the instance verifies access. The owner can see the status, retry a failed setup, or disconnect in Settings. The relay credential stays out of the browser and logs. A relay outage leaves workspace creation and sign-in usable.

## Hosted services dashboard

`dash.eldstad.cloud` is the shared hostname for the hosted services dashboard and the push API. Owners register and manage instances in the dashboard. Apps and workspace servers use `/v1/` for push pairing and delivery. HTTPS ingress routes those API requests to the standalone relay.

1. In the invite-only beta, Eldstad provides an invitation addressed to the owner's email. The owner creates a dashboard account, signs in, and confirms the claimed instance's origin. The claim attaches the instance to that account without putting relay credentials in the dashboard or requiring inbound access to the workspace.
2. The dashboard lists claimed instances with push status, the current minute's usage against the instance limit, and a disconnect action. The relay operator still approves delivery separately. Public self-service requires verified device opt-in on iPhone, iPad, and Mac.
3. Keep the instance registration reusable for future services such as hosted notification email. Each service needs its own opt-in and scoped credential. Keep the first dashboard focused on registration and push. A future subscription or included allowance can be attached to the instance without requiring users to pair again.

The dashboard could later offer **Create hosted instance** alongside **Connect an existing instance**. Eldstad would provision and operate the hosted workspace, with the owner covering its hosting costs. Both kinds of instance would appear in the same dashboard and use the same optional services. Establish the operating costs before setting a price.

## Shared Apple and Android delivery

Use Firebase Cloud Messaging (FCM) as the target sending API for the official Apple and Android apps. Workspaces send to the Dash relay, which holds the provider credentials, enforces quotas, and forwards encrypted previews to devices. Firebase forwards Apple notifications through APNs using the signing key configured for Eldstad. [FCM architecture](https://firebase.google.com/docs/cloud-messaging/fcm-architecture) · [Firebase's Apple platform support](https://firebase.google.com/docs/ios/learn-more)

Before switching from the beta's direct APNs delivery, verify registration, receipt, encrypted previews, and thread taps on a signed Mac Catalyst build and a signed iPhone or iPad build. Verify that existing opt-ins can move to the new registration without duplicate notifications. A future Windows client can use the same Dash API with [Windows Push Notification Services](https://learn.microsoft.com/en-us/windows/apps/develop/notifications/push-notifications/) behind the relay.

## Device opt-in

- In the official app, the user turns on **Alerts** for the selected workspace. Show that Eldstad’s relay and Apple will deliver notifications, then request system permission if needed. The authenticated workspace asks the relay to mint a single-use ticket for this attempt. The ticket expires within minutes. The workspace ties it to the current account, session, and installation.
- The native app redeems the ticket at the fixed first-party relay endpoint with the APNs device token and an opaque ID for the saved workspace on this device. The relay returns an opaque registration receipt and a separate capability that can only revoke that registration. The app keeps the capability in the Keychain and the relay stores its hash. The workspace receives only the receipt.
- The relay holds the registration as pending until the workspace validates the receipt for the exact pairing attempt and saves the local account and session binding. The activation call authenticates the instance, checks the original attempt and receipt together, and is safe to retry. Check the app’s workspace and session again before completion. Abandoned pending records expire without becoming eligible for sends.

## Delivery and notification taps

- Reuse the [workspace push queue and authorization checks](../apps/server/src/store-push.ts). Before every attempt, the workspace checks that the session and recipient are still eligible. Its relay request contains the registration handle, an event ID, a short expiry, and an opaque notification reference.
- Authorize every send against the instance credential and its active registration. The relay builds the APNs payload itself. For the first beta it uses a fixed generic mention alert, the saved-workspace ID, and the opaque reference. Only the relay controls the bundle ID, Apple environment, urgency, and payload size. A workspace can alert only the devices paired with it.
- The workspace stores the opaque reference with its target message and intended recipient for a short retention window, initially seven days. The app opens the matching saved workspace and resolves the reference through its authenticated session. The workspace rechecks current access and returns an internal message or thread destination. A deleted message, expired link, changed account, or unreachable workspace falls back to opening that workspace with an explanation.
- When a user opts in to message previews, the workspace [encrypts the preview using the device’s public key](../apps/server/src/native-push-preview.ts). The relay envelope binds the text to the saved workspace and notification reference. The relay forwards the ciphertext and the notification service extension decrypts it on-device. Generic alerts remain usable if decryption fails or previews are turned off.

## Privacy, reliability, and abuse limits

| Component | Data it needs |
| --- | --- |
| Workspace | Account and session, opaque relay registration, permissions, message, and the reference-to-destination mapping |
| Relay | APNs token, instance and saved-workspace IDs, registration state and expiry, and short-lived delivery status |
| Apple | APNs token, fixed alert, and opaque routing fields. Optional previews are encrypted for the device. |

- Keep message text, account IDs, channel IDs, message URLs, workspace session cookies, and preview private keys out of the relay. The relay can observe delivery timing and correlate registrations that use the same APNs token. Keep tokens out of logs, protect them at rest, and expire inactive registrations.
- Start with operator approval of instance enrollment requests and quotas per instance and device, plus a service-wide rate and concurrency cap. Give operators a way to suspend an instance credential immediately. Reject expired, revoked, cross-instance, and unknown handles. A paired workspace controls when it asks for an alert, so the relay enforces its own budget even if the workspace misbehaves.
- Restrict the beta to trusted operators. A ticket authorizes a pairing attempt. An enrolled workspace that already knows a device token could redeem its own ticket, so the ticket alone cannot prove device consent. Before open enrollment, require relay-verifiable proof that the official app on the target device approved the exact pairing attempt. Validate the proof and enrollment limits on all supported Apple platforms before enabling self-service.
- Keep the existing workspace outbox as the retry queue. The relay calls APNs with a bounded timeout. Deduplicate attempts by instance, destination registration generation, and event ID. Reuse a stable APNs ID for retries of that delivery. A timeout after Apple has accepted a request can still leave delivery uncertain. Use short APNs expirations so stale mentions do not accumulate. Retry transient errors within the event lifetime. When APNs invalidates a token, retire only the affected registration generation so an old response cannot invalidate a refreshed token.
- On turn-off or workspace removal, revoke the registration with the device capability. If offline, persist the pending revocation and keep the capability until the relay acknowledges it or the lease expires. On local binding deletion, including sign-out and revoked membership, queue a revocation transactionally for retry. The workspace stops producing eligible sends immediately. Registrations have a renewable lease to bound stale state when a workspace disappears. An alert already accepted by APNs may still arrive until it expires. Clear preview keys locally when previews are disabled or the workspace is removed.

## Pilot and compatibility

1. Add a relay transport alongside direct APNs and exercise pairing, activation, outbound sends, and revocation against a mock Apple transport. Give each native subscription one delivery route. Browser Web Push uses its existing path.
2. Add the owner onboarding step and Settings control. Test skip, pending approval, retry, and disconnect. Add versioned capability discovery and pairing to the workspace and official Apple client. A client using the current direct-token endpoint should see native push as unavailable on a relay-only workspace. When Pilot moves from direct APNs to the relay, ask users to pair again and retire each direct binding when its relay replacement becomes active. During that migration, a device has a single active delivery route.
3. Enroll Community and a separate self-hosted instance through the owner flow. On signed builds, test a real mention with the app backgrounded and quit, notification taps after switching workspaces, loss of eligibility, app reinstall and token rotation, and APNs outage recovery. Include a workspace reachable by the device over VPN and verify the relay needs no access to it.
4. Verify that a suspended instance cannot send, a credential cannot use another instance’s registration, expired tickets cannot be replayed, and retries do not duplicate known-accepted alerts. On physical devices, also verify preview opt-in and opt-out. Use measured usage and abuse data to decide how to open enrollment.

## Run the beta

Run `node apps/server/dist/push-relay-service-main.js` from the Eldstad image as a separate service. Give the relay a dedicated PostgreSQL database and terminate HTTPS at its ingress. The service listens on port 3000 by default, serves `/healthz`, and initializes its own schema. Set `HOST=0.0.0.0` for a container behind the relay ingress.

| Relay setting | Value |
| --- | --- |
| `ELDSTAD_PUSH_RELAY_DATABASE_URL` | Connection to the relay database |
| `ELDSTAD_PUSH_RELAY_STORAGE_KEY_FILE` | Read-only file containing one random 32-byte base64url secret for protecting device tokens |
| `ELDSTAD_PUSH_RELAY_OPERATOR_SECRET_FILE` | Separate read-only file containing another random 32-byte base64url secret for reviewing enrollments |
| `ELDSTAD_DASH_SESSION_SECRET_FILE` | Additional random 32-byte base64url secret in a read-only file. Set this to enable dashboard pages and invite-only account registration. |
| `ELDSTAD_DASH_OPERATOR_USER_ID` | Optional ID of an existing dashboard account allowed to approve and revoke instances in the browser. Read the account ID from `dash_user` in the Dash database after confirming the account belongs to the operator. |
| `ELDSTAD_APNS_TEAM_ID`, `ELDSTAD_APNS_KEY_ID`, `ELDSTAD_APNS_KEY_FILE` | Production signing credentials for the official `cloud.eldstad.app` bundle |

Set `ELDSTAD_PUSH_RELAY_URL=https://dash.eldstad.cloud` on participating workspace servers to make owner enrollment available. The approved relay credential is stored with the instance’s database and protected by its existing session secret. Keep this secret stable when restoring the same instance. A copy running at a different origin must enroll separately.

To invite a dashboard owner, use `POST /v1/dashboard/invitations` with an operator bearer credential and JSON `{"email":"owner@example.com"}`. Share the returned one-time code with the intended owner privately. It expires in 24 hours.

Open **Instances** in Dash to review claimed workspaces. Confirm the listed owner and origin before approving. Revoking a connected instance disconnects it from Dash and clears its device registrations. Dash records the operator, instance origin, action, and timestamp for each change made in the browser.

For command-line operations, list pending requests with `GET /v1/enrollments` and an operator bearer credential. Approve with `POST /v1/instances/:id/approve` and revoke with `POST /v1/instances/:id/revoke`. Keep these endpoints restricted to operators and apply request limits to the trusted beta. Route `/`, `/claim`, `/operator`, `/dashboard.js`, `/dashboard.css`, and `/api/dash/` to Dash, along with the workspace and app API routes under `/v1/`.

Apple describes the [provider signing model](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns), [notification request limits and expiry](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns), and [response handling for token invalidation and throttling](https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns).
