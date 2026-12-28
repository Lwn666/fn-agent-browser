import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, constants } from "node:fs";
import { open, rm, mkdir, realpath, link, unlink } from "node:fs/promises";
import path from "node:path";
import { allowedFolder } from "./file-access.mjs";

const limit = 64 * 1024 * 1024;
const lifetime = 10 * 60000;
function check(ok, publicMessage = "控制权、页面或文件权限已变化") {
  if (!ok) throw Object.assign(new Error(publicMessage), { publicMessage });
}
function safe(name) {
  return typeof name === "string" && name.trim() === name && name.length && !name.startsWith(".") &&
    Buffer.byteLength(name) <= 180 && !/[\/\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name);
}

// Keep staged files outside SDK roots. Only opaque IDs cross the gateway.
export function createTransfers({ viewer, state, idle, trimApi, defaultDownloadDir, root }) {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const jobs = new Map(), armed = new Map(), owners = new WeakMap();
  const valid = c => state.getSpace(c.space.id) === c.space && c.space.control === "user" &&
    c.space.profileId === c.profile && c.space.tabs.includes(c.target) &&
    c.space.activeTargetId === c.target && owners.get(c.space) === c.uid;
  const mine = (j, c) => j.space === c.space && j.uid === c.uid && j.profile === c.profile && j.target === c.target;
  const clean = file => rm(file, { recursive: true, force: true }).catch(() => {});
  function remove(j) {
    if (!jobs.delete(j.id)) return;
    if (j.kind === "upload") {
      idle.transfer(j.profile, j.id, false);
      clean(j.dir);
    } else {
      if (j.status === "下载中") {
        j.hub.send("Browser.cancelDownload", { guid: j.guid })
          .then(() => idle.transfer(j.profile, j.guid, false)).catch(() => {});
      }
      clean(j.file);
      clean(j.file + ".crdownload");
      if (armed.get(j.profile)?.dir !== j.dir && ![...jobs.values()].some(other => other.dir === j.dir)) clean(j.dir);
    }
  }
  function disarm(profile, restore = true) {
    const c = armed.get(profile);
    if (!c) return;
    armed.delete(profile);
    if (restore) viewer.refreshDownloadPolicy(profile);
    // Retain completed files until saved, dismissed or expired.
    if (![...jobs.values()].some(j => j.dir === c.dir)) clean(c.dir);
  }
  function release(space) {
    owners.delete(space);
    for (const j of jobs.values()) if (j.space === space) remove(j);
    for (const c of armed.values()) if (c.space === space) disarm(c.profile);
  }
  function expire() {
    for (const j of jobs.values()) if (Date.now() > j.until || !valid(j)) remove(j);
    for (const c of armed.values()) if (Date.now() > c.until || !valid(c)) disarm(c.profile);
  }
  const timer = setInterval(expire, 5000).unref();

  function event(profile, hub, p) {
    const c = armed.get(profile);
    if (!/^[a-f0-9-]{36}$/i.test(p.guid)) return;
    if (p.frameId && c && c.hub === hub) {
      if (!valid(c) || p.frameId !== c.target || jobs.size >= 8 || !state.manualFiles().manualDownloads) {
        hub.send("Browser.cancelDownload", { guid: p.guid }).catch(() => {});
        return;
      }
      const id = randomUUID();
      jobs.set(id, { ...c, id, guid: p.guid, file: path.join(c.dir, p.guid), kind: "download",
        name: safe(p.suggestedFilename) ? p.suggestedFilename : "download.bin",
        status: "下载中", bytes: 0, total: 0, until: Date.now() + lifetime });
    }
    const j = [...jobs.values()].find(j => j.hub === hub && j.guid === p.guid);
    if (!j || !p.state || j.status !== "下载中") return;
    j.bytes = p.receivedBytes;
    j.total = p.totalBytes;
    if (Math.max(j.bytes, j.total) > limit || p.state === "canceled") {
      remove(j);
      if (c) c.error = p.state === "canceled" ? "下载已取消" : "下载超过 64 MiB";
    } else if (p.state === "completed") {
      j.status = "待保存";
      j.until = Date.now() + lifetime;
    }
  }

  async function save(j, dir) {
    // Pin the checked directory even if its parent is renamed during the copy.
    const dest = dir || defaultDownloadDir();
    if (dir) check(await allowedFolder(trimApi, j.uid, dir), "目录未授权或无读写权限");
    else await mkdir(dest, { recursive: true, mode: 0o700 });
    check(await realpath(dest) === dest);
    const folder = await open(dest, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const pinned = "/proc/self/fd/" + folder.fd;
    try {
      if (dir) check(await allowedFolder(trimApi, j.uid, dir), "目录未授权或无读写权限");
      check(await realpath(pinned) === dest);
      const source = await open(j.file, constants.O_NOFOLLOW);
      try {
        const info = await source.stat();
        check(info.isFile() && info.size <= limit && info.size === j.bytes, "文件大小异常");
        check(valid(j) && jobs.has(j.id) && state.manualFiles().manualDownloads);
        // Publish only a complete file. link() refuses an existing name,
        // including a dangling symlink, without any check-then-replace race.
        const temporary = path.join(pinned, ".fnab-" + randomUUID());
        const out = await open(temporary, "wx", 0o600);
        try {
          const buffer = Buffer.alloc(256 * 1024);
          let left = info.size;
          while (left) {
            const { bytesRead } = await source.read(buffer, 0, Math.min(left, buffer.length));
            check(bytesRead && valid(j) && jobs.has(j.id));
            await out.writeFile(buffer.subarray(0, bytesRead));
            left -= bytesRead;
          }
          check(valid(j) && jobs.has(j.id) && state.manualFiles().manualDownloads);
          await link(temporary, path.join(pinned, j.name));
        } catch (error) {
          if (error.code === "EEXIST") check(false, "同名文件已存在，请更换目录");
          throw error;
        } finally {
          await out.close();
          await unlink(temporary).catch(() => {});
        }
      } finally { await source.close(); }
    } finally { await folder.close(); }
  }

  async function request(space, uid, b) {
    // A task can also be handed to the user directly by the SDK.
    if (!space.userHold && space.control === "user" && b.op === "list" && !owners.has(space)) owners.set(space, uid);
    const c = { space, uid, profile: space.profileId, target: b.targetId };
    check(valid(c));
    const { manualUploads, manualDownloads } = state.manualFiles();
    const current = armed.get(c.profile);
    async function documentId() {
      const { hub, sessionId } = await viewer.attach(c.target, c.profile);
      const { frameTree } = await hub.send("Page.getFrameTree", {}, sessionId);
      check(valid(c) && frameTree.frame.id === c.target && /^https?:/.test(frameTree.frame.url), "请打开 HTTP(S) 网页");
      return frameTree.frame.loaderId;
    }
    async function inputs() {
      const { hub, sessionId } = await viewer.attach(c.target, c.profile);
      const send = (method, params) => hub.send(method, params, sessionId);
      const { root: doc } = await send("DOM.getDocument", { depth: 0 });
      const { nodeIds } = await send("DOM.querySelectorAll", { nodeId: doc.nodeId, selector: 'input[type=file]:enabled' });
      const nodes = await Promise.all(nodeIds.slice(0, 20).map(nodeId => send("DOM.describeNode", { nodeId })));
      return { send, ids: nodes.map(({ node }) => node.backendNodeId) };
    }
    if (b.op === "prepare") {
      check(manualUploads);
      const doc = await documentId();
      const { ids } = await inputs();
      check(doc === await documentId());
      return { documentId: doc, inputs: ids };
    }
    if (b.op === "list") {
      const active = current && mine(current, c);
      return { manualUploads, manualDownloads, armed: !!active, warning: active ? current.error : "",
        jobs: [...jobs.values()].filter(j => mine(j, c)).map(({ id, name, status, bytes, total }) =>
          ({ id, name, status, bytes, total })) };
    }
    if (b.op === "arm") {
      await documentId();
      check(manualDownloads && !current, "下载未开启或此环境已在接收下载");
      const { hub } = await viewer.attach(c.target, c.profile);
      check(valid(c) && !armed.has(c.profile) && state.manualFiles().manualDownloads);
      const dir = path.join(root, randomUUID());
      mkdirSync(dir, { mode: 0o700 });
      space.userHold = true;
      armed.set(c.profile, { ...c, hub, dir, until: Date.now() + lifetime });
      try {
        await hub.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: dir, eventsEnabled: true });
      } catch (e) { disarm(c.profile); throw e; }
      return { ok: true };
    }
    if (b.op === "disarm") {
      check(current && mine(current, c));
      disarm(c.profile);
      return { ok: true };
    }
    if (b.op === "begin") {
      check(manualUploads && safe(b.name) && Number.isSafeInteger(b.size) && b.size > 0 && b.size <= limit,
        "请检查权限、文件名和大小（1 字节至 64 MiB）");
      check(b.documentId && b.documentId === await documentId(), "网页已变化，请重新打开文件面板");
      const { send, ids } = await inputs();
      check(ids.includes(b.input), "文件控件已变化，请重新打开文件面板");
      check(b.documentId === await documentId() && valid(c) && state.manualFiles().manualUploads && jobs.size < 8);
      const id = randomUUID(), dir = path.join(root, id);
      mkdirSync(dir, { mode: 0o700 });
      const j = { ...c, id, dir, send, backendNodeId: b.input, name: b.name, kind: "upload",
        file: path.join(dir, b.name), bytes: 0, total: b.size, status: "上传中", until: Date.now() + lifetime };
      jobs.set(id, j);
      space.userHold = true;
      idle.transfer(c.profile, id, true);
      return { id };
    }
    const j = jobs.get(b.id);
    check(j && mine(j, c));
    if (b.op === "cancel") { remove(j); return { ok: true }; }
    check(!j.busy);
    j.busy = true;
    try {
      if (b.op === "save") {
        check(manualDownloads && j.status === "待保存" && typeof b.dir === "string");
        await save(j, b.dir);
        remove(j);
        return { ok: true };
      }
      check(b.op === "chunk" && manualUploads && j.status === "上传中" && b.offset === j.bytes && typeof b.data === "string");
      const data = Buffer.from(b.data, "base64");
      check(data.length > 0 && data.length <= 512 * 1024 && data.length + j.bytes <= j.total);
      const out = await open(j.file, (j.bytes ? constants.O_APPEND : constants.O_CREAT | constants.O_EXCL) |
        constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { await out.writeFile(data); } finally { await out.close(); }
      j.bytes += data.length;
      check(valid(j) && jobs.has(j.id) && state.manualFiles().manualUploads);
      if (j.bytes === j.total) {
        await j.send("DOM.setFileInputFiles", { backendNodeId: j.backendNodeId, files: [j.file] });
        j.status = "已交给网页";
        idle.transfer(j.profile, j.id, false);
      }
      return { bytes: j.bytes };
    } catch (e) {
      if (j.kind === "upload") remove(j);
      throw e;
    } finally { j.busy = false; }
  }
  return { request, event, release,
    receiving: id => armed.has(id) || [...jobs.values()].some(j => j.profile === id && j.status === "下载中"),
    stop() {
      clearInterval(timer);
      for (const id of armed.keys()) disarm(id, false);
      for (const j of jobs.values()) remove(j);
      rmSync(root, { force: true, recursive: true });
    },
    claim(space, uid) { if (!owners.has(space)) owners.set(space, uid); },
    reset(id) {
      for (const j of jobs.values()) if (j.profile === id) remove(j);
      disarm(id, false);
    },
    policyChanged() {
      const p = state.manualFiles();
      for (const j of jobs.values()) if (j.kind === "upload" ? !p.manualUploads : !p.manualDownloads) remove(j);
      for (const id of armed.keys()) disarm(id);
    },
  };
}
