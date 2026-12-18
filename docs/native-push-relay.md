# Native push for self-hosted Eldstad

The official Eldstad app can receive alerts for mentions, direct messages and optionally replies in followed threads from a self-hosted workspace on iPhone, iPad, and Mac. Choose **All messages** in a channel to also receive alerts for its new posts and replies, including incoming webhooks. Eldstad Dash manages the Apple Push Notification service (APNs) credentials and forwards alerts to devices that have opted in to that workspace.

## Connect your workspace

1. Make sure the workspace can reach `https://dash.eldstad.cloud` over outbound HTTPS. Eldstad includes this address by default. Opening setup or settings on an unconnected workspace makes no request to Dash. Choosing **Connect to Dash** sends the workspace address to Dash and starts enrollment. A private or VPN-only workspace can use Dash as long as members can reach the workspace from their devices.
2. Sign in as a workspace owner. Choose **Connect to Dash** during workspace setup or under **Settings → Workspace → Notifications**. Choose **Open Eldstad dashboard** to open the connection link. You can also skip this step during setup and return to it later.
3. If you’re new to Dash, choose **Create a free account**, request a verification email, then open its link and create your account. Sign in if you already have a Dash account and verify your email if prompted. Return to the connection tab, check that the workspace address matches yours, and choose **Connect instance**. If the connection tab is gone or the link has expired, return to your workspace and choose **Get a new link** or **Connect to Dash**.
4. Back in the workspace, choose **Check status** to confirm it shows **Connected**. You can see the connection in [Dash](https://dash.eldstad.cloud) and disconnect it there or in the workspace’s notification settings. Disconnecting stops native alerts for all members of that workspace.

Dash connects eligible workspaces automatically after the owner verifies their email. Dash limits how many workspaces each owner can connect and how many new workspaces can connect each day. Reconnecting after an operator revocation can require review. If the **Notifications** section is missing, check that you’re signed in as an owner on a non-demo workspace and that the operator has enabled Dash setup.

### Operator controls

To hide Dash setup and suspend workspace requests to Dash, set `ELDSTAD_DISABLE_DASH=true` in the server environment and restart the app. For Compose, set it in `.env.workspace` and recreate the app service with your usual Compose files and project name. This also suspends Dash invitation email. Local SMTP, Web Push and direct APNs keep their own settings.

The opt-out takes precedence over `ELDSTAD_PUSH_RELAY_URL`. Existing installations can keep the official URL or remove it. With the same workspace origin and session secret, previously requested enrollments resume automatically, including pending retries. Disabling Dash leaves the enrollment in place. To revoke it, disconnect before disabling Dash. Device registrations can expire while disabled.

Keep your workspace session secret stable when restoring the same instance because it protects the stored relay credential. A copy at a different origin must connect separately.

## Turn on alerts on each device

1. Install an official Eldstad build with device verification support. If you’re testing through TestFlight, use the latest build available to you for that device.
2. Add the workspace to the app and sign in. Choose **Alerts** in the workspace rail, choose **Turn on push**, and allow notifications when prompted. On iPhone, open the workspace rail from **Home** first. Keep Eldstad open until it confirms the device. Repeat for each device and workspace where you want alerts.
3. To include a short excerpt, sender and (for channel messages) channel name in chat alerts, choose **Show message previews** in **Alerts**. Previews are optional and encrypted for the receiving device. Your system notification settings control when a preview appears on a locked device.
4. To check delivery, put Eldstad in the background and have a second account mention you. Tap the alert to check that Eldstad opens the matching workspace and message or thread. Use **Alerts** to turn notifications off for this workspace on this device.

On Mac TestFlight build 1.0 (8), enabling message previews can fail while Alerts are on. Dash still sends the generic mention alert. Use a newer signed build with the preview signing fix to test message previews.

## Daily allowance

The free allowance is **500 notifications per workspace per day**, with a cap of **100 per device within that workspace**. Dash counts each destination device once per notification and keeps the original charge if delivery is retried. The same device has a separate allowance in each workspace. The instance card in Dash shows today’s usage and the next reset time. Allowances reset at **midnight UTC**.

## How native push works

```mermaid
sequenceDiagram
    participant App as Eldstad app
    participant Workspace as Self-hosted workspace
    participant Relay as Eldstad relay
    participant Apple as APNs
    App->>Workspace: Turn on Alerts while signed in
    Workspace->>Relay: Request a short-lived pairing ticket
    Workspace-->>App: Pairing ticket
    App->>Relay: Start verification with ticket and device token
    Relay->>Apple: Send a one-time verification alert
    Relay-->>App: Pending registration receipt
    Apple-->>App: Deliver the verification proof
    App->>Relay: Acknowledge the proof using the device receipt
    App->>Workspace: Confirm receipt in the same session
    Workspace->>Relay: Activate that registration
    Workspace->>Relay: Alert kind, opaque reference, and optional encrypted message preview
    Relay->>Apple: Generic alert with optional ciphertext
    Apple-->>App: Deliver notification
    App->>Workspace: Resolve the reference after a tap
```

The workspace checks the active owner session before it requests enrollment from Dash. It stores a revocable relay credential and gives the owner a short-lived connection link. Workspace servers and apps use the Dash `/v1/` API for pairing and delivery. All workspace-to-Dash calls use outbound HTTPS. Workspace creation and sign-in remain available during a relay outage.

## Device opt-in

- In the official app, the user turns on **Alerts** for the selected workspace. Show that Eldstad’s relay and Apple will deliver notifications, then request system permission if needed. The authenticated workspace asks the relay to mint a single-use ticket for this attempt. The ticket expires within minutes. The workspace ties it to the current account, session, and installation.
- The native app redeems the ticket at the fixed first-party relay endpoint with the APNs device token and an opaque ID for the saved workspace on this device. The relay returns an opaque registration receipt and a device-only capability. The app keeps the capability in the Keychain and the relay stores its hash. The workspace receives only the receipt.
- The relay sends a generic, rate-limited APNs verification alert. The proof travels inside that alert. The app acknowledges it directly to Dash while open. It can receive the proof through the foreground handler or recover the matching alert from Notification Center. If verification times out, the user turns on Alerts again.
- The relay holds the registration as pending until the device proves receipt and the workspace validates the exact pairing attempt and saves the local account and session binding. Workspace activation authenticates the instance and is safe to retry. Renewal can reuse proof for the same verified device token, instance, and saved workspace using its current receipt and device capability. A changed token requires another explicit opt-in.
- Dash requires verified device opt-in for new registrations. Abandoned pending records expire without becoming eligible for sends.

## Delivery and notification taps

- The [workspace push queue](../apps/server/src/store-push.ts) checks that the session and recipient are still eligible before each attempt. Its relay request contains the registration handle, an event ID, a short expiry, and an opaque notification reference.
- The relay authorizes every send against the instance credential and its active registration. It builds the APNs payload with a generic mention or channel alert, saved-workspace ID, and opaque reference. The relay controls the bundle ID, Apple environment, urgency, and payload size. A workspace can alert only the devices paired with it.
- The workspace stores the opaque reference with its target message and intended recipient for a short retention window, initially seven days. The app opens the matching saved workspace and resolves the reference through its authenticated session. The workspace rechecks current access and returns an internal message or thread destination. A deleted message, expired link, changed account, or unreachable workspace falls back to opening that workspace with an explanation.
- When a user opts in to message previews, the workspace [encrypts the preview using the device’s public key](../apps/server/src/native-push-preview.ts). The relay envelope binds the text to the saved workspace and notification reference. The relay forwards the ciphertext and the notification service extension decrypts it on-device. Channel posts, direct messages and followed replies share the same generic alert kind. The encrypted DM title includes only the sender. Generic alerts remain usable if decryption fails or previews are turned off.

## Privacy, reliability, and abuse limits

| Component | Data it needs |
| --- | --- |
| Workspace | Account and session, opaque relay registration, permissions, message, and the reference-to-destination mapping |
| Relay | APNs token, instance and saved-workspace IDs, registration state and expiry, and short-lived delivery status |
| Apple | APNs token, fixed alert, and opaque routing fields. Optional previews are encrypted for the device. |

- Keep message text, account IDs, channel IDs, message URLs, workspace session cookies, and preview private keys out of the relay. The relay can observe delivery timing and correlate registrations that use the same APNs token. Keep tokens out of logs, protect them at rest, and expire inactive registrations.
- The relay independently enforces enrollment and delivery limits, and operators can revoke a workspace’s access. The relay rejects expired, revoked, cross-instance, and unknown handles.
- Dash uses an APNs challenge to verify that the official app on the target device approved the specific pairing attempt.
- Keep the existing workspace outbox as the retry queue. The relay calls APNs with a bounded timeout. Deduplicate attempts by instance, destination registration generation, and event ID. Reuse a stable APNs ID for retries of that delivery. A timeout after Apple has accepted a request can still leave delivery uncertain. Use short APNs expirations so stale mentions do not accumulate. Retry transient errors within the event lifetime. When APNs invalidates a token, retire only the affected registration generation so an old response cannot invalidate a refreshed token.
- On turn-off or workspace removal, revoke the registration with the device capability. If offline, persist the pending revocation and keep the capability until the relay acknowledges it or the lease expires. On local binding deletion, including sign-out and revoked membership, queue a revocation transactionally for retry. The workspace stops producing eligible sends immediately. Registrations have a renewable lease to bound stale state when a workspace disappears. An alert already accepted by APNs may still arrive until it expires. Clear preview keys locally when previews are disabled or the workspace is removed.

## Other delivery paths

Browser notifications and installed web apps use [Web Push](../README.md#enable-web-push). A workspace moving from direct APNs to Dash can ask users to turn **Alerts** on again so their devices verify their new registrations. During that transition, each native subscription uses a single delivery path.

The planned shared provider for Apple and Android is Firebase Cloud Messaging, which forwards Apple notifications through APNs. Before changing the current Apple delivery path, verify registration, receipt, encrypted previews, and thread taps on signed Mac and iPhone or iPad builds. Verify that existing opt-ins can move without duplicate alerts. A future Windows client can use the same Dash API. [FCM architecture](https://firebase.google.com/docs/cloud-messaging/fcm-architecture) · [Windows Push Notification Services](https://learn.microsoft.com/en-us/windows/apps/develop/notifications/push-notifications/)

Apple describes the [provider signing model](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns), [notification request limits and expiry](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns), and [response handling for token invalidation and throttling](https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns).
