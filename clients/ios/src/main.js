import { Capacitor, registerPlugin } from "@capacitor/core";
import { PushNotifications } from "@capacitor/push-notifications";
import {
  applyServerWorkspaceName, notificationDestination, readWorkspaces, renameWorkspace, resolveLaunchWorkspace,
  verifyWorkspaceEntry, workspaceMonogram, workspaceStorageKey,
} from "./workspaces.js";
import "./styles.css";

const nativeWorkspaces = registerPlugin("Workspaces");
const form = document.querySelector("#add-workspace");
const address = document.querySelector("#workspace-address");
const addButton = document.querySelector("#add-button");
const formError = document.querySelector("#form-error");
const listError = document.querySelector("#list-error");
const status = document.querySelector("#status");
const workspaceList = document.querySelector("#workspace-list");
const savedWorkspaces = document.querySelector("#saved-workspaces");
const itemTemplate = document.querySelector("#workspace-item");
const renameDialog = document.querySelector("#rename-dialog");
const renameForm = document.querySelector("#rename-workspace");
const renameName = document.querySelector("#rename-name");
const renameError = document.querySelector("#rename-error");
const renameSave = document.querySelector("#rename-save");
const renameCancel = document.querySelector("#rename-cancel");
const removeDialog = document.querySelector("#remove-dialog");
const removeDescription = document.querySelector("#remove-description");

let workspaces = [];
let busy = false;
let canSave = true;
let pendingRename;
let pendingRemoval;
let automaticOpenCancelled = false;
let pendingNotification;

try {
  workspaces = readWorkspaces(window.localStorage.getItem(workspaceStorageKey));
} catch {
  canSave = false;
  listError.textContent = "Could not load your saved workspaces. Reopen Eldstad and try again.";
}

function renderWorkspaces() {
  savedWorkspaces.hidden = workspaces.length === 0 && canSave;
  document.querySelector("#page-heading").textContent = savedWorkspaces.hidden ? "Connect to a workspace" : "Workspaces";
  document.querySelector("#add-heading").hidden = !workspaces.length;
  workspaceList.hidden = workspaces.length === 0;

  const items = workspaces.map((workspace) => {
    const item = itemTemplate.content.cloneNode(true);
    item.querySelector(".workspace-avatar").textContent = workspaceMonogram(workspace.name);
    item.querySelector(".workspace-name").textContent = workspace.name;
    const origin = item.querySelector(".workspace-origin");
    origin.id = `workspace-origin-${workspace.id}`;
    origin.textContent = workspace.origin;

    const open = item.querySelector(".open-button");
    open.setAttribute("aria-label", `Open ${workspace.name}`);
    open.setAttribute("aria-describedby", origin.id);
    open.dataset.workspaceId = workspace.id;
    open.addEventListener("click", () => { void openWorkspace(workspace); });

    const options = item.querySelector(".options-button");
    const actions = item.querySelector(".workspace-actions");
    options.setAttribute("aria-label", `Options for ${workspace.name}`);
    options.setAttribute("aria-describedby", origin.id);
    actions.id = `workspace-actions-${workspace.id}`;
    options.setAttribute("aria-controls", actions.id);
    options.addEventListener("click", () => {
      actions.hidden = !actions.hidden;
      options.setAttribute("aria-expanded", String(!actions.hidden));
    });

    const rename = item.querySelector(".rename-button");
    rename.setAttribute("aria-label", `Rename ${workspace.name}`);
    rename.setAttribute("aria-describedby", origin.id);
    rename.addEventListener("click", () => {
      pendingRename = workspace;
      renameName.value = workspace.name;
      renameError.textContent = "";
      renameDialog.showModal();
      renameName.select();
    });

    const remove = item.querySelector(".remove-button");
    remove.setAttribute("aria-label", `Remove ${workspace.name}`);
    remove.setAttribute("aria-describedby", origin.id);
    remove.addEventListener("click", () => {
      pendingRemoval = workspace;
      removeDescription.textContent = `Eldstad will forget ${workspace.name} and clear its sign-in on this device.`;
      removeDialog.returnValue = "";
      removeDialog.showModal();
    });
    return item;
  });

  workspaceList.replaceChildren(...items);
  updateControls();
}

function updateControls() {
  address.readOnly = busy || !canSave;
  addButton.disabled = busy || !canSave;
  if (!busy) addButton.textContent = savedWorkspaces.hidden ? "Continue" : "Add and open";
  renameSave.disabled = busy || !canSave;
  for (const button of workspaceList.querySelectorAll("button")) button.disabled = busy;
}

function saveWorkspaces(next) {
  try {
    window.localStorage.setItem(workspaceStorageKey, JSON.stringify(next));
  } catch {
    throw new Error("Could not save your workspace list on this device.");
  }
  workspaces = next;
  renderWorkspaces();
}

async function runOperation(showErrorIn, fallback, operation) {
  if (busy) return;
  busy = true;
  showErrorIn.textContent = "";
  updateControls();
  try {
    return await operation();
  } catch (error) {
    showErrorIn.textContent = typeof error?.message === "string" && error.message ? error.message : fallback;
  } finally {
    busy = false;
    updateControls();
    openPendingNotification();
  }
}

function openWorkspace({ id, path }) {
  cancelAutomaticOpen();
  return runOperation(listError, "Could not open this workspace.", () => nativeWorkspaces.open({ id, path, workspaces }));
}

function cancelAutomaticOpen() {
  automaticOpenCancelled = true;
}

function mayOpenAutomatically() {
  return canSave && !busy && !automaticOpenCancelled;
}

function openPendingNotification() {
  if (busy || !pendingNotification) return;
  const destination = notificationDestination(workspaces, pendingNotification);
  pendingNotification = undefined;
  if (destination) void openWorkspace(destination);
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy || !canSave) return;

  address.removeAttribute("aria-invalid");
  addButton.textContent = "Checking address…";
  status.textContent = addButton.textContent;
  const added = await runOperation(formError, "Could not verify this workspace.", async () => {
    const { workspace, path } = await verifyWorkspaceEntry(workspaces, address.value, (input) => nativeWorkspaces.verify(input));
    if (!workspaces.includes(workspace)) saveWorkspaces([...workspaces, workspace]);
    form.reset();
    status.textContent = `Opening ${workspace.name}…`;
    return { ...workspace, path };
  });
  // A notification tapped during verification may already be opening another workspace.
  if (busy) return;
  if (!added) {
    status.textContent = "";
    address.setAttribute("aria-invalid", "true");
    address.focus();
    return;
  }
  workspaceList.querySelector(`.open-button[data-workspace-id="${added.id}"]`)?.focus();
  await openWorkspace(added);
});

address.addEventListener("input", () => {
  address.removeAttribute("aria-invalid");
  formError.textContent = "";
});

renameCancel.addEventListener("click", () => renameDialog.close());
renameDialog.addEventListener("close", () => { pendingRename = undefined; });
renameForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!pendingRename || busy || !canSave) return;

  const { id, name: previousName } = pendingRename;
  const saved = await runOperation(renameError, "Could not save this workspace name.", () => {
    if (renameName.value.trim() !== previousName) {
      const next = renameWorkspace(workspaces, id, renameName.value);
      if (next !== workspaces) {
        saveWorkspaces(next);
        status.textContent = "Workspace name updated.";
      }
    }
    return true;
  });
  if (saved) {
    renameDialog.close();
    workspaceList.querySelector(`.open-button[data-workspace-id="${id}"]`)?.focus();
  }
});

removeDialog.addEventListener("close", async () => {
  const workspace = pendingRemoval;
  pendingRemoval = undefined;
  if (!workspace || removeDialog.returnValue !== "remove") return;

  const removed = await runOperation(listError, "Could not remove this workspace.", async () => {
    await nativeWorkspaces.remove({ id: workspace.id, origin: workspace.origin });
    saveWorkspaces(workspaces.filter((entry) => entry.id !== workspace.id));
    status.textContent = `${workspace.name} was removed.`;
    return true;
  });
  if (removed) (workspaceList.querySelector(".open-button") ?? address).focus();
});

renderWorkspaces();

// Keep the picker interactive while checking identities. Any deliberate action takes priority.
for (const event of ["pointerdown", "keydown", "click"]) {
  document.addEventListener(event, cancelAutomaticOpen, { capture: true, once: true });
}

if (Capacitor.isPluginAvailable("Workspaces")) {
  void nativeWorkspaces.addListener("workspaceName", (event) => {
    if (!canSave) return;
    const next = applyServerWorkspaceName(workspaces, event);
    if (next !== workspaces) {
      try {
        saveWorkspaces(next);
      } catch (error) {
        listError.textContent = error.message;
      }
    }
  }).catch((error) => console.warn("Could not listen for workspace name updates.", error));
}

async function openLaunchDestination() {
  if (Capacitor.isPluginAvailable("PushNotifications")) {
    await PushNotifications.addListener("pushNotificationActionPerformed", (action) => {
      if (!notificationDestination(workspaces, action)) return;
      cancelAutomaticOpen();
      pendingNotification = action;
      openPendingNotification();
    }).catch((error) => console.warn("Could not listen for workspace notification taps.", error));
  }
  if (!Capacitor.isPluginAvailable("Workspaces")) return;

  // Register for a retained launch notification before attempting to open a preferred workspace.
  const destination = await resolveLaunchWorkspace(workspaces, (input) => nativeWorkspaces.launchTarget(input), mayOpenAutomatically);
  if (destination && mayOpenAutomatically()) await openWorkspace(destination);
}

void openLaunchDestination().catch(() => {
  // The workspace picker remains available when the launch check fails.
});

if (import.meta.env.MODE === "testflight" && Capacitor.isPluginAvailable("PushNotifications")) {
  void import("./testflight-push.js").then(({ showPushTest }) => showPushTest(PushNotifications));
}
