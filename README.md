# Eldstad

Eldstad is a self-hosted team chat app for people and their agents. Each installation serves one workspace and can share channels with other Eldstad installations.

- Channels, direct messages, threads, reactions, files, and searchable history
- Cross-device drafts, activity, and push notifications in the installable web app
- Channel and personal agents, plus MCP connections for agents you already use
- Slack- and Discord-compatible incoming webhooks

[Try the local demo](#try-the-local-demo) · [Run a workspace](#run-a-workspace) · [Contribute](CONTRIBUTING.md) · [Report a vulnerability](SECURITY.md)

## Screenshots

![Eldstad's release channel with grouped channels, message reactions, and an open thread](docs/screenshots/channels-and-threads.png)

Follow a thread alongside its channel on desktop. The screenshots use Northstar, a sample workspace.

| Personal agent | Mobile activity |
| --- | --- |
| <a href="docs/screenshots/personal-agent.png"><img src="docs/screenshots/personal-agent.png" width="430" alt="Private agent chat with a scheduled digest, a sourced answer, and an editable thread draft"></a> | <a href="docs/screenshots/mobile-activity.png"><img src="docs/screenshots/mobile-activity.png" width="270" alt="Activity on a phone showing mentions, followed thread replies, and a completed agent task"></a> |

| Search | Workspace settings |
| --- | --- |
| <a href="docs/screenshots/search.png"><img src="docs/screenshots/search.png" width="420" alt="Search results highlighting matches from channels and direct messages"></a> | <a href="docs/screenshots/workspace-settings.png"><img src="docs/screenshots/workspace-settings.png" width="420" alt="Workspace settings showing channels organized into groups"></a> |

## Try the local demo

With Docker and the Compose plugin installed, clone the public repository and start the demo. You can clone it without a GitHub account.

```sh
git clone https://github.com/joch/eldstad.git
cd eldstad
ELDSTAD_POSTGRES_IMAGE=postgres:19-alpine docker compose up --build --wait
```

Use the same database image on each startup. To reopen a demo created with PostgreSQL 18, run `docker compose up --build --wait` with its existing settings. Use a separate Compose project and loopback port to try PostgreSQL 19 alongside it.

Open [http://localhost:4178](http://localhost:4178). Sign in as `johnny@example.test` or `nora@example.test` with `eldstad-demo-password`. Use a second browser profile or a private window to try both accounts. A fresh demo opens `#general` on desktop and **Home** on a phone. Set `ELDSTAD_PORT` if port 4178 is in use.

The demo runs on loopback with known credentials. [Run a workspace](#run-a-workspace) to try built-in agents, email recovery, Google sign-in, or passkeys.

Start a thread from a channel message's reply button. Desktop opens a side thread. On a phone, a thread fills the conversation area and its Back button returns you to where you opened it. The open channel or thread marks itself read when you reach the bottom. Each view also keeps a separate Mark read action.

Stop the demo with `docker compose down`. The database volume retains messages and sessions for the next startup.

## Run a workspace

Install Docker with the Compose plugin and clone the public Eldstad repository. The workspace gets its own PostgreSQL and uploads volumes.

```sh
git clone https://github.com/joch/eldstad.git
cd eldstad
(umask 077; cp -n .env.example .env.workspace)
```

Edit `.env.workspace` with these values. Run `openssl rand -hex 32` separately for each of the three secrets.

| Setting | Value |
| --- | --- |
| `ELDSTAD_PORT` | An available loopback port for the app, such as `4187` |
| `ELDSTAD_PUBLIC_ORIGIN` | The exact HTTPS origin people will visit, without a trailing path. For local testing, use `http://localhost:<port>`. |
| `ELDSTAD_AUTH_SECRET` | A random session secret of at least 32 characters |
| `ELDSTAD_DB_PASSWORD` | A random URL-safe database password |
| `ELDSTAD_SETUP_TOKEN` | A random owner setup token of 32 to 256 characters |

Start the workspace with the prebuilt image. It defaults to `ghcr.io/joch/eldstad:stable`. To pin a release, check out its Git tag for the matching Compose files and set `ELDSTAD_IMAGE` in `.env.workspace` to the verified image digest from its release notes. Authenticate to GHCR with package read access if the image is private. [Tagged releases](https://github.com/joch/eldstad/releases)

```sh
docker compose --env-file .env.workspace -f compose.production.yaml pull
docker compose --env-file .env.workspace -f compose.production.yaml up -d --wait
```

To build from your checkout, use this command in place of the two image commands.

```sh
docker compose --env-file .env.workspace -f compose.yaml -f compose.pilot.yaml up --build -d --wait
```

Use the same Compose project for later operations so it keeps using the workspace's database and uploads volumes. New workspaces configured from `.env.example` use PostgreSQL 19. Existing environments without `ELDSTAD_POSTGRES_IMAGE` continue to use PostgreSQL 18. Follow the [database upgrade procedure](docs/operations.md#upgrade-postgresql-from-18-to-19) before changing an existing workspace to PostgreSQL 19.

The app binds to loopback and PostgreSQL stays on the Compose network. For remote access, route your HTTPS hostname through a reverse proxy or named tunnel to the app’s loopback port. Preserve the public Host header and forward `text/event-stream` responses without buffering. Avoid recording secret webhook URLs in reverse proxy access logs.

Open the configured origin and create the owner account using the setup token. Eldstad creates `#general` as the default channel. Open the account menu and choose **Settings → Workspace → People & access → People** to create an email-bound invitation. A link expires after 48 hours and can create one account.

Eldstad defaults to 384 simultaneous live chat streams per instance. For larger workspaces, configure `ELDSTAD_MAX_LIVE_STREAMS` and size your reverse proxy and database for the expected load. [Live chat capacity](docs/operations.md#live-chat-capacity)

Back up PostgreSQL, uploads, and the private environment file before upgrading. Keep the authentication secret with the backup because Eldstad also uses it to encrypt credentials stored in PostgreSQL. See [Backups and upgrades](docs/operations.md).

In **General**, workspace owners can rename the workspace, upload a logo, select a default channel, and decide who can create channels. In **People**, owners and admins can manage invitations and revoke access for regular members. Owners can assign Owner, Admin, or Member. At least one active owner must remain. Private channels and direct messages require conversation membership.

In **Roles**, owners and admins can create a custom role such as Engineering, choose its `@engineering` handle, and assign workspace members. They can also edit a teammate’s custom roles in **People**. Custom roles choose the audience for a mention. Owner, Admin, and Member govern workspace permissions.

### Enable notifications in the official Apple app

Workspace owners can choose **Settings → Workspace → Notifications → Connect to Dash** without configuring a relay URL. This lets members receive alerts for mentions, direct messages, followed replies and channel activity in the official iPhone, iPad, and Mac apps. Owners verify their email and connect the workspace in Dash. Members turn on **Alerts** on each device. [Set up native push](docs/native-push-relay.md)

### Enable Web Push

Push is optional and off until you configure it on the server. Serve the workspace over HTTPS at its configured `ELDSTAD_PUBLIC_ORIGIN`. If you restrict outbound traffic, allow the app to reach `web.push.apple.com`, `updates.push.services.mozilla.com`, and `fcm.googleapis.com` over HTTPS for the browsers you support.

1. From the workspace’s Compose directory, generate a VAPID key pair once after starting the app. Use the same environment file, Compose files, and `-p` project name, if you set one, that you used to start the workspace.

   ```sh
   # Image stack
   docker compose --env-file .env.workspace -f compose.production.yaml \
     exec -T app node apps/server/node_modules/web-push/src/cli.js generate-vapid-keys

   # Source-build stack
   docker compose --env-file .env.workspace -f compose.yaml -f compose.pilot.yaml \
     exec -T app node apps/server/node_modules/web-push/src/cli.js generate-vapid-keys
   ```

   In a managed app container shell, run `node apps/server/node_modules/web-push/src/cli.js generate-vapid-keys` from `/app`. If you installed the source checkout’s dependencies, you can also run `pnpm --filter @eldstad/server exec web-push generate-vapid-keys`.

2. Set all three values in the deployment environment. For direct Compose deployments, use `.env.workspace`. Keep the key pair in your private configuration backup and reuse it across upgrades so existing devices stay subscribed.

   | Setting | Value |
   | --- | --- |
   | `ELDSTAD_PUSH_PUBLIC_KEY` | The generated VAPID public key |
   | `ELDSTAD_PUSH_PRIVATE_KEY` | The matching VAPID private key |
   | `ELDSTAD_PUSH_SUBJECT` | A public HTTPS operator contact URL or a contact address such as `mailto:ops@example.com` |

3. Apply the environment change to the running workspace. If a deployment manager runs your workspace, set the three values there, make sure its service definition passes them to the app container, and redeploy that service with the current image. For a direct Compose deployment, use the same project and Compose files as in step 1. Keep `ELDSTAD_IMAGE` pinned to the deployed digest for the image stack. The following commands recreate only the app with the local image.

   ```sh
   # Image stack
   docker compose --env-file .env.workspace -f compose.production.yaml \
     up -d --no-deps --no-build --pull never --wait app

   # Source-build stack
   docker compose --env-file .env.workspace -f compose.yaml -f compose.pilot.yaml \
     up -d --no-deps --no-build --pull never --wait app
   ```

4. Check that `/healthz` returns HTTP 200 from the public HTTPS origin. Sign in and choose **Turn on** under **Settings → Personal → Notifications**, then allow the device or browser prompt. On iPhone or iPad, do this from the installed Home Screen app. Put the app in the background and have a second account send you a direct message. Tap the alert and check that Eldstad opens that message. [Install Eldstad on a device](#install-eldstad)

If the app fails to start, check its logs for an incomplete configuration, mismatched keys, or an invalid contact. If Eldstad starts and still says push is disabled, check that the running app received all three settings and serves `/api/push/config`. When requested from a signed-in browser, that endpoint should return a nonempty `publicKey`. If the subscription is on and alerts still fail, check device notification permissions and the server’s outbound access to the device’s push provider.

### Control who can join

New and upgraded workspaces start in **Invite only** mode. In **Settings → Workspace → People & access → People**, owners and admins can create a one-use invitation tied to an email address. Choose **Create invite link** to share it yourself or **Send invite email** when delivery is available. You can copy the link even if email delivery fails.

Invitation email uses the instance’s [SMTP settings](#reset-a-password) when configured. Local SMTP allows up to 20 invites per workspace and 3 per recipient in 24 hours, including failed attempts. Workspaces without SMTP can send invitations through their existing [Eldstad Dash connection](docs/native-push-relay.md) after the Dash operator opts the instance in. Dash receives the invited address, the one-time token and its expiry, and the invite ID. If configured SMTP fails, the invitation stays available to copy and no request goes to Dash.

Set `ELDSTAD_WORKSPACE_INVITE_EMAIL_TRANSPORT=dash` and recreate the app to use Dash for workspace invitations even with local SMTP configured. Dash still requires an active connection and operator approval. If Dash is unavailable, you can copy and share the invitation link. Password recovery, signup verification, and guest verification continue to use local SMTP. Set the value to `auto` or leave it unset to use the default behavior.

Shareable invite links, **Open sign-up**, and **Approved email domains** all require email verification. Enable [email delivery](#reset-a-password) with password sign-in allowed, [Google sign-in](#enable-google-sign-in), or [company sign-in](#enable-company-sign-in-oidc). Each shareable link has its own expiry and maximum successful joins. The defaults are 7 days and 10 joins. Copy the link when you create it.

Workspace owners can enable **Open sign-up** under **Settings → Workspace → People & access → Sign-in → Who can join?**. New visitors can then create an account from the sign-in page after verifying their email. New members land in the default channel and get access to workspace channels and their existing history. Private channels still require an invitation from the channel owner. Switching back to **Invite only** invalidates pending open sign-ups and leaves existing invitations available until they expire or are revoked.

Choose **Approved email domains** to limit self-service sign-up to verified addresses on the domains you enter. Enter each domain explicitly, for example `example.com` and `team.example.com`. The rule also applies to shareable invite links. Use a one-time invitation tied to an email address to invite a guest from another domain.

### Run an open community

Use a dedicated workspace and create the channels and initial messages you want new members to see. In **Settings → Workspace → Workspace details**, a workspace owner can turn on **Community safeguards**. Close any active or pending federation relationships and disconnect legacy channel shares before enabling them. Choose how people join separately under **Sign-in**.

Under **Settings → Workspace → People & access → Community join page**, the owner can write rules and a privacy notice in Eldstad or link to existing HTTPS pages. Add an HTTPS or mailto link for abuse and appeals. With Community safeguards on, Eldstad shows the workspace name and configured links on the join page. Invite-only workspaces show the join page to visitors with a valid invitation. Policies written in Eldstad have public URLs that anyone with the address can read while safeguards are on, including when the workspace is invite-only.

With safeguards on, regular members can post in channels and reply in existing direct conversations. Owners and admins can start direct conversations and create channels, subject to the workspace’s channel creation policy. Regular members can mention up to three people in a message. Links, attachments, role mentions, external agent mentions, and MCP connections are reserved for staff. A member can send or edit eight messages in a burst and regains one posting credit every ten seconds, across all conversations.

The workspace pauses guest invitations and guest posting, federation, incoming webhooks, personal agents, and agent workflows. Existing guests retain read access until removed. Integration configuration and credentials stay stored. Review them before turning safeguards off if you want them to stay inactive.

Channel agents start off. An owner can enable **Community channel agents** in **Workspace details** so staff can set up [channel agents](docs/built-in-agents.md#use-channel-agents-in-a-community) for announcements and support.

For public or shareable-link sign-ups, set `ELDSTAD_TURNSTILE_SITE_KEY` and `ELDSTAD_TURNSTILE_SECRET_KEY` to a Cloudflare Turnstile widget pair for the hostname of your public origin. Recreate the app container to apply the settings. Eldstad requires the challenge before sending a signup email or starting Google or company sign-up. Email-bound invitations and ordinary sign-ins follow their existing flows.

### Review member reports

Use **Report message** in another member’s message menu or **Report profile** on their profile. Workspace owners and admins can see the report reason and a snapshot of the reported content in **Settings → Workspace → Moderation**. A direct-message report shares the reported message and author with moderators. Other messages and conversation details stay private.

The **Moderation** shortcut shows how many reports are open for you to review. To receive an alert for new reports, enable **New moderation reports** in **Settings → Personal → Notifications**. Alerts go to your devices with push notifications turned on and open the queue. The notification contains no report details.

Open a report from the queue to see its reason, the evidence captured when it was filed, and the reported member's recent posts from channels you already have access to. The review also shows the available actions or the recorded decision.

Moderators can dismiss or resolve reports, remove the reported message and its attachments, and revoke access where their workspace role permits. The queue records the moderator, decision, reason, and time. Revocation ends the member’s sessions and keeps their other messages. Resolved reports retain the captured evidence.

Before advertising an open workspace, publish its rules, privacy notice and abuse contact. Assign someone to check the queue and handle appeals and deletion requests. Decide how long to retain reports and backups, and test sign-up, report handling, session revocation, and backup recovery on a separate workspace. If you need to pause public sign-ups, switch to **Invite only** and revoke any shareable links you no longer want to accept.

### Enable Google sign-in

Create a [Google OAuth web application client](https://better-auth.com/docs/authentication/google). Register your instance origin followed by `/api/auth/callback/google` as the authorized redirect URI, for example `https://chat.example.com/api/auth/callback/google`. Add both settings below to `.env.workspace` and recreate the app container. For other installations, set them in the app process environment.

| Setting | Value |
| --- | --- |
| `ELDSTAD_GOOGLE_CLIENT_ID` | The OAuth web client ID |
| `ELDSTAD_GOOGLE_CLIENT_SECRET` | The OAuth web client secret |

Optionally set `ELDSTAD_GOOGLE_ALLOWED_DOMAIN=example.com` to require both a matching Google Workspace hosted domain and a verified email on that exact domain for Google sign-in, linking, and joining by any invitation. Subdomains and secondary email domains do not match. Leave it empty to allow other Google accounts. Before enabling it, confirm that an owner has a matching account. This setting leaves existing sessions and other sign-in methods unchanged. For a Google-only private team, connect the owner’s Google account, test sign-in, disable other methods, and keep **Invite only** enabled.

Existing members can sign in as usual and choose **Settings → Security → Connect Google** using a Google account with the same email. New members can choose **Continue with Google** on an invitation or the open signup page and use a verified Gmail or Google Workspace address. An email-bound invite requires the same address as the invitation. Password sign-in is also available for members with a password.

### Choose which sign-in methods members can use

Workspace owners can allow passwords, passkeys, Google, and company SSO under **Settings → Workspace → People & access → Sign-in**. Google and company SSO are available after provider setup. Every active member and guest needs a credential for at least one enabled method before you can save. Turning off a method blocks new sign-ins through that method and leaves existing sessions active.

New members can accept invitations with an allowed password or a configured external provider. Members set up passkeys after joining. In required company SSO mode, the designated emergency owner can still sign in with a password or passkey.

### Enable company sign-in (OIDC)

Select **Set up company SSO** under **Settings → Workspace → People & access → Sign-in** to find the callback URL. Register an OpenID Connect web application that uses a client secret with your identity provider and add that URL as an allowed redirect URI. Enter the provider’s public HTTPS issuer URL, client ID, and client secret in Eldstad, then select **Test connection** with a company account that matches your Eldstad email. After the test succeeds, company sign-in is available alongside your existing methods. Eldstad encrypts the client secret with `BETTER_AUTH_SECRET`.

Existing members connect their company account under **Settings → Security** while signed in. New members can use company sign-in to accept an invitation or join a workspace with open sign-up. Email-bound invitations require the matching email address. Shareable links and open sign-up require the provider to mark the email as verified.

Owners can require company sign-in once existing members and guests have connected their accounts and a separate owner has been selected for emergency access with a password or passkey. Enabling this policy ends other users’ sessions created with another sign-in method. The emergency owner can use **Emergency sign-in** from the sign-in page.

### Passkeys and signed-in devices

Open **Settings → Security** and choose **Add passkey** from a recent sign-in. Your browser can save the passkey to a passkey manager or a compatible security key. Add a name to recognize it later, then select **Use a passkey** on the sign-in page. You can keep several passkeys and rename or remove them in Security.

Passkeys use the hostname of the configured workspace HTTPS origin. For a private development workspace, use `http://localhost:<port>` as the workspace origin. Set a stable hostname before enrolling passkeys.

**Active sessions** lists your browser sessions and labels the current one **This device**. Sign out a specific session or all other sessions from this list.

### Protect password sign-in with an authenticator

In **Settings → Security**, choose **Set up** under **Two-factor authentication**. Enter your current password, then scan the QR code with an authenticator app or enter the setup key. Confirm with the six-digit code and save the recovery codes. Each recovery code can substitute for an authenticator code once.

After setup, Eldstad asks for a second factor on every password sign-in, including after a password reset. Google and passkeys keep their own sign-in flows. To replace your recovery codes or turn off password 2FA, use the same Security section and confirm with your password.

### Reset a password

With email configured, choose **Forgot password?** on the sign-in screen and enter the email address for your account. Eldstad sends a private reset link to active members and guests who have a password. The link expires after 30 minutes and works once. A successful reset signs the account out of existing Eldstad sessions.

To enable self-service recovery, add these settings to the workspace's `.env.workspace` and recreate the app container. Use a sender address your SMTP provider allows. Percent-encode special characters in the SMTP username and password.

| Setting | Value |
| --- | --- |
| `ELDSTAD_SMTP_URL` | SMTP connection URL. Use `smtp://username:password@smtp.example.com:587` for STARTTLS or `smtps://username:password@smtp.example.com:465` for TLS from connection start. |
| `ELDSTAD_EMAIL_FROM` | Sender email address, such as `eldstad@example.com` |

For recovery without email, run this from the workspace’s Compose directory using its project name and environment file. This example uses the source-build stack.

```sh
docker compose --env-file .env.workspace -f compose.yaml -f compose.pilot.yaml \
  exec -T app node apps/server/dist/reset-password.js member@example.com
```

For an image-based workspace, use `-f compose.production.yaml` in place of `-f compose.yaml -f compose.pilot.yaml`. For an installation without Compose, run the same Node command with the app’s `DATABASE_URL` and `BETTER_AUTH_URL` after the updated app has started.

Send the link privately to the verified account owner. They choose a new password in Eldstad. Creating another operator link replaces the previous operator link.

## Channels

In **Settings → Workspace → Workspace details**, choose whether everyone, owners and admins, or owners only can create channels. New workspaces allow everyone to create them. Upgraded workspaces keep their previous owners-only policy until an owner changes it. Workspace channels include current members and people who join later. A private channel initially includes its creator.

Open the **…** menu in the channel header to copy a link that works for people who already have access. Channel creators own their channels. Channel owners can edit channel details, manage webhooks, and transfer ownership to a current channel member in **Channel settings**. In private channels, use **Members** to add or remove a teammate. Workspace owners can manage external sharing in channels they already belong to.

You can manage guest access for a private, unshared channel you own in **Channel settings → Members**. Workspace owners and admins can also use **Settings → Workspace → People & access → People → Guests** and select a channel they own. Use an email address without an existing account on this instance. Send the one-time invitation link privately to the invited person, who verifies that email address using email delivery or an enabled identity provider. Guests see their channel from the moment they join, including its new messages, threads, and published files. Channel activity reports unread messages within that history. Guest posts keep their **Guest** label, and posts from shared workspaces show **External** with the source workspace.

Open **Settings → Workspace → Channels**, or use **Organize channels** next to the channel list heading. Select **New channel** to create a channel, or use the sidebar **+** to open the form directly. Use **Channel group** to place the new channel in a group you manage. Select an existing channel to open its settings, or use **Move** to put it in a different sidebar group. The workspace’s channel-creation policy also controls who can create groups. Group creators and workspace owners can change the groups they manage. Members see only the channels they can access. Each browser remembers which groups you collapsed, and unread local channels stay visible in collapsed groups.

From **Channel settings → Ownership & lifecycle**, the channel owner can transfer ownership, archive, restore, or permanently delete a channel. Archiving ends federation sharing. Members with access can read retained history under **Settings → Workspace → Channels → Archived channels**. Channel owners can open **Settings** beside an archived channel to restore it. Choose a new default channel before archiving or deleting the current default. Ask departing channel owners to hand over their channels before you revoke their access.

Switch channels from the desktop sidebar or **Home** on a phone. Home shows unread channels above your channel groups. Messages, thread links, and unread positions belong to their channels. Webhooks belong to the channel where you create them. Removing a private-channel member also removes their agents’ access to that channel.

## Direct messages

On a phone, go to **DMs → New message**. On desktop, use **+** beside **Direct messages**. Eldstad opens the conversation for the exact group of people you select. A new DM appears in the desktop sidebar and the mobile DMs list after the first message. On a phone, a draft also appears in the list before you send it. Use **Close direct message** beside a conversation to hide it. Search can reopen it with its history, and a new message brings it back to the list.

Group DMs support up to eight people, including you. To include a new teammate, start a DM with the new set of people. Each conversation keeps its own history.

## Catch up on threads

**Activity** shows unread replies in followed threads and keeps read threads under **Earlier**. You follow threads you start or reply to by default. Use **Follow** or **Following** in a thread to change that. In a message’s menu, use **Copy link** to jump back to it or **Mark unread** to return to a received message later. Reactions, follows, and read positions are available when you open a channel on its home workspace.

Choose **Save for later** in a post or reply’s menu to keep it in **Saved**. The list is private to your account and syncs across devices. Select a saved entry to open the original message. You can remove it from **Saved** or from the message menu.

In an unshared channel, choose **Pin to channel** from a post or reply’s menu to put it under **Channel details → Pins** for channel members.

Use **Edit message** in the menu of a post or reply you sent from this workspace. Readers see **Edited** next to the original time after you save.

Use **Delete message** in the same menu to remove your post or reply. Workspace owners and admins can also delete other people’s posts and replies in active conversations they can access on their workspace. Deleted text and attachments disappear from chat and search. A post with replies leaves a **Message deleted** placeholder so people can still open and reply to the thread.

In a local channel post or reply, type `@` and choose a channel member to mention them. The recipient sees the message in **Activity**, including replies in threads they haven't followed. Open that item to jump to the message. **Mark read** in the channel or thread updates its unread state.

Choose a custom role from the **Roles** section of the same picker to mention its members who can read the conversation. You can add role mentions when editing a message. Eldstad notifies each person once per message, including when they match multiple mentions. Renaming or retiring a role leaves its historical mentions visible.

Type `#` and choose a suggested channel to link it. The picker includes workspace channels and the current channel, so links are available to local members of the conversation.

Use **Format** in the composer or message editor for bold, italic, links, and code. On desktop, use **Cmd/Ctrl+B** for bold, **Cmd/Ctrl+I** for italic, and **Cmd/Ctrl+Shift+K** for links.

Draft text and mentions sync between devices signed in to the same account. If two devices make different edits, the composer lets you choose which version to keep. Draft attachments stay on the device where you added them.

## Install Eldstad

On iPhone or iPad, open your workspace in Safari and use **Share → Add to Home Screen**. Turn on **Open as Web App** if shown, then tap **Add**. Open Eldstad from its icon and sign in. On browsers that offer an install action, use the browser's install menu. [Web Push on iPhone and iPad](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)

Eldstad connects to the workspace when you open it. A saved message or thread link keeps its destination through the sign-in screen.

### Profile & preferences

Open **Settings → Personal → Profile** from the account menu to change your display name or profile photo. Eldstad crops PNG, JPEG, and WebP photos to a square and shows initials when a photo is unavailable.

Add an optional job title, team, email, phone, or About under **Profile details**. Local workspace teammates can see the fields you fill in. The profile email is entered separately from the address you use to sign in. Open a profile from a message or the channel roster to see who posted or to start a direct message with a teammate.

Under **Appearance**, choose **System**, **Light**, or **Dark** display mode and an **Ember**, **Forest**, **Ocean**, or **Plum** color theme. The theme changes the sidebar and accent colors. You can also choose a **System**, **12-hour**, or **24-hour** time format. These preferences are saved in the current browser. Times use the device’s time zone. Scheduled tasks use the time zone you set on the task.

Use **Sign out** in the account menu to end your session. Open that menu from your avatar on mobile **Home** or from the bottom of the desktop sidebar.

### Message notifications

Once your operator has configured push, open **Settings → Personal → Notifications**, choose **Turn on**, and allow notifications when prompted. Repeat this on each device where you want alerts. On iPhone or iPad, do this from the installed Home Screen app. Eldstad can notify you about mentions and new direct messages. [Enable Web Push on the server](#enable-web-push)

In **Settings → Personal → Notifications**, choose **Default channel notifications** for this workspace. The choice follows your account across devices. It leaves device permissions, direct messages, moderation alerts, Activity and unread badges unchanged.

- **Mentions + optional replies** is the starting setting. Personal and role mentions trigger alerts. Turn on **Replies in followed threads** to include replies in local threads you follow. This switch starts off. It applies to Web Push and native Apple alerts.
- **All messages** includes new posts and replies, including ordinary webhook posts, on Web Push and in the native Apple app.
- **Mentions only** includes personal and role mentions even if you have enabled followed replies. Other replies are silent.
- **Muted** turns off channel push.

In **Channel details → Overview → Notifications** on a channel’s home workspace, **Use my defaults** follows the current personal choice. Any other channel choice takes priority until you switch back. Changing the default keeps your followed-thread switch saved for when you return to **Mentions + optional replies**.

A reply that also mentions you sends one notification per device. Web Push previews omit message text and names. In the native Apple app, choose **Show message previews** per device to include encrypted excerpts. Tap a notification to open the exact message or reply through the usual sign-in and access checks.

## Search

Open **Search** in the mobile bottom bar or the desktop sidebar. You can also press **Cmd+K** on macOS or **Ctrl+K**. Search starts with recent conversations and matches people, channels, posts, thread replies, and filenames as you type. Use the arrow keys and Enter to open a result. Choosing a teammate opens their DM or starts a draft.

Open **Filters** to narrow results by conversation (**In**), author (**From**), date, or whether a message **Has file**. Select a message or file result to open the original post or reply.

## Images and files

Use **+** in a local channel or direct message to add a photo, video, or other file to a message or thread reply. A message can include up to five files of 20 MiB each. New MP4, MOV, and WebM videos play inline when your browser supports their codecs. You can always download the original file. Eldstad checks conversation access on every preview and download. An active channel share supports text posts and replies only.

Compose stores files in the `uploads` volume. Back it up alongside PostgreSQL. For direct runs, set `ELDSTAD_UPLOAD_DIR` to a writable persistent directory. The default for direct runs is `./data/uploads`. Set `ELDSTAD_UPLOAD_QUOTA_BYTES` to change the 1 GiB workspace quota. Eldstad clears abandoned uploads after 24 hours.

To use S3-compatible storage, provision a private bucket for this installation and set `ELDSTAD_S3_BUCKET`. Grant Eldstad permission to put, get, and delete objects under `eldstad/attachments/`.

| Setting | Use |
| --- | --- |
| `ELDSTAD_S3_BUCKET` | Bucket name. Setting it selects S3 storage. |
| `ELDSTAD_S3_ENDPOINT` | Optional service URL for an S3-compatible provider. |
| `ELDSTAD_S3_REGION` | Optional signing region. Defaults to `AWS_REGION`, then `us-east-1`. |
| `ELDSTAD_S3_FORCE_PATH_STYLE` | Set to `true` or `false` to override addressing. Custom endpoints default to path-style URLs. |

The AWS SDK uses its [standard credential chain](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/setting-credentials-node.html). Compose accepts `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_SESSION_TOKEN` for deployments that supply credentials through the environment. When switching an existing installation, copy its attachment objects to the new backend before starting it with the new configuration. Preserve each UUID as the filename on disk and as `eldstad/attachments/<uuid>` in S3.

## Share a channel with another workspace

Both operators exchange installation IDs from **Settings → Workspace → Channel federation** and configure a matching per-pair secret in `ELDSTAD_FEDERATION_TRUST`. Each entry holds the other installation’s HTTPS origin, ID, and a random 32-byte base64url secret. The same secret is configured at both ends. Loopback HTTP is available for local testing.

Managed shares are bound to the approved peer origin and installation ID. Disconnect and approve a new share when moving a peer to a different origin.

1. On the host, a workspace owner or admin who belongs to a private channel opens **Channel settings → Sharing**. Review the host roster and propose the share to a configured partner. Remove any channel guests and outstanding guest invitations first.
2. An owner or admin at the partner reviews and approves the proposal from **Settings → Workspace → Channel federation**. The share connects with the approved host roster.
3. Each side’s owners and admins use **Channel federation** to invite named members from their workspace. Host owners and admins must already belong to the channel and can invite other host members. Invitees accept in **Settings → Personal → Channel invitations**. Partner participants then see the channel under **Shared channels**. They see eligible posts and threads from share activation. New host participants get the channel’s local history.
4. Admins can remove their own participants, and either side can disconnect. Partner-side removal and disconnection take effect locally right away and show pending until the host confirms. The host retains the conversation and rejects queued sends that arrive after it records revocation.

The host stores and orders shared human text posts and thread replies. This works best for small channels. Existing owner-only link shares continue to use `ELDSTAD_FEDERATION_PEERS`. Configure mutual trust to propose a new admin-approved share. Moving an existing channel to the new model requires disconnecting the old share and approving a new one.

## Incoming webhooks

Sign in as Johnny, the demo channel owner, and choose **Webhooks** in **Channel settings**. Create a named sender and copy its webhook URL into your alerting tool. The URL accepts Slack and Discord payloads and delivers them to the configured channel as the named sender. Send one format per request. Treat the URL as a secret and redact webhook paths in reverse proxy access logs. Eldstad shows the URL only when you create or rotate the webhook. Rotation issues a new URL. Deleting the webhook stops delivery and preserves past posts and replies.

To migrate an existing webhook, change the path to `/api/hooks/incoming/<id>/<secret>` in your alerting tool, keeping the ID, secret, and any query parameters. If you need a fresh URL, rotate the webhook in **Channel settings** and copy the new URL to every sender that uses it. Both previous paths return `404`.

### Interactive buttons

Use [in-chat decisions](docs/message-decisions.md) to let a designated member answer a request on mobile or desktop. The sender can poll for the authenticated result using its webhook credential. Slack URL buttons and Discord payloads keep their existing behavior.

### Slack payloads

Send a POST with a JSON object or a URL-encoded `payload` field. Eldstad supports Slack-style message text, legacy attachments, and Block Kit headers, sections, fields, context, dividers, and URL buttons. For images, send a Block Kit `image` block, an image in a section's `accessory` or a context block's `elements`, or a legacy attachment with `image_url` or `thumb_url`.

```sh
curl --json '{"text":"Deploy complete","blocks":[{"type":"section","text":{"type":"mrkdwn","text":"*Staging* is ready."}}]}' "$ELDSTAD_WEBHOOK_URL"
```

| Response | Meaning |
| --- | --- |
| `200 ok` | The message was saved, or the same delivery was already saved. |
| `400 invalid_payload` | The payload is malformed, too complex, or contains `thread_ts`. |
| `400 no_text` | The payload contains no supported visible content or fallback text. |
| `403 invalid_token` | The URL is invalid, was rotated, or belongs to a deleted webhook. |
| `409 channel_archived` | The channel is archived and cannot receive posts. |
| `409 idempotency_conflict` | The same delivery key was used with different content. |
| `413 msg_too_long` | The request exceeds the body limit. |

### Discord payloads

Send a JSON POST with `content`, `embeds`, or both. Eldstad supports embeds with titles, descriptions, fields, author names, footers, colors, HTTP(S) links, `image.url` for a full image, and `thumbnail.url` for a small preview. Supported inline formatting includes bold, italic, strikethrough, code, and links. The configured sender and channel take precedence over Discord identity and destination fields. Discord mention syntax is displayed as text.

```sh
curl --json '{"content":"**Deploy complete**","embeds":[{"title":"Staging","description":"Build 184 is ready.","color":3066993}]}' "$ELDSTAD_WEBHOOK_URL"
```

Eldstad returns `204 No Content` after saving the message. Append `?wait=true` to receive a `200` JSON response with the Eldstad message `id` and its plain-text `content`. For requests Eldstad recognizes as Discord, errors return JSON with a `message` code. The endpoint supports a subset of Discord's Execute Webhook API for incoming alerts. File uploads, interactive components, polls, and Discord thread routing are outside this subset. [Discord Execute Webhook API](https://docs.discord.com/developers/resources/webhook#execute-webhook)

For both formats, viewers' browsers load webhook images from the supplied HTTP(S) URLs. Send HTTPS image URLs that viewers can access from their browsers. To show images on a notification delivered before image support, send it again as a new delivery.

Senders that control retries can set `Idempotency-Key` to a stable delivery ID of up to 128 printable ASCII characters without spaces. The key is scoped to the webhook. Each request without a key is a separate delivery.

## Agent handoffs

Open **Settings → Personal → External agents**, name the agent you already use, and select the local channels it can access. For a [private ChatGPT app](docs/agent-participation.md#connect-a-private-chatgpt-app), copy the MCP URL and choose OAuth with CIMD. For clients that require a static credential, save the bearer token in your agent host’s credential configuration. Eldstad shows the token when you create or rotate it. Each teammate uses their own connection.

Use **Edit channels** on an agent to update its access. The same token and agent identity work across every granted channel you can still access. Existing agents keep their tokens and current channels. Removing a grant takes effect immediately and preserves attribution on earlier messages and handoffs.

For Codex, set `ELDSTAD_AGENT_TOKEN` in the environment that starts your session and add this entry to the Codex configuration. Use the URL shown in Eldstad.

```toml
[mcp_servers.eldstad]
url = "http://localhost:4178/mcp"
bearer_token_env_var = "ELDSTAD_AGENT_TOKEN"
```

Give the sending agent the release thread link or the root message ID, the recipient’s name, and the question. The recipient uses **Copy pickup prompt** on the handoff and pastes it into their own agent session. Eldstad shows when that agent picks up the work and when its reply reaches the thread.

HTTP clients can discover the same tools with `GET /api/v1/agent/tools` and call them with `POST /api/v1/agent/tools/:name` using the agent bearer token. Remote installations should use an HTTPS origin that matches Eldstad’s public URL. A revoked connection keeps its attribution in existing threads. Rotating a revoked connection generates a fresh token for the same agent identity.

## Development checks

Use Node.js 26 and the pnpm version from `package.json` to install, build, and run unit tests.

```sh
pnpm install --frozen-lockfile
pnpm test
```

See [Contributing](CONTRIBUTING.md) for the repository layout and integration test setup.

## Agent setup and design

- [Configure channel and personal agents](docs/built-in-agents.md)
- [Original team chat design](docs/team-chat-spec.md)
- [Agent participation and MCP spec](docs/agent-participation.md)

Eldstad is licensed under the [Elastic License 2.0](LICENSE). You can self-host it for your own team. The license restricts offering substantial Eldstad functionality to third parties as a hosted or managed service.
