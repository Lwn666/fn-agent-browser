import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CHROMIUM_BIN } from "./helpers.mjs";
import { launchChromium } from "../src/bridge/chrome.mjs";
import { CdpConnection } from "../src/bridge/cdp.mjs";

test("a missing Chromium binary rejects launch with the spawn error", async (t) => {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "fnb-no-chrome-"));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  await assert.rejects(launchChromium({ binaryPath: path.join(userDataDir, "missing"), userDataDir }), { code: "ENOENT" });
});

test("launches headless shell, speaks CDP, and restores SDK message ids", async (t) => {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "fnb-chrome-"));
  const chrome = await launchChromium({ binaryPath: CHROMIUM_BIN, userDataDir });
  const cdp = CdpConnection.fromPipe(chrome.readStream, chrome.writeStream);
  t.after(async () => {
    try {
      cdp.close();
    } catch {}
    await chrome.close();
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  const version = await cdp.send("Browser.getVersion");
  assert.match(version.product, /159\.0\.8154\.112/);

  const created = await cdp.send("Target.createTarget", { url: "about:blank" });
  assert.ok(created.targetId);

  const got = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no response for forwarded message")), 5000);
    cdp.onSdkMessage((raw) => {
      const msg = JSON.parse(raw);
      if (msg.id === 7) {
        clearTimeout(timer);
        resolve(msg);
      }
    });
    cdp.forwardSdkMessage(JSON.stringify({ id: 7, method: "Browser.getVersion" }));
  });
  assert.equal(got.id, 7);
  assert.ok(got.result.product);
});

test("ignores a stale DevToolsActivePort left by a previous run", async (t) => {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "fnb-chrome-"));
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path.join(userDataDir, "DevToolsActivePort"), "1\n/devtools/browser/stale\n");
  const chrome = await launchChromium({ binaryPath: CHROMIUM_BIN, userDataDir });
  const cdp = CdpConnection.fromPipe(chrome.readStream, chrome.writeStream);
  t.after(async () => {
    try { cdp.close(); } catch {}
    await chrome.close();
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const version = await cdp.send("Browser.getVersion");
  assert.match(version.product, /159\.0\.8154\.112/);
});

test("stale profile locks do not kill an unrelated process", async (t) => {
  const { clearStaleProfileState } = await import("../src/bridge/chrome.mjs");
  const { symlink } = await import("node:fs/promises");
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "fnb-lock-"));
  t.after(() => rm(userDataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const host = (await import("node:os")).hostname();
  await symlink(`${host}-${process.pid}`, path.join(userDataDir, "SingletonLock")).catch(() => {});
  await clearStaleProfileState(userDataDir);
  assert.doesNotThrow(() => process.kill(process.pid, 0));
});
