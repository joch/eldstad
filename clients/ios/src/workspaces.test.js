import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyServerWorkspaceName, notificationDestination, readWorkspaces, renameWorkspace, resolveLaunchWorkspace,
  verifyWorkspaceEntry, verifyNewWorkspace, workspaceAddress, workspaceMonogram,
} from "./workspaces.js";

const legacy = { id: "2ebaf550-596b-4dd0-a583-9b87f4cba66b", origin: "http://localhost:4178", name: "Eldstad A" };
const first = { ...legacy, nameSource: "custom" };
const second = { id: "36c784e0-1e1b-47b6-a5c9-92d7cbcd9909", origin: "http://localhost:4179", name: "localhost:4179", nameSource: "hostname" };

function tap(origin, path) {
  return { actionId: "tap", notification: { data: { origin, path } } };
}

test("addresses use HTTPS by default and pass explicit schemes to native verification", () => {
  assert.equal(workspaceAddress("   chat.example.test  "), "https://chat.example.test");
  assert.equal(workspaceAddress(" http://localhost:4178/ "), "http://localhost:4178/");
  assert.equal(workspaceAddress("ftp://example.test"), "ftp://example.test");
  assert.equal(workspaceAddress("   "), "");
});

test("restoring preserves stored names and port-specific origins and skips malformed or repeated entries", () => {
  const persisted = [legacy, { ...second, id: first.id.toUpperCase() }, { ...first, id: second.id }, false, { id: "bad" }, second];
  assert.deepEqual(readWorkspaces(JSON.stringify(persisted)), [first, second]);
  assert.deepEqual(readWorkspaces("malformed"), []);
  assert.deepEqual(readWorkspaces(null), []);
});

test("adding a workspace uses the native verified origin and discovered name", async () => {
  const verify = async ({ url }) => {
    assert.equal(url, "http://localhost:4179/");
    return { origin: second.origin, name: "  Engineering  " };
  };
  const added = await verifyNewWorkspace([first], "http://localhost:4179/", verify);
  assert.equal(added.origin, second.origin);
  assert.equal(added.name, "Engineering");
  assert.equal(added.nameSource, "server");
  assert.match(added.id, /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i);
});

test("servers without a discovered name fall back to their hostname and port", async () => {
  const verify = async () => ({ origin: second.origin });
  const added = await verifyNewWorkspace([first], "http://localhost:4179/", verify);
  assert.equal(added.origin, second.origin);
  assert.equal(added.name, "localhost:4179");
  assert.equal(added.nameSource, "hostname");
});

test("blank, unreachable and already saved servers never produce entries", async () => {
  const workspaces = [first];
  const unreachable = async () => { throw new Error("Could not reach this workspace."); };
  await assert.rejects(verifyNewWorkspace(workspaces, "   ", unreachable), /Enter a workspace address/);
  await assert.rejects(verifyNewWorkspace(workspaces, "http://localhost:4180", unreachable), /Could not reach/);
  await assert.rejects(verifyNewWorkspace(workspaces, "http://localhost:4178/", async () => ({ origin: first.origin })), /already saved/);
  assert.deepEqual(workspaces, [first]);
});

test("a signed-in workspace name uses the existing ID and preserves explicitly saved names", () => {
  const saved = [first, second];
  const named = applyServerWorkspaceName(saved, { id: second.id.toUpperCase(), name: " Engineering " });
  assert.deepEqual(named, [first, { ...second, name: "Engineering", nameSource: "server" }]);
  assert.equal(applyServerWorkspaceName(named, { id: first.id, name: "New server name" }), named);
  assert.equal(applyServerWorkspaceName(named, { id: second.id, name: "Engineering" }), named);
  assert.equal(applyServerWorkspaceName(named, { id: second.id, name: "   " }), named);
  assert.equal(applyServerWorkspaceName(named, { id: "unrecognized", name: "Server name" }), named);
  assert.deepEqual(readWorkspaces(JSON.stringify(named)), named);
});

test("renaming a workspace preserves its ID and origin and overrides future server names", () => {
  const saved = [first, second];
  const renamed = renameWorkspace(saved, second.id, "  Design team  ");
  assert.deepEqual(renamed, [first, { ...second, name: "Design team", nameSource: "custom" }]);
  assert.equal(applyServerWorkspaceName(renamed, { id: second.id, name: "Engineering" }), renamed);
  assert.throws(() => renameWorkspace(saved, second.id, "   "), /Enter a workspace name/);
});

test("a launch target must be an existing saved workspace", async () => {
  const saved = [first, second];
  const findTarget = async ({ workspaces }) => {
    assert.deepEqual(workspaces, saved);
    return { id: second.id.toUpperCase() };
  };
  assert.equal(await resolveLaunchWorkspace(saved, findTarget, () => true), second);
  assert.equal(await resolveLaunchWorkspace(saved, async () => ({}), () => true), undefined);
  assert.equal(await resolveLaunchWorkspace(saved, async () => ({ id: "unknown" }), () => true), undefined);
});

test("an action that happens while checking the launch target keeps control of the picker", async () => {
  let automaticOpenAllowed = true;
  const pending = resolveLaunchWorkspace([first], async () => {
    automaticOpenAllowed = false;
    return { id: first.id };
  }, () => automaticOpenAllowed);
  assert.equal(await pending, undefined);

  const unexpectedCheck = () => { throw new Error("The native check should not run."); };
  assert.equal(await resolveLaunchWorkspace([first], unexpectedCheck, () => false), undefined);
  assert.equal(await resolveLaunchWorkspace([], unexpectedCheck, () => true), undefined);
});

test("a notification tap uses the exact saved origin and an internal destination", () => {
  const workspaces = [first, second];
  const path = "/messages/2ebaf550-596b-4dd0-a583-9b87f4cba66b";
  assert.deepEqual(notificationDestination(workspaces, tap(second.origin, path)), { ...second, path });
  assert.equal(notificationDestination(workspaces, tap("http://localhost:4180", path)), undefined);
  assert.equal(notificationDestination(workspaces, tap(first.origin + "/", path)), undefined);
  assert.equal(notificationDestination(workspaces, { ...tap(first.origin, path), actionId: "dismiss" }), undefined);
  assert.equal(notificationDestination(workspaces, tap(first.origin, "https://other.example.test/")), undefined);
  assert.equal(notificationDestination(workspaces, tap(first.origin, "//other.example.test/")), undefined);
  assert.equal(notificationDestination(workspaces, tap(first.origin, "/\\other.example.test/")), undefined);
  assert.equal(notificationDestination(workspaces, tap(first.origin, "/messages/not-an-id")), undefined);
  assert.equal(notificationDestination(workspaces, tap(first.origin)), undefined);
});

test("a relay alert opens only its saved workspace and opaque notification reference", () => {
  const reference = "317ec5aa-b7c7-4b31-aee7-df9e768055dd";
  const relayTap = (data) => ({ actionId: "tap", notification: { data } });
  const alert = { workspaceId: second.id, reference };

  assert.deepEqual(notificationDestination([first, second], relayTap(alert)), {
    ...second, path: `/native-notifications/${reference}`,
  });
  assert.equal(notificationDestination([first], relayTap(alert)), undefined);
  assert.equal(notificationDestination([first, second], relayTap({ ...alert, reference: "../messages/secret" })), undefined);
  assert.equal(notificationDestination([first, second], relayTap({ ...alert, reference: reference + "\n" })), undefined);
  assert.equal(notificationDestination([first, second], relayTap({
    workspaceId: "unknown", reference, origin: second.origin, path: `/messages/${reference}`,
  })), undefined);
});

test("picker initials match the first two words on the native rail", () => {
  assert.equal(workspaceMonogram("  design   studio  team "), "DS");
  assert.equal(workspaceMonogram("localhost:4972"), "L");
  assert.equal(workspaceMonogram("👩🏽‍💻 Lab"), "👩🏽‍💻L");
});

test("invite fragments reach only the requested workspace and never the saved list or probe", async () => {
  const path = "/join#eld_link_" + "a".repeat(43);
  const verify = async ({ url }) => {
    assert.equal(url, first.origin);
    return { origin: first.origin };
  };
  const entry = await verifyWorkspaceEntry([], first.origin + path, verify);
  assert.equal(entry.path, path);
  assert.ok(!JSON.stringify(entry.workspace).includes("eld_link_"));
  assert.deepEqual(await verifyWorkspaceEntry([first], first.origin + path, verify), { workspace: first, path });
  await assert.rejects(verifyWorkspaceEntry([], first.origin + path, async () => ({ origin: second.origin })));
  await assert.rejects(verifyWorkspaceEntry([], first.origin + path + "?", verify), /invitation/);
});
