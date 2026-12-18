#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromeProfileDir, fnbHome, pidFile, socketPath, stateFile } from "../shared/paths.mjs";
import { createBindings } from "./bindings.mjs";
import { CdpConnection } from "./cdp.mjs";
import { launchChromium } from "./chrome.mjs";
import { createAuditLog } from "./audit.mjs";
import { createGateway } from "./gateway.mjs";
import { createBridge } from "./server.mjs";
import { createState } from "./state.mjs";
import { createViewer } from "./viewer.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const hostScript = path.resolve(here, "../host/main.mjs");
const chromiumBinary = path.join(root, "vendor/chromium/chrome");

// Reinstalling the app leaves the previous SO_PEERCRED proxy behind when the
// old bridge died without its SIGTERM shutdown. Kill proxies bound to our
// public socket path (only those — tests use unique temp paths).
async function killStaleProxies(publicSocket) {
  if (!publicSocket) return;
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
      if (!args.includes(publicSocket)) continue;
      process.kill(pid, "SIGTERM");
    } catch {
      // process exited or unreadable
    }
  }
}

function anotherBridgeAlive() {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath());
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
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

async function cleanupShots(dir, maxAgeMs = 24 * 3600 * 1000) {
  try {
    const now = Date.now();
    for (const name of await readdir(dir)) {
      const p = path.join(dir, name);
      try {
        const st = await stat(p);
        if (st.isFile() && now - st.mtimeMs > maxAgeMs) await unlink(p);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

async function main() {
  await mkdir(fnbHome(), { recursive: true, mode: 0o700 });
  await chmod(fnbHome(), 0o700).catch(() => {});
  if (await anotherBridgeAlive()) {
    process.exit(0);
  }

  const egoStateBase = process.env.EGO_BROWSER_STATE_DIR || path.join(fnbHome(), "ego-state");
  process.env.EGO_BROWSER_STATE_DIR = egoStateBase;
  const shotsDir = process.env.FNAB_SHOTS_DIR || path.join(fnbHome(), "shots");
  process.env.FNAB_SHOTS_DIR = shotsDir;
  await mkdir(shotsDir, { recursive: true }).catch(() => {});
  await cleanupShots(shotsDir);
  const shotsTimer = setInterval(() => cleanupShots(shotsDir), 3600 * 1000);
  shotsTimer.unref?.();
  await cleanupShots("/tmp", 24 * 3600 * 1000).catch(() => {});
  const chrome = await launchChromium({
    binaryPath: chromiumBinary,
    userDataDir: chromeProfileDir(),
  });
  let cdp = null;
  let bridge = null;
  let gateway = null;
  let proxy = null;
  const publicSocket = process.env.FNAB_PUBLIC_SOCKET || "";
  const gatewaySocket = process.env.FNAB_GATEWAY_SOCKET || "";
  const gatewayPort = process.env.FNAB_GATEWAY_PORT ? Number(process.env.FNAB_GATEWAY_PORT) : 0;
  const remotePort = process.env.FNAB_REMOTE_PORT ? Number(process.env.FNAB_REMOTE_PORT) : 0;
  const remoteHost = process.env.FNAB_REMOTE_HOST || "0.0.0.0";
  const wwwDir = process.env.FNAB_WWW_DIR || path.join(root, "web");
  try {
    cdp = await CdpConnection.connect(chrome.wsUrl);
    const state = createState({ stateFile: stateFile() });
    const loopbackAllowed = () =>
      process.env.FNAB_ALLOW_LOOPBACK === "1" || state.allowLoopback();
    const audit = createAuditLog({ file: process.env.FNAB_AUDIT_FILE || path.join(fnbHome(), "audit.log") });
    const appVersion = await readVersion();
    const bindings = createBindings({ state, cdp, chrome, allowLoopback: loopbackAllowed, audit, version: appVersion });

    const authorizePeer = publicSocket
      ? (uid) => uid === process.getuid() || uid === 0 || state.isAuthorized(uid)
      : undefined;
    const peerSecret = publicSocket ? randomBytes(24).toString("hex") : null;
    bridge = createBridge({
      socketPath: socketPath(),
      hostScript,
      handleEgoCall: bindings.handleEgoCall,
      authorizePeer,
      peerSecret,
      remote: { verifyToken: (token) => state.verifyToken(token) },
      audit,
      stateDirForCaller: (key) => ({
        EGO_BROWSER_STATE_DIR: path.join(egoStateBase, key.replace(/[^a-zA-Z0-9._-]/g, "_")),
      }),
    });
    await bridge.listen();
    if (remotePort) {
      await bridge.listenRemote({ port: remotePort, host: remoteHost });
    }

    if (publicSocket) {
      await killStaleProxies(publicSocket);
      const proxyScript = path.join(here, "../fpk/peercred-proxy.py");
      proxy = spawn("/usr/bin/python3", [proxyScript, publicSocket, socketPath()], {
        stdio: ["pipe", "ignore", "pipe"],
      });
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

    if (gatewaySocket || gatewayPort) {
      const viewer = createViewer({ cdp, state, isLoopbackAllowed: loopbackAllowed });
      gateway = createGateway({
        state,
        bindings,
        viewer,
        wwwDir,
        requireAdmin: process.env.FNAB_GATEWAY_DEV !== "1",
        remotePort,
        audit,
        version: appVersion,
        onControlChange: (space, control, reason) => bridge.notifyControl(space, control, reason),
      });
      await gateway.listen(gatewaySocket ? { socket: gatewaySocket } : { port: gatewayPort });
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
      if (bridge) await bridge.close();
    } catch {
      // best effort
    }
    try {
      if (cdp) cdp.close();
    } catch {
      // best effort
    }
    try {
      await chrome.close();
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
      await bridge.close();
    } catch {
      // best effort
    }
    try {
      cdp.close();
    } catch {
      // best effort
    }
    try {
      await chrome.close();
    } catch {
      // best effort
    }
    await rm(pidFile(), { force: true }).catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((error) => {
  process.stderr.write(`${(error && error.stack) || String(error)}\n`);
  process.exit(1);
});
