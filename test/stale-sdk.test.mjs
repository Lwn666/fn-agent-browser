import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CdpConnection } from "../src/bridge/cdp.mjs";
import { createBridge } from "../src/bridge/server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("stale SDK responses are dropped after dropSdkPending", async () => {
  const sent = [];
  let handlers = null;
  const transport = {
    setHandlers(onMessage, onClose) {
      handlers = { onMessage, onClose };
    },
    send(text) {
      sent.push(JSON.parse(text));
    },
    close() {},
  };
  const conn = new CdpConnection(transport);
  const responses = [];
  conn.onSdkResponse((meta, response) => responses.push({ meta, response }));
  const events = [];
  conn.onSdkMessage((text) => events.push(text));

  conn.forwardSdkMessage(JSON.stringify({ id: 14, method: "Runtime.evaluate", params: {} }), { callerKey: "uid:1" });
  conn.forwardSdkMessage(JSON.stringify({ id: 15, method: "Runtime.evaluate", params: {} }), { callerKey: "uid:2" });
  assert.equal(sent.length, 2);
  const browserId1 = sent[0].id;
  const browserId2 = sent[1].id;

  conn.dropSdkPending("uid:1");
  handlers.onMessage(JSON.stringify({ id: browserId1, result: { value: "old" } }));
  handlers.onMessage(JSON.stringify({ id: browserId2, result: { value: "new" } }));
  assert.equal(responses.length, 1, "the dropped caller's late response must not be forwarded");
  assert.equal(events.length, 1);
  assert.match(events[0], /"id":15/);
});

test("bridge drops pending SDK requests on round end and on client disconnect", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fnb-idle-"));
  const hostScript = path.join(dir, "fake-host.mjs");
  const ndjsonUrl = pathToFileURL(path.join(root, "src/shared/ndjson.mjs")).href;
  await writeFile(
    hostScript,
    `import { createJsonLineReader, writeJsonLine } from ${JSON.stringify(ndjsonUrl)};
createJsonLineReader(process.stdin, (msg) => {
  if (msg.type === "round" && !msg.script.includes("hang")) {
    writeJsonLine(process.stdout, { type: "done", id: msg.id, code: 0 });
  }
});
`,
  );
  const socketPath = path.join(dir, "bridge.sock");
  const idle = [];
  const bridge = createBridge({
    socketPath,
    hostScript,
    handleEgoCall: async () => ({ ok: true, value: null }),
    onCallerIdle: (key) => idle.push(key),
  });
  await bridge.listen();
  const socket = net.createConnection(socketPath);
  t.after(async () => {
    socket.destroy();
    await bridge.close();
    await rm(dir, { recursive: true, force: true });
  });
  let buf = "";
  const lines = [];
  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) lines.push(JSON.parse(line));
    }
  });
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });

  socket.write(`${JSON.stringify({ type: "run", sdkPath: null, script: "ok" })}\n`);
  for (let i = 0; i < 60 && !lines.some((m) => m.type === "done"); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(lines.some((m) => m.type === "done"), "round should finish");
  assert.ok(idle.length >= 1, "round end should drop the caller's pending SDK requests");
  assert.equal(idle[0], "dev");

  const before = idle.length;
  socket.write(`${JSON.stringify({ type: "run", sdkPath: null, script: "hang" })}\n`);
  await new Promise((r) => setTimeout(r, 150));
  socket.destroy();
  for (let i = 0; i < 60 && idle.length === before; i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(idle.length > before, "client disconnect should drop the caller's pending SDK requests");
});
