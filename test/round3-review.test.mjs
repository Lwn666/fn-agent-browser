import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtemp, writeFile, rm,
  access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHostLink } from "../src/bridge/host-link.mjs";
import { createProfilePool } from "../src/bridge/profile-pool.mjs";
import { createBridge } from "../src/bridge/server.mjs";

test("C-1: host-link.kill ignores late frames from the killed child and escalates", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnab-hostlink-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = path.join(dir, "host.mjs");
  await writeFile(script, `
    process.stdout.write(JSON.stringify({ type: "hello", n: 1 }) + "\\n");
    setInterval(() => process.stdout.write(JSON.stringify({ type: "late", n: Date.now() }) + "\\n"), 5);
  `);
  const seen = [];
  let exited = 0;
  const link = createHostLink({
    hostScript: script,
    onMessage: (msg) => seen.push(msg),
    onExit: () => { exited += 1; },
  });
  link.send({ type: "go" });
  for (let i = 0; i < 100 && !seen.some((m) => m.type === "hello"); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(seen.some((m) => m.type === "hello"));
  link.kill();
  const countAtKill = seen.length;
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(seen.length, countAtKill, "no frames from the killed host may be delivered");
  assert.equal(link.pid, null);
});

test("C-6: profile-pool.remove closes and forgets a custom profile", async () => {
  const pool = createProfilePool({ launch: async () => { throw new Error("not launched"); } });
  pool.forProfile("work-1");
  assert.ok(pool.profiles().includes("work-1"));
  assert.equal(await pool.remove("work-1"), true);
  assert.ok(!pool.profiles().includes("work-1"));
  assert.equal(await pool.remove("default"), false);
});

test("C-3: a host paused by socket backpressure still serves the next round", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnab-backpressure-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hostScript = path.join(dir, "host.mjs");
  await writeFile(hostScript, `
    import readline from "node:readline";
    const rl = readline.createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      if (msg.type !== "round") return;
      if (msg.script === "big") {
        const out = JSON.stringify({ type: "out", id: msg.id, stream: "stdout", chunk: "A".repeat(1024 * 1024) }) + "\\n";
        const done = JSON.stringify({ type: "done", id: msg.id, code: 0 }) + "\\n";
        process.stdout.write(out + done);
      } else {
        process.stdout.write(JSON.stringify({ type: "out", id: msg.id, stream: "stdout", chunk: "OK\\n" }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "done", id: msg.id, code: 0 }) + "\\n");
      }
    });
  `);
  const bridge = createBridge({
    socketPath: path.join(dir, "b.sock"),
    hostScript,
    handleEgoCall: async () => ({ ok: true, value: null }),
  });
  await bridge.listen();
  t.after(() => bridge.close().catch(() => {}));
  const socket = net.createConnection(path.join(dir, "b.sock"));
  t.after(() => socket.destroy());
  const lines = [];
  let buf = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (line.trim()) { try { lines.push(JSON.parse(line)); } catch { /* ignore */ } }
    }
  });
  await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  const waitDone = async (n) => {
    for (let i = 0; i < 400 && lines.filter((m) => m.type === "done").length < n; i++) await new Promise((r) => setTimeout(r, 10));
    return lines.filter((m) => m.type === "done").length >= n;
  };
  socket.write(JSON.stringify({ type: "run", script: "big" }) + "\n");
  assert.equal(await waitDone(1), true, "first (backpressured) round completes");
  socket.write(JSON.stringify({ type: "run", script: "small" }) + "\n");
  assert.equal(await waitDone(2), true, "second round on the same hot host completes");
  assert.ok(lines.some((m) => m.type === "out" && m.chunk === "OK\n"), "output from the second round arrives");
});

test("C1/C2/C3/C4: compliance assets and manifest release hygiene are present", async () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const manifest = await (await import("node:fs/promises")).readFile(path.join(root, "fpk/manifest"), "utf8");
  const version = (manifest.match(/^version\s*=\s*(\S+)/m) || [])[1];
  const changelog = (manifest.match(/^changelog\s*=\s*(.*)$/m) || [])[1] || "";
  assert.match(version, /^1\.2\.\d+$/);
  assert.ok(changelog.startsWith(`${version}：`), "changelog must start with manifest version");
  const seen = new Set();
  for (const m of changelog.matchAll(/(?:^|\s)(\d+\.\d+\.\d+)：/g)) {
    assert.ok(!seen.has(m[1]), `duplicate changelog version ${m[1]}`);
    seen.add(m[1]);
  }
  for (const rel of ["LICENSE", "licenses/acorn-AUTHORS", "docs/PRIVACY.md", "docs/DISTRIBUTION.md", "vendor/ego-sdk/LICENSE", "vendor/ego-sdk/PATCHES.txt", "vendor/chromium/ABOUT"]) {
    await access(path.join(root, rel));
  }
  const build = await (await import("node:fs/promises")).readFile(path.join(root, "scripts/build-fpk.mjs"), "utf8");
  assert.match(build, /THIRD-PARTY\.md/);
  assert.match(build, /acorn-AUTHORS/);
  assert.match(build, /ego-lite-PATCHES\.txt/);
  assert.match(build, /WidevineCdm/);
  assert.match(build, /CHROME_SHA256/);
  assert.match(build, /documents|app, "docs"|docsDir/);

  const fetchSrc = await (await import("node:fs/promises")).readFile(path.join(root, "scripts/fetch-chromium.mjs"), "utf8");
  assert.match(fetchSrc, /export const CHROME_SHA256/);

  const sdkSrc = await (await import("node:fs/promises")).readFile(path.join(root, "scripts/build-sdk.mjs"), "utf8");
  assert.match(sdkSrc, /acorn-AUTHORS/);
  assert.match(sdkSrc, /acorn-LICENSE/);
  assert.match(sdkSrc, /sha256:/);

  const { spawnSync } = await import("node:child_process");
  const blocked = spawnSync(process.execPath, [path.join(root, "scripts/build-fpk.mjs")], {
    env: { ...process.env, FNAB_STORE_CHECK: "1" },
    encoding: "utf8",
  });
  assert.notEqual(blocked.status, 0, "FNAB_STORE_CHECK=1 must block packaging while licenses are unverified");
  assert.match(blocked.stderr + blocked.stdout, /Chrome for Testing/);
  assert.match(blocked.stderr + blocked.stdout, /@trimjs\/web-app/);
});
