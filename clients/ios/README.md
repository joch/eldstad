# Eldstad for iPhone, iPad, and Mac

The Capacitor app lets you save multiple Eldstad servers on one device. Each server has its own persistent sign-in and local drafts. Switching via the rail also keeps unsent attachments while the workspace browser stays open. At launch, Eldstad reopens the last signed-in workspace or the first saved workspace with a valid session.

On wider iPad and Mac windows, use the rail beside the channel sidebar to switch workspaces. In a compact window, open the rail from Home with the workspace heading or the edge handle. Choose **Manage workspaces** from the rail to see the picker. On signed-out screens that show a **Workspaces** button, use it to return to the picker.

## Run locally

Use Node.js 26 and Xcode with an iOS simulator runtime. From this directory:

```sh
npm ci
npm test
npm run sync:ios
open ios/App/App.xcodeproj
```

Select an iPhone or iPad simulator in Xcode and run the App scheme. The app requires iOS or iPadOS 17 or later for per-workspace storage. Add the HTTPS base URL of a workspace. Debug builds also accept HTTP on loopback for the Compose demo.

For a two-server test, start two disposable demos on different host ports using the setup in the repository README. Add both URLs, sign in with a different demo user on each server, then switch between them in the rail to check that the sessions persist independently. Removing a server also clears its data on this device.

## Apple signing

The official bundle ID is `cloud.eldstad.app`. To sign an official build, select the Eldstad Apple Developer team in Xcode. The iPad app also runs on compatible Apple silicon Macs.

The client supports same-origin sign-in, such as a workspace password. Google and company SSO need a browser sign-in handoff back to the app. The official App ID has the Push Notifications capability enabled. Native push still needs device token registration with Eldstad, server delivery through APNs, and a test on a physical device.
