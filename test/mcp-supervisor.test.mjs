import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { createGateway } from "../src/bridge/gateway.mjs";
import { createMcpSupervisor } from "../src/bridge/mcp-server.mjs";
import { createState } from "../src/bridge/state.mjs";

const host = "127.0.0.1";
const scriptPath = fileURLToPath(new URL("../fnab-mcp.mjs", import.meta.url));

async function reservePort(t) {
  const server = net.createServer().listen(0, host);
  await once(server, "listening");
  const port = server.address().port;
  const release = () => new Promise((resolve) => server.close(resolve));
  t.after(() => server.listening && release());
  return { port, release };
}

test("BUG-05: disabling during a port change supersedes the pending restart", async (t) => {
  const mcp = createMcpSupervisor({ scriptPath });
  t.after(() => mcp.stop());
  const first = await reservePort(t), next = await reservePort(t);
  await first.release();
  await mcp.start({ enabled: true, port: first.port });
  await next.release();
  const restart = mcp.start({ enabled: true, port: next.port });
  await Promise.resolve(); // let start wait for the old child to exit
  await mcp.stop();
  await restart;
  assert.equal(mcp.running, false);
  assert.equal(mcp.pid, null);
  assert.equal(mcp.config, null);
});

test("BUG-06: gateway reports bind failure and can retry once the port is free", async (t) => {
  const mcp = createMcpSupervisor({ scriptPath });
  t.after(() => mcp.stop());
  const gateway = createGateway({ state: createState({}), mcp, requireAdmin: false });
  const { port, release } = await reservePort(t);
  const enable = () => gateway.request({ method: "POST", path: "/api/mcp", body: { enabled: true, port } });
  const failed = await enable();
  assert.equal(failed.status, 500, JSON.stringify(failed.body));
  assert.equal(failed.body.mcpRunning, false);
  assert.match(failed.body.error, /EADDRINUSE/);
  assert.equal(mcp.running, false);
  await release();
  const ok = await enable();
  assert.equal(ok.status, 200);
  assert.equal(ok.body.mcpRunning, true);
  const socket = net.connect(port, host);
  try { await once(socket, "connect"); } finally { socket.destroy(); }
});
