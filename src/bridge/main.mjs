#!/usr/bin/env node
import { createDisabledStaging, createStaging } from "./staging.mjs";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromeProfileDir, fnbHome, pidFile, socketPath, stateFile } from "../shared/paths.mjs";
import { createBindings } from "./bindings.mjs";
import { remoteSandboxArgs, remoteSandboxNetwork, networkIsolationAvailable } from "./sandbox.mjs";
import { launchChromium } from "./chrome.mjs";
import { createAuditLog } from "./audit.mjs";
import { createTransfers } from "./transfers.mjs";
import { createIdleManager } from "./idle.mjs";
import { createProfilePool } from "./profile-pool.mjs";
import { createGateway } from "./gateway.mjs";
import { createMcpSupervisor } from "./mcp-server.mjs";
import { createBridge } from "./server.mjs";
import { createState } from "./state.mjs";
import { allowedFolder, canonicalFolder } from "./file-access.mjs";
import { createTrimApi } from "./trim-api.mjs";
import { createViewer } from "./viewer.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const hostScript = path.resolve(here, "../host/main.mjs");
const chromiumBinary = path.join(root, "vendor/chromium/chrome");

// Reinstalling the app leaves the previous SO_PEERCRED proxy behind when the
// old bridge died without its SIGTERM shutdown. Kill proxies bound to our
// public socket path (only those — tests use unique temp paths).
// Z12: an MCP server left behind by a crashed bridge would keep holding its
// port with stale code; kill any fnab-mcp.mjs child that points at our script.
async function killStaleMcp(scriptPath) {
  let entries;
  try {
    entries = await readdir("/proc");
  } catch {
    return;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      const cmdline = await readFile(`/proc/${name}/cmdline`, "utf8");
      const args = cmdline.split("\0").filter(Boolean);
      if (!args.some((a) => a === scriptPath || a.endsWith("/fnab-mcp.mjs"))) continue;
      if (!args.includes("--http")) continue;
      // Only orphans (reparented to init) — never a live bridge's own child
      // (tests run several bridges at once in the same tree).
      try {
        const status = await readFile(`/proc/${name}/status`, "utf8");
        const ppid = Number((/^PPid:\s*(\d+)/m.exec(status) || [])[1]);
        if (ppid !== 1) continue;
      } catch {
        continue;
      }
      process.kill(pid, "SIGTERM");
    } catch {
      // process exited or unreadable
    }
  }
}

async function killStaleProxies(socketPaths) {
  const paths = (Array.isArray(socketPaths) ? socketPaths : [socketPaths]).filter(Boolean);
  if (paths.length === 0) return;
  let entries;
  try {
    entries = await readdir("/proc");
  } catch {
    return;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      const cmdline = await readFile(`/proc/${name}/cmdline`, "utf8");
      const args = cmdline.split("\0").filter(Boolean);
      if (!args.some((a) => a.includes("peercred-proxy.py"))) continue;
      if (!paths.some((p) => args.includes(p))) continue;
      process.kill(pid, "SIGTERM");
    } catch {
      // process exited or unreadable
    }
  }
}

function anotherBridgeAlive() {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath());
    let done = false;
    const finish = (alive) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(alive);
    };
    // C-4: never hang startup forever on a socket that accepts but never
    // completes a handshake.
    const timer = setTimeout(() => finish(false), 1500);
    timer.unref?.();
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

// C-4: exactly one bridge may start at a time. mkdir is atomic on the local
// filesystem, so the loser exits instead of deleting the winner's socket.
function acquireBridgeLock() {
  const lockDir = path.join(fnbHome(), "bridge.lock");
  const pidPath = path.join(lockDir, "pid");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      writeFileSync(pidPath, `${process.pid}\n`, { mode: 0o600 });
      return () => {
        try { rmSync(lockDir, { recursive: true, force: true }); } catch { /* ignore */ }
      };
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
      let pid = 0;
      let havePid = false;
      try {
        pid = Number(readFileSync(pidPath, "utf8").trim());
        havePid = Number.isInteger(pid) && pid > 0;
      } catch { /* missing */ }
      if (!havePid) {
        // The winner creates the directory before writing its pid file; a
        // brand-new lock without a pid must be treated as live, not stale.
        try {
          // abs(): a forward clock jump (NTP correcting mtime into the future)
          // must not make a fresh lock look live forever.
          if (Math.abs(Date.now() - statSync(lockDir).mtimeMs) < 10000) return null;
        } catch { /* disappeared */ }
      }
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
          return null; // live lock holder — another bridge is starting/running
        } catch (err) {
          if (err && err.code === "EPERM") return null;
        }
      }
      // Stale lock from a crashed bridge: remove and retry.
      try { rmSync(lockDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  return null;
}

async function readVersion() {
  for (const file of [path.join(root, "version.txt"), path.join(root, "fpk/manifest")]) {
    try {
      const text = await readFile(file, "utf8");
      const match = text.match(/^version\s*=\s*(\S+)/m) || text.match(/^v?(\d+\.\d+\.\d+\S*)$/m);
      if (match) return match[1];
    } catch {
      // try the next location
    }
  }
  return "";
}

async function cleanupShots(dir, maxAgeMs = 24 * 3600 * 1000, depth = 0) {
  if (depth > 4) return;
  try {
    const now = Date.now();
    for (const name of await readdir(dir)) {
      const p = path.join(dir, name);
      try {
        // lstat: never follow a symlink out of our own directory.
        const st = await lstat(p);
        if (st.isFile() && now - st.mtimeMs > maxAgeMs) await unlink(p);
        else if (st.isDirectory()) await cleanupShots(p, maxAgeMs, depth + 1);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

async function main() {
  // Z15: register signal handlers before spawning anything so an early stop
  // during startup still cleans up the proxies instead of orphaning them.
  let proxy = null;
  let gatewayProxy = null;
  let signalHandler = null;
  let releaseLock = null;
  const earlyStop = () => {
    for (const p of [proxy, gatewayProxy]) {
      try { if (p) p.kill("SIGTERM"); } catch { /* ignore */ }
    }
    try { if (releaseLock) releaseLock(); } catch { /* ignore */ }
    process.exit(0);
  };
  const onSignal = () => {
    if (signalHandler) signalHandler();
    else earlyStop();
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  await mkdir(fnbHome(), { recursive: true, mode: 0o700 });
  await chmod(fnbHome(), 0o700).catch(() => {});
  if (await anotherBridgeAlive()) {
    process.exit(0);
  }
  releaseLock = acquireBridgeLock();
  if (!releaseLock) {
    process.exit(0);
  }
  process.on("exit", () => { try { if (releaseLock) releaseLock(); } catch { /* ignore */ } });

  const egoStateBase = process.env.EGO_BROWSER_STATE_DIR || path.join(fnbHome(), "ego-state");
  process.env.EGO_BROWSER_STATE_DIR = egoStateBase;
  const shotsDir = process.env.FNAB_SHOTS_DIR || path.join(fnbHome(), "shots");
  process.env.FNAB_SHOTS_DIR = shotsDir;
  let stateRef = null;
  // fnOS 应用文件目录（data-share）: the app's own share folder is visible in
  // 文件 → 应用文件 and is authorised to the app user automatically.
  const appShareDir = (() => {
    const home = path.resolve(fnbHome());
    return path.join(path.dirname(path.dirname(home)), "@appshare", path.basename(home));
  })();
  const defaultDownloadDir = () => (existsSync(appShareDir) ? appShareDir : path.join(fnbHome(), "downloads"));
  const trimApi = createTrimApi();
  const restricted = (key) => key.startsWith("token:") || (key.startsWith("uid:") && key !== "uid:0");
  const downloadDirPath = () => {
    try {
      const custom = stateRef && stateRef.downloadDir ? stateRef.downloadDir() : "";
      if (custom && publicSocket && !canonicalFolder(custom)) return defaultDownloadDir();
      return path.resolve(custom || defaultDownloadDir());
    } catch {
      return defaultDownloadDir();
    }
  };
  // Z1/Z2/Z4: remote callers download into their own staging directory inside
  // the sandbox (never the shared ego-state root), so a remote script cannot
  // overwrite another caller's space files and cannot read the shared download
  // directory when downloads are off.
  const remoteDownloadsBase = path.join(fnbHome(), "remote-downloads");
  const safeKeyOf = (key) => String(key || "remote").replace(/[^a-zA-Z0-9._-]/g, "_");
  const remoteDownloadDirFor = (key) => path.join(remoteDownloadsBase, safeKeyOf(key));
  const callerDownloadDir = (caller) =>
    caller?.kind === "remote" ? remoteDownloadDirFor(`token:${caller.tokenId}`) :
      caller?.uid > 0 ? remoteDownloadDirFor(`uid:${caller.uid}`) : downloadDirPath();
  // Z2: Node's permission model does not resolve symlinks, so a link planted in
  // a remote-readable directory could point at state.json. Local callers are
  // restricted like remote callers except root. Scrub these directories before
  // every remote round.
  // Z13: recursive — a link in a subdirectory (own/sub, stage/sub,
  // stage/waiters/sub, shots/sub) would otherwise still resolve state.json.
  const scrubSymlinks = (dir, depth = 0) => {
    if (depth > 8) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        try { unlinkSync(full); } catch { /* ignore */ }
      } else if (entry.isDirectory()) {
        scrubSymlinks(full, depth + 1);
      }
    }
  };
  const downloadRoots = () => [downloadDirPath(), egoStateBase];
  const downloadRootsFor = (ctx) => {
    const caller = ctx && ctx.caller;
    if (caller && caller.kind === "remote") {
      return [remoteDownloadDirFor(`token:${caller.tokenId || "remote"}`)];
    }
    if (caller?.uid > 0) return [remoteDownloadDirFor(`uid:${caller.uid}`)];
    return [downloadDirPath(), egoStateBase];
  };
  const uploadRootsFor = (key) => {
    const safeKey = safeKeyOf(key);
    const roots = [path.join(egoStateBase, safeKey), path.join(shotsDir, safeKey)];
    // Remote callers may only upload from their own directories (Z2).
    if (!restricted(key)) roots.push(downloadDirPath());
    else roots.push(remoteDownloadDirFor(key));
    return roots;
  };
  await mkdir(shotsDir, { recursive: true }).catch(() => {});
  await cleanupShots(shotsDir);
  const shotsTimer = setInterval(() => cleanupShots(shotsDir), 3600 * 1000);
  shotsTimer.unref?.();
  // H3: never sweep the shared /tmp — only our own shotsDir above. Earlier
  // versions deleted every regular file older than 24h in /tmp, which could
  // remove other apps' files and left no way to tell what was ours.
  let state = null;
  let bindingsRef = null;
  let viewerRef = null;
  let idle, transfers;
  const safeProfile = (profileId) => String(profileId || "default").replace(/[^a-zA-Z0-9._-]/g, "_");
  const profileDirFor = (profileId) =>
    profileId === "default"
      ? chromeProfileDir()
      : path.join(fnbHome(), "profiles", safeProfile(profileId), "chrome-profile");
  // G10: one Chrome per browser profile (default keeps the historical
  // chrome-profile dir). Each profile's CDP hub survives Chrome restarts.
  const cdp = createProfilePool({
    onHubCreated(id, hub) {
      hub.onEvent(({ method, params }) => {
        if (method === "Browser.downloadWillBegin" || method === "Browser.downloadProgress") {
          idle?.transfer(id, params.guid, !["completed", "canceled"].includes(params.state));
          transfers?.event(id, hub, params);
        }
      });
    },
    onRemove: (id) => idle?.forget(id),
    launch: async (profileId) => {
      mkdirSync(profileDirFor(profileId), { recursive: true, mode: 0o700 });
      return launchChromium({
        binaryPath: chromiumBinary,
        userDataDir: profileDirFor(profileId),
      });
    },
    onHubReady: (profileId, hub) => {
      // Discard stale tabs and sessions even on the first launch after bridge startup.
      try {
        for (const space of state ? state.spaces() : []) {
          if ((space.profileId || "default") === profileId) {
            space.tabs = [];
            space.activeTargetId = null;
          }
        }
        if (bindingsRef) bindingsRef.resetSessions(profileId);
        if (viewerRef) viewerRef.reset(profileId);
      } catch {
        // best effort
      }
      if (viewerRef) viewerRef.refreshDownloadPolicy(profileId);
      else if (!state?.allowDownloads()) hub.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true }).catch(() => {});
    },
    onHubClose: (profileId) => {
      transfers?.reset(profileId);
      idle?.disconnected(profileId);
      viewerRef?.reset(profileId);
      try { bindingsRef?.resetSessions(profileId); } catch { /* best effort */ }
    },
    onRestart: (profileId) => {
      process.stderr.write(`[cdp-hub] Chrome restarted after exit (profile=${profileId})\n`);
    },
  });
  let bridge = null;
  let gateway = null;
  let mcp = null;
  let gatewaySecret = null;
  const publicSocket = process.env.FNAB_PUBLIC_SOCKET || "";
  let gatewaySocket = process.env.FNAB_GATEWAY_SOCKET || "";
  const gatewayPort = process.env.FNAB_GATEWAY_PORT ? Number(process.env.FNAB_GATEWAY_PORT) : 0;
  const remotePort = process.env.FNAB_REMOTE_PORT ? Number(process.env.FNAB_REMOTE_PORT) : 0;
  const wwwDir = process.env.FNAB_WWW_DIR || path.join(root, "web");
  try {
    await cdp.ensure("default");
    state = createState({ stateFile: stateFile() });
    const loopbackAllowed = () =>
      process.env.FNAB_ALLOW_LOOPBACK === "1" || state.allowLoopback();
    const audit = createAuditLog({ file: process.env.FNAB_AUDIT_FILE || path.join(fnbHome(), "audit.log") });
    const appVersion = await readVersion();
    stateRef = state;
    const validDownload = () => allowedFolder(trimApi, state.downloadUid(), state.downloadDir());
    if (publicSocket && state.downloadDir() && !await validDownload()) {
      state.setDownloadDir("");
      state.setAllowDownloads(false);
    }
    // D6: bind the remote token port to loopback by default; LAN exposure is an
    // explicit admin opt-in (设置 → 安全) or FNAB_REMOTE_HOST.
    const remoteHost = process.env.FNAB_REMOTE_HOST || (state.allowRemoteLan() ? "0.0.0.0" : "127.0.0.1");
    // R3: bridgeInfo().remote.host must follow a live LAN switch rebind.
    const currentRemoteHost = () => (bridge && bridge.remoteAddress && bridge.remoteAddress() && bridge.remoteAddress().host) || remoteHost;
    idle = createIdleManager({
      cdp, state, allowLoopback: loopbackAllowed,
      hasOverrides: (id) => bindingsRef?.hasSessionOverrides(id),
    });
    // The app user owns the sockets, and remote agent scripts run as that user,
    // so "the app user itself" is not a local human: it must not be treated as
    // a trusted local caller (that would hand a remote token the local path).
    const selfUid = process.getuid();
    const authorizePeer = publicSocket
      ? (uid) => uid === 0 || (uid !== selfUid && state.isAuthorized(uid))
      : undefined;
    const peerSecret = publicSocket ? randomBytes(24).toString("hex") : null;
    // I-A5: a broken cli-staging directory must not take the whole bridge
    // down. Degrade to uploads-disabled (snapshot/receive explain why and
    // point at docs/QA.md) and keep serving everything else.
    let staging;
    try {
      staging = await createStaging(path.resolve(fnbHome(), "cli-staging"),
        uid => state.allowUploads() && (typeof uid === "string" || !authorizePeer || authorizePeer(uid)));
    } catch (error) {
      process.stderr.write(`[staging] upload staging unavailable, uploads disabled: ${(error && error.message) || error} (see docs/QA.md for recovery steps, then restart the app)\n`);
      staging = createDisabledStaging(error);
    }
    const bindings = createBindings({ staging, receiving: id => transfers?.receiving(id), idle, state, cdp, allowLoopback: loopbackAllowed, audit, version: appVersion, checkCustomDownload: publicSocket ? validDownload : null, remotePort, remoteHost: currentRemoteHost, downloadRoots, downloadRootsFor, uploadRootsFor, networkIsolated: () => networkIsolationAvailable() });
    bindingsRef = bindings;
    // Route each CDP event to the caller that owns its page (browser-wide
    // events are broadcast). Without this the bridge cannot tell whose event
    // it is and would have to drop or guess.
    cdp.setEventOwnerResolver(bindings.resolveEventOwner);

    bridge = createBridge({
      staging,
      idle,
      socketPath: socketPath(),
      hostScript,
      handleEgoCall: bindings.handleEgoCall,
      onCallerIdle: (key) => {
        bindings.forgetSender(key);
        cdp.dropSdkPending(key);
      },
      authorizePeer,
      peerSecret,
      filePolicy: (caller) => {
        if (caller?.kind === "remote" || caller?.uid > 0) {
          const key = caller.tokenId ? `token:${caller.tokenId}` : `uid:${caller.uid}`;
          scrubSymlinks(path.join(egoStateBase, safeKeyOf(key)));
          scrubSymlinks(path.join(shotsDir, safeKeyOf(key)));
          scrubSymlinks(remoteDownloadDirFor(key));
          scrubSymlinks(path.join(remoteDownloadDirFor(key), "waiters"));
        }
        return { allowUploads: state.allowUploads(), allowDownloads: state.allowDownloads(), downloadDir: callerDownloadDir(caller) };
      },
      gatewayRequest: (request) => (gateway ? gateway.request(request) : Promise.resolve({ status: 503, body: { error: "gateway unavailable" } })),
      remote: { verifyToken: (token) => state.verifyToken(token) },
      nodeArgsForCaller: (key) => {
        if (!restricted(key)) return [];
        const downloads = remoteDownloadDirFor(key);
        // Pre-create the staging dirs: the host may read downloads but only
        // write its own waiters/ marker directory (no symlink creation).
        mkdirSync(downloads, { recursive: true, mode: 0o700 });
        mkdirSync(path.join(downloads, "waiters"), { recursive: true, mode: 0o700 });
        return remoteSandboxArgs(egoStateBase, shotsDir, key, downloads);
      },
      spawnForCaller: (key) => (restricted(key) ? remoteSandboxNetwork() : null),
      audit,
      stateDirForCaller: (key) => {
        const safeKey = key.replace(/[^a-zA-Z0-9._-]/g, "_");
        const stateDir = path.join(egoStateBase, safeKey);
        const env = { EGO_BROWSER_STATE_DIR: stateDir };
        // Remote callers write screenshots into their own directory only.
        if (restricted(key)) {
          env.FNAB_SHOTS_DIR = path.join(shotsDir, safeKey);
          // Node's permission model only allows paths that already exist.
          mkdirSync(stateDir, { recursive: true, mode: 0o700 });
          mkdirSync(env.FNAB_SHOTS_DIR, { recursive: true, mode: 0o700 });
          mkdirSync(path.join(remoteDownloadDirFor(key), "waiters"), { recursive: true, mode: 0o700 });
        }
        return env;
      },
    });
    if (publicSocket) {
      await killStaleProxies([publicSocket, gatewaySocket]);
      const proxyScript = path.join(here, "../fpk/peercred-proxy.py");
      proxy = spawn(
        "/usr/bin/python3",
        [proxyScript, publicSocket, socketPath(), "--reject-uid", String(selfUid)],
        { stdio: ["pipe", "ignore", "pipe"] },
      );
      proxy.stdin.on("error", () => {});
      proxy.stdin.end(`${peerSecret}\n`);
      proxy.stderr.on("data", (chunk) => process.stderr.write(`[peercred-proxy] ${chunk}`));
      for (let i = 0; i < 50; i++) {
        const ok = await new Promise((resolve) => {
          const s = net.createConnection(publicSocket);
          s.once("connect", () => {
            s.destroy();
            resolve(true);
          });
          s.once("error", () => resolve(false));
        });
        if (ok) break;
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    if (gatewaySocket) {
      // Serve the fnOS gateway through a SO_PEERCRED proxy so a script running
      // as the app user cannot open app.sock itself and forge admin headers.
      const gatewayProxyScript = path.join(here, "../fpk/peercred-proxy.py");
      const gatewayInternal = path.join(fnbHome(), "run/gateway-internal.sock");
      await mkdir(path.dirname(gatewayInternal), { recursive: true, mode: 0o700 }).catch(() => {});
      await rm(gatewayInternal, { force: true }).catch(() => {});
      gatewaySecret = randomBytes(24).toString("hex");
      gatewayProxy = spawn(
        "/usr/bin/python3",
        [
          gatewayProxyScript,
          gatewaySocket,
          gatewayInternal,
          "--no-inject-peer",
          "--reject-uid",
          String(selfUid),
          "--mode",
          "660",
          "--http-header",
          "X-Fnab-Gateway-Secret",
        ],
        { stdio: ["pipe", "ignore", "pipe"] },
      );
      gatewayProxy.stdin.on("error", () => {});
      gatewayProxy.stdin.end(`${JSON.stringify({ secret: gatewaySecret })}\n`);
      gatewayProxy.stderr.on("data", (chunk) => process.stderr.write(`[gateway-proxy] ${chunk}`));
      for (let i = 0; i < 50; i++) {
        const ok = await new Promise((resolve) => {
          const probe = net.createConnection(gatewaySocket);
          probe.once("connect", () => {
            probe.destroy();
            resolve(true);
          });
          probe.once("error", () => resolve(false));
        });
        if (ok) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      gatewaySocket = gatewayInternal;
    }

    await killStaleMcp(path.join(root, "fnab-mcp.mjs"));
    mcp = createMcpSupervisor({
      scriptPath: path.join(root, "fnab-mcp.mjs"),
      bridgePort: remotePort || 18770,
      logFile: process.env.FNAB_BRIDGE_LOG || "",
    });
    const mcpConfig = state.mcp();
    if (mcpConfig.enabled) {
      try {
        await mcp.start(mcpConfig);
      } catch (error) {
        process.stderr.write(`[mcp] failed to start: ${error.message}\n`);
      }
    }

    if (gatewaySocket || gatewayPort) {
      const viewer = createViewer({ cdp, state, isLoopbackAllowed: loopbackAllowed, downloadDir: publicSocket ? defaultDownloadDir : downloadDirPath });
      viewerRef = viewer;
      transfers = createTransfers({ viewer, state, idle, trimApi, defaultDownloadDir,
        root: path.join(fnbHome(), "manual-transfers") });
      gateway = createGateway({
        localAgents: () => bridge.localAgents(),
        authorizeLocalUid: (uid) => !authorizePeer || authorizePeer(uid),
        onUploadPolicyChange: async (removed = []) => {
          const keys = removed.filter(uid => authorizePeer && !authorizePeer(uid)).map(uid => "uid:" + uid);
          for (const key of keys) bridge.forgetCaller(key);
          await Promise.all([staging.policyChanged(), ...keys.map(key => bindingsRef.cleanupSpacesForCaller(key))]);
        },
        transfers,
        idle,
        state,
        bindings,
        viewer,
        wwwDir,
        requireAdmin: !!gatewaySocket || process.env.FNAB_GATEWAY_DEV !== "1",
        remotePort,
        audit,
        version: appVersion,
        secret: gatewaySocket ? gatewaySecret : null,
        downloadDir: downloadDirPath,
        trimApi,
        mcp,
        onProfileDeleted: async (profileId) => {
          // C-6: close that profile's Chrome/hub before removing its data.
          await cdp.remove(profileId);
          const dir = path.join(fnbHome(), "profiles", safeProfile(profileId));
          await rm(dir, { recursive: true, force: true });
        },
        onTokenRevoked: async (token) => {
          if (!token || token.id === undefined) return;
          const profileId = token.profileId;
          const revokedKey = `token:${token.id}`;
          // N10-A2: caller cleanup runs for every revoked token, including
          // default-profile and profile-less ones; only closing the
          // Chrome/hub is limited to a non-default profile.
          try { if (bridge && typeof bridge.forgetCaller === "function") bridge.forgetCaller(revokedKey); } catch { /* ignore */ }
          // Remove only the revoked token's task spaces. A profile may be shared
          // with a local caller, so never delete spaces owned by someone else.
          await Promise.all([staging.revoke(revokedKey), bindingsRef.cleanupSpacesForCaller(revokedKey)]);
          // C-6: close the Chrome/hub for a token-only Profile once no other
          // token uses it. Keep its directory so a new token can reuse it.
          if (!profileId || profileId === "default") return;
          if (state.profileTokenBound(profileId)) return;
          if (state.spaces().some((s) => s.profileId === profileId)) return;
          await cdp.remove(profileId);
        },
        networkIsolated: () => networkIsolationAvailable(),
        onControlChange: (space, control, reason, notifyKey = null, oldKey = null) => {
          if (oldKey && oldKey !== notifyKey && !oldKey.startsWith("browser:")) {
            bridge.notifyControl(space, "user", "reassigned", oldKey);
          }
          bridge.notifyControl(space, control, reason, notifyKey);
          // Z16: suspend/resume page.route interception as control changes.
          try { void Promise.resolve(bindings.refreshNetworkPolicy()).catch(() => {}); } catch { /* ignore */ }
        },
        onRemoteLanChange: async (allow) => {
          if (!remotePort) return null;
          const host = process.env.FNAB_REMOTE_HOST || (allow ? "0.0.0.0" : "127.0.0.1");
          return bridge.rebindRemote({ host });
        },
      });
      await gateway.listen(gatewaySocket ? { socket: gatewaySocket } : { port: gatewayPort });
    }

    // Listen on the caller socket only after the gateway is ready, so a CLI
    // that connects as soon as the socket appears can immediately reach the
    // gateway too (test helpers and the phone page do this).
    await bridge.listen();
    if (remotePort) {
      await bridge.listenRemote({ port: remotePort, host: remoteHost });
    }

    await writeFile(pidFile(), `${process.pid}\n`);
  } catch (error) {
    try {
      if (gateway) await gateway.close();
    } catch {
      // best effort
    }
    try {
      if (proxy) proxy.kill("SIGTERM");
    } catch {
      // best effort
    }
    try {
      if (gatewayProxy) gatewayProxy.kill("SIGTERM");
    } catch {
      // best effort
    }
    try {
      if (bridge) await bridge.close();
    } catch {
      // best effort
    }
    try {
      transfers?.stop();
      idle?.stop();
      if (cdp) await cdp.close();
    } catch {
      // best effort
    }
    await rm(pidFile(), { force: true }).catch(() => {});
    throw error;
  }

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      if (gateway) await gateway.close();
    } catch {
      // best effort
    }
    try {
      if (proxy) proxy.kill("SIGTERM");
    } catch {
      // best effort
    }
    try {
      if (gatewayProxy) gatewayProxy.kill("SIGTERM");
    } catch {
      // best effort
    }
    try {
      await bridge.close();
    } catch {
      // best effort
    }
    try {
      if (mcp) await mcp.stop();
    } catch {
      // best effort
    }
    try {
      transfers?.stop();
      idle?.stop();
      await cdp.close();
    } catch {
      // best effort
    }
    await rm(pidFile(), { force: true }).catch(() => {});
    process.exit(0);
  };
  signalHandler = shutdown;
}

// A background daemon must not die on a stray rejection from a caller's
// connection or a child-process edge case (Z10). Log and keep serving; fatal
// startup errors still exit through main().catch below.
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[bridge] unhandled rejection: ${(reason && reason.stack) || String(reason)}\n`);
});
process.on("uncaughtException", (error) => {
  process.stderr.write(`[bridge] uncaught exception: ${(error && error.stack) || String(error)}\n`);
});

main().catch((error) => {
  process.stderr.write(`${(error && error.stack) || String(error)}\n`);
  process.exit(error?.code === "EADDRINUSE" && error.port === Number(process.env.FNAB_REMOTE_PORT) ? 98 : 1);
});
