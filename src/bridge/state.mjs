import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { localIso } from "../shared/time.mjs";

const PROFILES = [{ id: "default", name: "Default", isDefault: true }];

export function createState({ stateFile }) {
  const spaces = new Map();
  let nextSpaceId = 1;
  let authorizedUids = [];
  let remoteTokens = [];
  let allowLoopback = false;
  let allowUploads = false;
  let allowDownloads = false;
  let downloadDir = "";

  if (stateFile && existsSync(stateFile)) {
    try {
      const data = JSON.parse(readFileSync(stateFile, "utf8"));
      if (Number.isInteger(data.nextSpaceId) && data.nextSpaceId > 1) {
        nextSpaceId = data.nextSpaceId;
      }
      if (Array.isArray(data.authorizedUids)) {
        authorizedUids = data.authorizedUids.filter((u) => Number.isInteger(u) && u >= 0);
      }
      if (typeof data.allowLoopback === "boolean") allowLoopback = data.allowLoopback;
      if (typeof data.allowUploads === "boolean") allowUploads = data.allowUploads;
      if (typeof data.allowDownloads === "boolean") allowDownloads = data.allowDownloads;
      if (typeof data.downloadDir === "string") downloadDir = data.downloadDir;
      if (Array.isArray(data.remoteTokens)) {
        remoteTokens = data.remoteTokens.filter(
          (t) => t && typeof t.id === "string" && typeof t.hash === "string",
        );
      }
    } catch {
      // ignore corrupt state file
    }
  }

  function persist() {
    if (!stateFile) return;
    const tmp = `${stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify({ nextSpaceId, authorizedUids, remoteTokens, allowLoopback, allowUploads, allowDownloads, downloadDir }), { mode: 0o600 });
    renameSync(tmp, stateFile);
    try { chmodSync(stateFile, 0o600); } catch { /* ignore */ }
  }

  return {
    profiles() {
      return PROFILES.map((p) => ({ ...p }));
    },
    spaces() {
      return [...spaces.values()];
    },
    getSpace(id) {
      return spaces.get(id);
    },
    findByName(name) {
      for (const space of spaces.values()) {
        if (space.name === name) return space;
      }
      return undefined;
    },
    allocateSpaceId() {
      const id = nextSpaceId;
      nextSpaceId += 1;
      persist();
      return id;
    },
    addSpace(space) {
      spaces.set(space.id, space);
    },
    removeSpace(id) {
      spaces.delete(id);
    },
    authorizedUids() {
      return [...authorizedUids];
    },
    isAuthorized(uid) {
      return authorizedUids.includes(uid);
    },
    setAuthorizedUids(uids) {
      authorizedUids = [...new Set(uids.filter((u) => Number.isInteger(u) && u >= 0))];
      persist();
      return [...authorizedUids];
    },
    allowLoopback() {
      return allowLoopback;
    },
    setAllowLoopback(value) {
      allowLoopback = !!value;
      persist();
      return allowLoopback;
    },
    allowUploads() {
      return allowUploads;
    },
    setAllowUploads(value) {
      allowUploads = !!value;
      persist();
      return allowUploads;
    },
    allowDownloads() {
      return allowDownloads;
    },
    setAllowDownloads(value) {
      allowDownloads = !!value;
      persist();
      return allowDownloads;
    },
    downloadDir() {
      return downloadDir;
    },
    setDownloadDir(value) {
      downloadDir = typeof value === "string" ? value : "";
      persist();
      return downloadDir;
    },
    tokens() {
      return remoteTokens.map(({ id, name, createdAt, lastUsedAt }) => ({
        id,
        name,
        createdAt,
        lastUsedAt: lastUsedAt || null,
      }));
    },
    createToken(name) {
      const token = `fnab_${randomBytes(24).toString("base64url")}`;
      const entry = {
        id: randomBytes(6).toString("hex"),
        name: typeof name === "string" && name.trim() ? name.trim().slice(0, 60) : "remote agent",
        hash: createHash("sha256").update(token).digest("hex"),
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
      };
      remoteTokens.push(entry);
      persist();
      return { token, id: entry.id, name: entry.name };
    },
    revokeToken(id) {
      const before = remoteTokens.length;
      remoteTokens = remoteTokens.filter((t) => t.id !== id);
      if (remoteTokens.length !== before) persist();
      return remoteTokens.length !== before;
    },
    verifyToken(token) {
      if (typeof token !== "string" || !token) return null;
      const hash = createHash("sha256").update(token).digest("hex");
      const match = remoteTokens.find((t) => t.hash === hash);
      if (!match) return null;
      match.lastUsedAt = new Date().toISOString();
      persist();
      return { id: match.id, name: match.name };
    },
  };
}

export function createSpace({ id, name, profileId, profileName, tabs }) {
  return {
    id,
    name,
    taskId: name,
    createdBy: "agent",
    ownership: "agent",
    profileId,
    profileName,
    tabs: [...tabs],
    activeTargetId: tabs[0] || null,
    control: "agent",
    controlReason: null,
    agentState: "",
    lastActiveAt: localIso(),
  };
}
