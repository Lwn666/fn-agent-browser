import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const PROFILES = [{ id: "default", name: "Default", isDefault: true }];

export function createState({ stateFile }) {
  const spaces = new Map();
  let nextSpaceId = 1;
  let authorizedUids = [];

  if (stateFile && existsSync(stateFile)) {
    try {
      const data = JSON.parse(readFileSync(stateFile, "utf8"));
      if (Number.isInteger(data.nextSpaceId) && data.nextSpaceId > 1) {
        nextSpaceId = data.nextSpaceId;
      }
      if (Array.isArray(data.authorizedUids)) {
        authorizedUids = data.authorizedUids.filter((u) => Number.isInteger(u) && u >= 0);
      }
    } catch {
      // ignore corrupt state file
    }
  }

  function persist() {
    if (!stateFile) return;
    const tmp = `${stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify({ nextSpaceId, authorizedUids }));
    renameSync(tmp, stateFile);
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
  };
}
