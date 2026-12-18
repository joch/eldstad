# Eldstad for iPhone, iPad, and Mac

The Capacitor app lets you save multiple Eldstad servers on one device. Each server has its own persistent sign-in and local drafts. Switching via the rail also keeps unsent attachments while the workspace browser stays open. At launch, Eldstad reopens the last signed-in workspace or the first saved workspace with a valid session.

On wider iPad and Mac windows, use the rail beside the channel sidebar to switch workspaces. Hover over a tile or touch and hold it to see the workspace name and server address. Tiles without a logo show initials, with a number added when initials repeat. The edge handle just above the account menu hides or shows the rail. In a compact window, open the rail from Home with the workspace heading or the edge handle. Eldstad remembers the wide and compact choices separately. Use the plus after the workspace tiles to open **Manage workspaces** or the bell at the bottom for **Workspace notifications**. On signed-out screens that show a **Workspaces** button, use it to return to the picker.

## Run locally

Use Node.js 26 and Xcode with an iOS simulator runtime. From this directory:

```sh
npm ci
npm test
npm run sync:ios
open ios/App/App.xcodeproj
```

Select an iPhone or iPad simulator in Xcode and run the App scheme. The app requires iOS or iPadOS 17 or later for per-workspace storage. Add the HTTPS base URL of a workspace. Debug builds also accept HTTP on loopback for the Compose demo.

For the dedicated Mac app, select **My Mac (Mac Catalyst)** in the App scheme. This build requires macOS 14 or later and uses the same workspace picker and hosted web client.

For a two-server test, start two disposable demos on different host ports using the setup in the repository README. Add both URLs, sign in with a different demo user on each server, then switch between them in the rail to check that the sessions persist independently. In the picker, **Add and open** checks the server and opens it for sign-in. Choose a saved row to open it or use its **…** button to rename or remove it. Removing a server also clears its data on this device.

## Apple signing

The official bundle ID is `cloud.eldstad.app`. To sign an official build, select the Eldstad Apple Developer team in Xcode. The dedicated Mac build keeps this ID and the existing notification service extension, and uses macOS distribution profiles and entitlements. Upload the Mac archive to the macOS platform of the existing App Store Connect record for internal TestFlight.

Before uploading, verify that `EldstadNotificationPreviewKeychainGroup` in the built app and notification service extension’s `Info.plist` is the same fully qualified group and appears in both signed `keychain-access-groups` entitlements. Use `plutil` to read the built plists and `codesign -d --entitlements :-` to inspect each bundle. The official Eldstad team ID matches its App ID prefix.

Before a Mac release, verify migration from the iPad app on Apple silicon, including saved workspaces and sign-in state. In the signed Mac build, verify a real mention, an opted-in message preview, and opening the matching thread with the app both running and quit.

## Google sign-in

Paste the workspace address or a full Eldstad invitation link (`/join#eld_link_…` or `/join#eld_inv_…`) into the picker. An invitation opens the matching workspace even if it is already saved. The picker saves only the workspace details. Paste the link again if you leave before joining.

Select **Continue with Google** to open the system authentication browser. After choosing an account, you return to the same workspace. Cancelling leaves the form available for another attempt. The app requests an ephemeral browser session. Only the initiating workspace page has the verifier needed to redeem the one-time callback code.

This requires an updated workspace server and web client with Google enabled. Google still redirects to the server's usual HTTPS callback. No new Google redirect URI or per-workspace app registration is required. Company SSO remains unsupported in the app.

## Native chat notifications

For a self-hosted workspace, follow the [native push guide](../../docs/native-push-relay.md) to connect it to Eldstad Dash. In a signed-in workspace, open **Workspace notifications** using the bell in the rail, choose **Turn on push**, and allow notifications in the system prompt. On iPhone, open the rail from Home. Use the same control to turn notifications off for that workspace. A dot on a workspace tile reports unread items in that workspace’s Activity view. Eldstad checks signed-in workspaces while the rail is visible. While the app is active, it also clears a matching delivered alert from Notification Center after the workspace confirms that the item was read. This requires a server that supports read-state checks and an alert with a recipient-bound reference. Test delivery on a physical device with a signed build by mentioning the opted-in account from another account.

Choose **Show message previews** in **Workspace notifications** to see the sender and an excerpt for mentions, channel posts, direct messages and followed replies in that workspace. Channel alerts also show the channel name. Previews are optional and encrypted for the device. If the device can't decrypt an excerpt, it shows the generic alert. The iPhone's **Show Previews** setting controls when notification contents appear on the Lock Screen.

## Internal TestFlight push diagnostic

Run `npm run sync:ios:testflight` before archiving an internal TestFlight build to include **Test push on this device** on the workspace picker. On the iPhone, choose **Enable push for testing** and copy the APNs device token into Apple’s Push Notifications Console. Send a production alert for `cloud.eldstad.app`. To test tapping through to a message, include the exact saved workspace `origin` and a `path` such as `/messages/<message-id>` as top-level payload fields alongside `aps`.

The diagnostic tests Apple delivery and notification taps independently of workspace APNs configuration. Use the normal `npm run sync:ios` command for builds without the diagnostic.
