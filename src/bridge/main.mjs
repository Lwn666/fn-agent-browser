#!/usr/bin/env node
import { chmod, mkdir, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromeProfileDir, fnbHome, pidFile, socketPath, stateFile } from "../shared/paths.mjs";
import { createBindings } from "./bindings.mjs";
import { CdpConnection } from "./cdp.mjs";
import { launchChromium } from "./chrome.mjs";
import { createBridge } from "./server.mjs";
import { createState } from "./state.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const hostScript = path.resolve(here, "../host/main.mjs");
const chromiumBinary = path.join(root, "vendor/chromium/chrome-headless-shell");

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

async function main() {
  await mkdir(fnbHome(), { recursive: true, mode: 0o700 });
  await chmod(fnbHome(), 0o700).catch(() => {});
  if (await anotherBridgeAlive()) {
    process.exit(0);
  }

  const chrome = await launchChromium({
    binaryPath: chromiumBinary,
    userDataDir: chromeProfileDir(),
  });
  const cdp = await CdpConnection.connect(chrome.wsUrl);
  const state = createState({ stateFile: stateFile() });
  const bindings = createBindings({ state, cdp, chrome });

  const bridge = createBridge({
    socketPath: socketPath(),
    hostScript,
    handleEgoCall: bindings.handleEgoCall,
  });
  await bridge.listen();
  await writeFile(pidFile(), `${process.pid}\n`);

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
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
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((error) => {
  process.stderr.write(`${(error && error.stack) || String(error)}\n`);
  process.exit(1);
});
