export const workspaceStorageKey = "eldstad.ios.workspaces.v1";

const uuidPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const workspaceNameSources = new Set(["server", "hostname", "custom"]);
const messagePathPattern = /^\/messages\/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

function parseUrl(value, base) {
  try {
    return new URL(value, base);
  } catch {
    return null;
  }
}

export function workspaceMonogram(name) {
  const graphemes = new Intl.Segmenter();
  return name.trim().split(/\s+/, 2)
    .map((word) => graphemes.segment(word).containing(0)?.segment)
    .join("").toLocaleUpperCase();
}

export function workspaceAddress(input) {
  const address = input.trim();
  return !address || /^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address : `https://${address}`;
}

export function readWorkspaces(value) {
  let saved;
  try {
    saved = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(saved)) return [];

  const origins = new Set();
  const ids = new Set();
  const workspaces = [];
  for (const workspace of saved) {
    if (!workspace || typeof workspace.id !== "string" || !uuidPattern.test(workspace.id)
      || typeof workspace.origin !== "string" || !workspace.origin.trim()
      || typeof workspace.name !== "string" || !workspace.name.trim()) continue;
    const { id, origin, name } = workspace;
    if (origins.has(origin) || ids.has(id.toLowerCase())) continue;
    origins.add(origin);
    ids.add(id.toLowerCase());
    const nameSource = workspaceNameSources.has(workspace.nameSource) ? workspace.nameSource : "custom";
    workspaces.push({ id, origin, name, nameSource });
  }
  return workspaces;
}

function workspaceId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();

  // Capacitor uses a custom scheme, where randomUUID may require a secure context.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

// Keep the fragment out of both the server probe and the saved workspace record.
export async function verifyWorkspaceEntry(workspaces, address, verify) {
  const input = workspaceAddress(address);
  if (!input.includes("#")) return { workspace: await verifyNewWorkspace(workspaces, input, verify) };
  const url = parseUrl(input);
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.search
      || !/^\/join\/?$/.test(url.pathname) || !/^#eld_(link|inv)_[A-Za-z0-9_-]{43}$/.test(url.hash)) {
    throw new Error("Enter a workspace address or a valid invitation link.");
  }
  const workspace = workspaces.find((entry) => entry.origin === url.origin)
    ?? await verifyNewWorkspace(workspaces, url.origin, verify);
  if (workspace.origin !== url.origin) throw new Error("The invitation workspace could not be verified.");
  return { workspace, path: "/join" + url.hash };
}

export async function verifyNewWorkspace(workspaces, address, verify) {
  const input = workspaceAddress(address);
  if (!input) throw new Error("Enter a workspace address.");

  const result = await verify({ url: input });
  const origin = result?.origin;
  const verifiedUrl = typeof origin === "string" ? parseUrl(origin) : null;
  if (!verifiedUrl?.host) throw new Error("The workspace address could not be verified.");
  if (workspaces.some((workspace) => workspace.origin === origin)) throw new Error("This workspace is already saved.");

  const serverName = typeof result?.name === "string" ? result.name.trim() : "";
  return {
    id: workspaceId(), origin,
    name: serverName || verifiedUrl.host,
    nameSource: serverName ? "server" : "hostname",
  };
}

function updateWorkspaceName(workspaces, id, name, nameSource) {
  const index = workspaces.findIndex((entry) => entry.id.toLowerCase() === id.toLowerCase());
  if (index === -1) return workspaces;

  const entry = workspaces[index];
  if (nameSource === "server" && entry.nameSource === "custom") return workspaces;
  if (entry.name === name && entry.nameSource === nameSource) return workspaces;

  return workspaces.map((workspace, position) => position === index ? { ...workspace, name, nameSource } : workspace);
}

export function renameWorkspace(workspaces, id, name) {
  const trimmedName = name.trim();
  if (!trimmedName) throw new Error("Enter a workspace name.");
  return updateWorkspaceName(workspaces, id, trimmedName, "custom");
}

export function applyServerWorkspaceName(workspaces, event) {
  if (typeof event?.id !== "string" || typeof event?.name !== "string") return workspaces;
  const name = event.name.trim();
  return name ? updateWorkspaceName(workspaces, event.id, name, "server") : workspaces;
}

export async function resolveLaunchWorkspace(workspaces, findTarget, mayOpen) {
  if (!workspaces.length || !mayOpen()) return;

  const result = await findTarget({ workspaces });
  const id = result?.id;
  if (!mayOpen() || typeof id !== "string") return;
  return workspaces.find((entry) => entry.id.toLowerCase() === id.toLowerCase());
}

export function notificationDestination(workspaces, action) {
  if (action?.actionId !== "tap") return;

  const { origin, path, workspaceId, reference } = action.notification?.data ?? {};
  if (workspaceId !== undefined || reference !== undefined) {
    if (typeof workspaceId !== "string" || workspaceId.length !== 36 || !uuidPattern.test(workspaceId)
      || typeof reference !== "string" || reference.length !== 36 || !uuidPattern.test(reference)) return;
    const workspace = workspaces.find((entry) => entry.id.toLowerCase() === workspaceId.toLowerCase());
    if (workspace) return { ...workspace, path: `/native-notifications/${reference.toLowerCase()}` };
    return;
  }
  if (typeof path !== "string" || !messagePathPattern.test(path)) return;

  const workspace = workspaces.find((entry) => entry.origin === origin);
  if (workspace) return { ...workspace, path };
}
