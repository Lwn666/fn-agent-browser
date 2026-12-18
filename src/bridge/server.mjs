import net from "node:net";
import { chmod, rm } from "node:fs/promises";
import { createJsonLineReader, writeJsonLine } from "../shared/ndjson.mjs";
import { createHostLink } from "./host-link.mjs";

export function createBridge({ socketPath, hostScript, handleEgoCall, authorizePeer }) {
  let server = null;
  let conn = null;
  let roundSeq = 0;
  let runChain = Promise.resolve();
  const pendingRounds = new Map();

  function currentSend(obj) {
    if (conn && !conn.destroyed) writeJsonLine(conn, obj);
  }

  const host = createHostLink({
    hostScript,
    onExit() {
      for (const [id, resolve] of [...pendingRounds.entries()]) {
        pendingRounds.delete(id);
        currentSend({ type: "done", code: 1 });
        resolve();
      }
    },
    onMessage(msg) {
      if (msg.type === "egoCall") {
        const ctx = { sendToHost: (m) => host.send(m) };
        Promise.resolve()
          .then(() =>
            handleEgoCall({ method: msg.method, args: msg.args, spaceId: msg.spaceId }, ctx),
          )
          .then((result) => {
            if (msg.callId !== null && msg.callId !== undefined) {
              host.send({
                type: "egoResult",
                callId: msg.callId,
                ...(result || { ok: false, message: "no result", code: "EGO_OPERATION_FAILED" }),
              });
            }
          })
          .catch((error) => {
            if (msg.callId !== null && msg.callId !== undefined) {
              host.send({
                type: "egoResult",
                callId: msg.callId,
                ok: false,
                message: String((error && error.message) || error),
                code: "EGO_OPERATION_FAILED",
              });
            }
          });
        return;
      }
      if (msg.type === "out") {
        currentSend({ type: "out", stream: msg.stream, chunk: msg.chunk });
        return;
      }
      if (msg.type === "done") {
        currentSend({ type: "done", code: msg.code });
        const resolve = pendingRounds.get(msg.id);
        pendingRounds.delete(msg.id);
        if (resolve) resolve();
      }
    },
  });

  function handleConnection(socket) {
    let peerState = authorizePeer ? "pending" : "trusted";
    createJsonLineReader(socket, (msg) => {
      if (peerState === "pending") {
        if (msg.type !== "peer" || !Number.isInteger(msg.uid)) {
          writeJsonLine(socket, { type: "fatal", message: "missing peer credentials" });
          socket.end();
          return;
        }
        if (!authorizePeer(msg.uid)) {
          writeJsonLine(socket, {
            type: "fatal",
            message: `caller uid ${msg.uid} is not authorized to drive the browser`,
          });
          socket.end();
          return;
        }
        peerState = "trusted";
        return;
      }
      if (msg.type === "ping") {
        writeJsonLine(socket, { type: "pong" });
        return;
      }
      if (msg.type === "run") {
        runChain = runChain.then(
          () =>
            new Promise((resolve) => {
              conn = socket;
              const id = ++roundSeq;
              pendingRounds.set(id, () => {
                if (conn === socket) conn = null;
                resolve();
              });
              socket.once("close", () => {
                if (pendingRounds.has(id)) {
                  host.kill();
                  pendingRounds.delete(id);
                  resolve();
                }
              });
              host.send({ type: "round", id, sdkPath: msg.sdkPath, script: msg.script });
            }),
        );
      }
    });
    socket.on("error", () => {});
  }

  return {
    async listen() {
      await rm(socketPath, { force: true });
      server = net.createServer(handleConnection);
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      await chmod(socketPath, 0o600);
    },
    async close() {
      host.kill();
      if (conn) conn.destroy();
      if (server) await new Promise((resolve) => server.close(() => resolve()));
      await rm(socketPath, { force: true });
    },
    sendToHost(msg) {
      return host.send(msg);
    },
  };
}
