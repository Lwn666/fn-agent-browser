import net from "node:net";
import { chmod, rm } from "node:fs/promises";
import { createJsonLineReader, writeJsonLine } from "../shared/ndjson.mjs";
import { createHostLink } from "./host-link.mjs";

export function createBridge({ socketPath, hostScript, handleEgoCall, authorizePeer, remote, audit }) {
  let server = null;
  let conn = null;
  let currentCaller = null;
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
        const ctx = { sendToHost: (m) => host.send(m), caller: currentCaller };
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
        if (audit) audit.record({ event: "round.end", caller: currentCaller, round: msg.id, code: msg.code });
        if (resolve) resolve();
      }
    },
  });

  function handleConnection(socket, mode = "local") {
    let peerState = mode === "remote" ? "remote" : authorizePeer ? "pending" : "trusted";
    const caller = { kind: mode, uid: null, tokenId: null, tokenName: null };
    createJsonLineReader(socket, (msg) => {
      if (peerState === "remote") {
        if (msg.type !== "auth" || typeof msg.token !== "string") {
          writeJsonLine(socket, { type: "fatal", message: "authentication required: send {type:'auth',token}" });
          socket.end();
          return;
        }
        const identity = remote && remote.verifyToken ? remote.verifyToken(msg.token) : null;
        if (!identity) {
          writeJsonLine(socket, { type: "fatal", message: "invalid or revoked token" });
          socket.end();
          return;
        }
        peerState = "trusted";
        caller.tokenId = identity.id;
        caller.tokenName = identity.name;
        writeJsonLine(socket, { type: "authed", name: identity.name, id: identity.id });
        return;
      }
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
        caller.uid = msg.uid;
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
              currentCaller = { ...caller };
              const id = ++roundSeq;
              if (audit) audit.record({ event: "round.start", caller: currentCaller, round: id });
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
              host.send({ type: "round", id, sdkPath: msg.sdkPath, script: msg.script, caller });
            }),
        );
      }
    });
    socket.on("error", () => {});
  }

  let remoteServer = null;
  let remotePort = null;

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
    async listenRemote({ port, host = "0.0.0.0" } = {}) {
      if (!port) return null;
      remoteServer = net.createServer((socket) => handleConnection(socket, "remote"));
      await new Promise((resolve, reject) => {
        remoteServer.once("error", reject);
        remoteServer.listen(port, host, () => {
          remoteServer.removeListener("error", reject);
          remotePort = remoteServer.address().port;
          resolve();
        });
      });
      return { port: remotePort, host };
    },
    remoteAddress() {
      return remotePort ? { port: remotePort } : null;
    },
    async close() {
      host.kill();
      if (conn) conn.destroy();
      if (remoteServer) {
        const closing = remoteServer;
        remoteServer = null;
        await new Promise((resolve) => closing.close(() => resolve()));
      }
      if (server) await new Promise((resolve) => server.close(() => resolve()));
      await rm(socketPath, { force: true });
    },
    sendToHost(msg) {
      return host.send(msg);
    },
  };
}
