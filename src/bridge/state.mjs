import { changeLibrary } from "./library.mjs";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { localIso } from "../shared/time.mjs";

const DEFAULT_PROFILE = { id: "default", name: "Default", isDefault: true };

export function createState({ stateFile }) {
  const spaces = new Map();
  let nextSpaceId = 1;
  let authorizedUids = [];
  let remoteTokens = [];
  const deleting = new Set();
  let libraries = new Map();
  let customProfiles = [];
  const browseSessions = new Map();
  const resources = new Map();
  let allowLoopback = false;
  let manualUploads = false, manualDownloads = false;
  let allowUploads = false;
  let allowDownloads = false;
  let allowRemoteLan = false;
  let mcp = { enabled: false, port: 18771, lan: false, sensitive: false };
  let downloadDir = "";
  let downloadUid = null;
  const lastPersistAt = new Map();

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
      manualUploads = data.manualUploads === true;
      manualDownloads = data.manualDownloads === true;
      if (typeof data.allowUploads === "boolean") allowUploads = data.allowUploads;
      if (typeof data.allowDownloads === "boolean") allowDownloads = data.allowDownloads;
      if (typeof data.allowRemoteLan === "boolean") allowRemoteLan = data.allowRemoteLan;
      if (data.mcp && typeof data.mcp === "object") {
        mcp = {
          enabled: data.mcp.enabled === true,
          port: Number.isInteger(data.mcp.port) && data.mcp.port > 0 && data.mcp.port < 65536 ? data.mcp.port : 18771,
          lan: data.mcp.lan === true,
          sensitive: data.mcp.sensitive === true,
        };
      }
      if (Number.isSafeInteger(data.downloadUid)) downloadUid = data.downloadUid;
      if (typeof data.downloadDir === "string") downloadDir = data.downloadDir;
      if (Array.isArray(data.profiles)) {
        customProfiles = data.profiles.filter(
          (p) => p && typeof p.id === "string" && p.id && p.id !== "default" && typeof p.name === "string",
        ).map((p) => ({ id: p.id, name: p.name.slice(0, 60), createdAt: p.createdAt || new Date().toISOString() }));
      }
      if (Array.isArray(data.libraries)) {
        for (const record of data.libraries) {
          if (profileList().some(p => p.id === record?.profileId) && record.data &&
              ["favorites", "shortcuts", "history"].every(key => Array.isArray(record.data[key])))
            libraries.set(record.scope, record);
        }
      }
      if (Array.isArray(data.resources)) {
        for (const item of data.resources) {
          if (profileList().some(p => p.id === item?.id) && typeof item.enabled === "boolean" &&
              Number.isInteger(item.minutes) && item.minutes >= 1 && item.minutes <= 1440)
            resources.set(item.id, { enabled: item.enabled, minutes: item.minutes });
        }
      }
      if (Array.isArray(data.browseSessions)) {
        for (const entry of data.browseSessions) {
          if (!entry || !Number.isSafeInteger(entry.uid) || !Array.isArray(entry.tabs)) continue;
          const tabs = entry.tabs
            .filter((t) => t && typeof t.url === "string")
            .slice(0, 20)
            .map((t) => ({
              url: t.url,
              scrollX: Number.isFinite(t.scrollX) && t.scrollX >= 0 ? Math.round(t.scrollX) : 0,
              scrollY: Number.isFinite(t.scrollY) && t.scrollY >= 0 ? Math.round(t.scrollY) : 0,
            }));
          const activeIndex = Number.isInteger(entry.activeIndex) && entry.activeIndex >= 0 && entry.activeIndex < tabs.length
            ? entry.activeIndex : 0;
          browseSessions.set(entry.uid, {
            uid: entry.uid,
            tabs,
            activeIndex,
            skippedSensitive: Number.isInteger(entry.skippedSensitive) && entry.skippedSensitive >= 0 ? entry.skippedSensitive : 0,
            savedAt: typeof entry.savedAt === "string" ? entry.savedAt : new Date().toISOString(),
          });
        }
      }
      if (Array.isArray(data.remoteTokens)) {
        remoteTokens = data.remoteTokens.filter(
          (t) => t && typeof t.id === "string" && typeof t.hash === "string",
        );
      }
    } catch {
      // ignore corrupt state file
    }
  }

  // G10/N2: remote tokens are bound to their own browser profile so they never
  // share the default profile's cookies and saved logins. Tokens created before
  // profiles existed get a dedicated profile on first load.
  let migrated = false;
  for (const token of remoteTokens) {
    if (!token.profileId || token.profileId === "default") {
      const pid = `token-${token.id}`;
      if (!customProfiles.some((p) => p.id === pid)) {
        customProfiles.push({ id: pid, name: `远程：${token.name || token.id}`.slice(0, 60), createdAt: new Date().toISOString() });
      }
      token.profileId = pid;
      migrated = true;
    } else if (!customProfiles.some((p) => p.id === token.profileId)) {
      customProfiles.push({ id: token.profileId, name: `远程：${token.name || token.id}`.slice(0, 60), createdAt: new Date().toISOString() });
      migrated = true;
    }
  }
  if (migrated) {
    try { persistFile(); } catch { /* ignore */ }
  }

  function profileList() {
    return [
      { ...DEFAULT_PROFILE },
      ...customProfiles.filter((p) => !deleting.has(p.id)).map((p) => ({ id: p.id, name: p.name, createdAt: p.createdAt, isDefault: false })),
    ];
  }

  function persistFile() {
    if (!stateFile) return;
    const tmp = `${stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify({ libraries: [...libraries.values()], resources: Array.from(resources, ([id, value]) => ({ id, ...value })), browseSessions: [...browseSessions.values()], nextSpaceId, authorizedUids, remoteTokens, profiles: customProfiles, manualUploads, manualDownloads, allowLoopback, allowUploads, allowDownloads, allowRemoteLan, mcp, downloadDir, downloadUid }), { mode: 0o600 });
    renameSync(tmp, stateFile);
    try { chmodSync(stateFile, 0o600); } catch { /* ignore */ }
  }

  function persist() {
    persistFile();
  }

  return {
    library(scope, profileId, body) {
      const previous = libraries.get(scope);
      const data = changeLibrary(previous?.data, body);
      if (body.action !== "read" && previous?.data !== data) {
        libraries.set(scope, { scope, profileId, data });
        try { persist(); } catch (error) {
          if (previous) libraries.set(scope, previous);
          else libraries.delete(scope);
          throw error;
        }
      }
      return data;
    },
    resourceConfig(id) { return resources.get(id); },
    saveResources(id, config) {
      const old = resources.get(id);
      resources.set(id, config);
      try { persist(); } catch (error) {
        if (old) resources.set(id, old);
        else resources.delete(id);
        throw error;
      }
    },
    profiles() {
      return profileList();
    },
    profileById(id) {
      return profileList().find((p) => p.id === id) || null;
    },
    personalProfile(uid) {
      const id = `browse-${uid}`;
      if (!customProfiles.some(p => p.id === id)) {
        customProfiles.push({ id, name: "独立浏览", createdAt: new Date().toISOString() });
        persist();
      }
      return id;
    },
    getBrowseSession(uid) {
      if (!Number.isSafeInteger(uid)) return null;
      const entry = browseSessions.get(uid);
      return entry ? { ...entry, tabs: entry.tabs.map((t) => ({ ...t })) } : null;
    },
    saveBrowseSession(uid, session) {
      if (!Number.isSafeInteger(uid) || !session || !Array.isArray(session.tabs)) return null;
      const tabs = session.tabs.slice(0, 20).map((t) => ({
        url: typeof t?.url === "string" ? t.url : "about:blank",
        scrollX: Number.isFinite(t?.scrollX) && t.scrollX >= 0 ? Math.round(t.scrollX) : 0,
        scrollY: Number.isFinite(t?.scrollY) && t.scrollY >= 0 ? Math.round(t.scrollY) : 0,
      }));
      const activeIndex = Number.isInteger(session.activeIndex) && session.activeIndex >= 0 && session.activeIndex < tabs.length
        ? session.activeIndex : 0;
      const record = {
        uid,
        tabs,
        activeIndex,
        skippedSensitive: Number.isInteger(session.skippedSensitive) && session.skippedSensitive >= 0 ? session.skippedSensitive : 0,
        savedAt: new Date().toISOString(),
      };
      const prev = browseSessions.get(uid);
      browseSessions.set(uid, record);
      try { persist(); } catch (error) {
        if (prev) browseSessions.set(uid, prev);
        else browseSessions.delete(uid);
        throw error;
      }
      return record;
    },
    createProfile(name) {
      const label = typeof name === "string" && name.trim() ? name.trim().slice(0, 60) : "Profile";
      const id = `p-${randomBytes(4).toString("hex")}`;
      customProfiles.push({ id, name: label, createdAt: new Date().toISOString() });
      persist();
      return { id, name: label, isDefault: false };
    },
    async removeProfileData(id, remove) {
      if (id.startsWith("browse-")) return false;
      // Keep the durable record until cleanup succeeds. Block new bindings while awaiting I/O.
      if (deleting.has(id) || this.profileTokenBound(id) ||
          customProfiles.filter((p) => p.id === id).length !== 1) return false;
      deleting.add(id);
      try {
        if (remove) await remove(id);
        return this.deleteProfile(id);
      } finally {
        deleting.delete(id);
      }
    },
    deleteProfile(id) {
      if (id.startsWith("browse-")) return false;
      if (!id || id === "default") return false;
      // H1: a profile bound to a remote token must never be deleted — falling
      // back to the default profile would hand the token the admin's cookies
      // and saved logins (N2 isolation bypass).
      if (remoteTokens.some((t) => (t.profileId || "default") === id)) return false;
      const before = customProfiles;
      customProfiles = customProfiles.filter((p) => p.id !== id);
      if (customProfiles.length === before.length) return false;
      const config = resources.get(id);
      resources.delete(id);
      const oldLibraries = libraries;
      libraries = new Map([...libraries].filter(([, record]) => record.profileId !== id));
      try { persist(); } catch (error) {
        libraries = oldLibraries;
        customProfiles = before;
        if (config) resources.set(id, config);
        throw error;
      }
      return true;
    },
    profileTokenBound(id) {
      return remoteTokens.some((t) => (t.profileId || "default") === id);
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
    manualFiles: () => ({ manualUploads, manualDownloads }),
    setManualFiles(fields) {
      if (typeof fields.manualUploads === "boolean") manualUploads = fields.manualUploads;
      if (typeof fields.manualDownloads === "boolean") manualDownloads = fields.manualDownloads;
      persist();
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
    mcp() {
      return { ...mcp };
    },
    setMcp(patch) {
      if (!patch || typeof patch !== "object") return { ...mcp };
      if (typeof patch.enabled === "boolean") mcp.enabled = patch.enabled;
      if (typeof patch.lan === "boolean") mcp.lan = patch.lan;
      if (typeof patch.sensitive === "boolean") mcp.sensitive = patch.sensitive;
      if (patch.port !== undefined) {
        const port = Number(patch.port);
        if (Number.isInteger(port) && port > 0 && port < 65536) mcp.port = port;
      }
      persist();
      return { ...mcp };
    },
    allowRemoteLan() {
      return allowRemoteLan;
    },
    setAllowRemoteLan(value) {
      allowRemoteLan = !!value;
      persist();
      return allowRemoteLan;
    },
    downloadDir() {
      return downloadDir;
    },
    downloadUid() { return downloadUid; },
    setDownloadDir(value, uid = null) {
      downloadUid = value ? uid : null;
      downloadDir = typeof value === "string" ? value : "";
      persist();
      return downloadDir;
    },
    tokens() {
      const names = new Map(profileList().map((p) => [p.id, p.name]));
      return remoteTokens.map(({ id, name, createdAt, lastUsedAt, profileId }) => ({
        id,
        name,
        createdAt,
        lastUsedAt: lastUsedAt || null,
        profileId: profileId || "default",
        profileName: names.get(profileId || "default") || "Default",
      }));
    },
    createToken(name, profileId) {
      const token = `fnab_${randomBytes(24).toString("base64url")}`;
      const id = randomBytes(6).toString("hex");
      const label = typeof name === "string" && name.trim() ? name.trim().slice(0, 60) : "remote agent";
      let boundProfile = typeof profileId === "string" ? profileId : "";
      if (!boundProfile || boundProfile === "default") {
        // N2: a remote token never shares the default profile's login state.
        boundProfile = `token-${id}`;
        customProfiles.push({ id: boundProfile, name: `远程：${label}`.slice(0, 60), createdAt: new Date().toISOString() });
      } else if (boundProfile.startsWith("browse-") || deleting.has(boundProfile) || !customProfiles.some((p) => p.id === boundProfile)) {
        return null;
      }
      const entry = {
        id,
        name: label,
        hash: createHash("sha256").update(token).digest("hex"),
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
        profileId: boundProfile,
      };
      remoteTokens.push(entry);
      persist();
      return { token, id: entry.id, name: entry.name, profileId: entry.profileId };
    },
    revokeToken(id) {
      const before = remoteTokens;
      remoteTokens = remoteTokens.filter((t) => t.id !== id);
      lastPersistAt.delete(id);
      if (remoteTokens.length === before.length) return false;
      try { persist(); } catch (error) { remoteTokens = before; throw error; }
      return true;
    },
    verifyToken(token) {
      if (typeof token !== "string" || !token) return null;
      const hash = createHash("sha256").update(token).digest("hex");
      const match = remoteTokens.find((t) => t.hash === hash);
      if (!match) return null;
      const now = Date.now();
      match.lastUsedAt = new Date(now).toISOString();
      // R5: lastUsedAt is informational; do not rewrite state.json on every
      // single request (token auth + ping + run). Persist at most once a minute.
      const last = lastPersistAt.get(match.id) || 0;
      if (now - last >= 60_000) {
        try {
          persist();
          lastPersistAt.set(match.id, now);
        } catch {
          // keep the previous timestamp so a later request can retry the write
        }
      }
      return { id: match.id, name: match.name, profileId: match.profileId || "default" };
    },
  };
}

export function controlStateOf(space) {
  if (!space) return "agent";
  if (space.paused) return "paused";
  return space.control === "user" ? "user" : "agent";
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
    paused: false,
    pausedFrom: null,
    revision: 1,
    // D5: set when the user manually takes over from the phone page. While
    // true, agent-side claimTaskSpace/takeOverTaskSpace cannot reclaim control;
    // only the phone's hand-back clears it.
    userHold: false,
    agentState: "",
    lastActiveAt: localIso(),
  };
}
