import net from "node:net";
import { chmod, rm } from "node:fs/promises";
import { createJsonLineReader, writeJsonLine } from "../shared/ndjson.mjs";
import { createHostLink } from "./host-link.mjs";

function callerKey(caller) {
  if (caller.tokenId) return `token:${caller.tokenId}`;
  if (Number.isInteger(caller.uid)) return `uid:${caller.uid}`;
  return "dev";
}

export function createBridge({ staging, idle, socketPath, hostScript, handleEgoCall, authorizePeer, peerSecret = null, remote, audit, stateDirForCaller, nodeArgsForCaller, spawnForCaller = null, gatewayRequest = null, filePolicy = null, onCallerIdle = null }) {
  let server = null;
  let roundSeq = 0;
  const entries = new Map();
  const pendingNoticesByCaller = new Map();
  function stashNotice(key, text) {
    if (!key || !text) return;
    const list = pendingNoticesByCaller.get(key) || [];
    list.push(text);
    if (list.length > 20) list.shift();
    pendingNoticesByCaller.set(key, list);
  }
  let remoteServer = null;
  let remotePort = null;
  let remoteHost = null;
  const openSockets = new Set();
  const localOwners = new WeakMap();
  const remoteSockets = new Set();
  let rebindChain = Promise.resolve();
  let shuttingDown = false;
  // D1: a round must never hang a caller forever. Default 10 minutes; set
  // FNAB_ROUND_TIMEOUT_MS=0 to disable, or a smaller value for tests.
  const DEFAULT_ROUND_TIMEOUT_MS = 10 * 60 * 1000;
  const rawRoundTimeout = process.env.FNAB_ROUND_TIMEOUT_MS;
  const roundTimeoutMs = rawRoundTimeout === undefined || rawRoundTimeout === ""
    ? DEFAULT_ROUND_TIMEOUT_MS
    : Math.max(0, Number(rawRoundTimeout) || 0);

  // C-5: an idle per-caller host process is reaped after this long (the next
  // round transparently spawns a fresh one). Set to 0 to disable.
  const rawHostIdle = process.env.FNAB_HOST_IDLE_MS;
  const hostIdleMs = rawHostIdle === undefined || rawHostIdle === "" ? 5 * 60 * 1000 : Math.max(0, Number(rawHostIdle) || 0);

  function cancelHostIdle(entry) {
    if (!entry.idleTimer) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }

  function scheduleHostIdle(entry) {
    if (shuttingDown || hostIdleMs <= 0 || !entry) return;
    cancelHostIdle(entry);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.pendingRounds.size || entry.conn) return;
      try { entry.host.kill(); } catch { /* ignore */ }
      if (Array.isArray(entry.pendingNotices) && entry.pendingNotices.length) {
        for (const notice of entry.pendingNotices.splice(0)) stashNotice(entry.key, notice);
      }
      if (entries.get(entry.key) === entry) entries.delete(entry.key);
      dropPendingForCaller(entry.key);
    }, hostIdleMs);
    entry.idleTimer.unref?.();
  }

  function dropPendingForCaller(key) {
    if (!onCallerIdle) return;
    try { onCallerIdle(key); } catch { /* ignore */ }
  }

  function getEntry(caller) {
    const key = callerKey(caller);
    let entry = entries.get(key);
    if (entry) return entry;
    entry = {
      key,
      chain: Promise.resolve(),
      conn: null,
      currentCaller: null,
      pendingRounds: new Map(),
      host: null,
      pendingNotices: [],
      idleTimer: null,
      paused: false,
    };
    const wrapper = spawnForCaller ? spawnForCaller(key, caller) : null;
    const baseArgs = nodeArgsForCaller ? nodeArgsForCaller(key, caller) : [];
    entry.host = createHostLink({
      hostScript,
      env: stateDirForCaller ? stateDirForCaller(key) : undefined,
      command: wrapper && wrapper.command ? wrapper.command : process.execPath,
      nodeArgs: wrapper && Array.isArray(wrapper.prefix) ? [...wrapper.prefix, ...baseArgs] : baseArgs,
      onExit() {
        // A late CDP response for the dead host must not reach the next host
        // (whose SDK restarts request ids from 1).
        if (entries.get(entry.key) === entry) dropPendingForCaller(entry.key);
        // Z10: pendingRounds values are { resolve, timer } objects, not bare
        // functions. Calling the object threw inside the exit handler and took
        // the whole bridge down when a remote script called process.exit().
        for (const [id, pending] of [...entry.pendingRounds.entries()]) {
          entry.pendingRounds.delete(id);
          if (pending && pending.timer) clearTimeout(pending.timer);
          if (entry.conn && !entry.conn.destroyed) writeJsonLine(entry.conn, { type: "done", code: 1 });
          if (audit) audit.record({ event: "round.end", caller: entry.currentCaller, round: id, code: 1, reason: "host-exit" });
          try {
            if (pending && typeof pending.resolve === "function") pending.resolve();
            else if (typeof pending === "function") pending();
          } catch (error) {
            process.stderr.write(`[bridge] round cleanup failed: ${(error && error.message) || error}\n`);
          }
        }
      },
      onMessage(msg) {
        if (entries.get(entry.key) !== entry) return;
        if (msg.type === "egoCall") {
          const hostPid = entry.host.pid;
          const roundId = msg.round;
          const sendResult = (payload) => {
            // C-2: a result for a dead/replaced host or an already-finished
            // round must be dropped, never used to respawn a host.
            if (entry.host.pid !== hostPid) return;
            if (roundId === undefined || !entry.pendingRounds.has(roundId)) return;
            entry.host.send(payload);
          };
          // 1.2.26: refuse side effects from a stale/dead round before running
          // handleEgoCall; the script gets an immediate EGO_ROUND_GONE result.
          if (entry.host.pid !== hostPid || roundId === undefined || !entry.pendingRounds.has(roundId)) {
            if (msg.callId !== null && msg.callId !== undefined && entry.host.pid === hostPid) {
              entry.host.send({
                type: "egoResult",
                callId: msg.callId,
                ok: false,
                message: "round is no longer active",
                code: "EGO_ROUND_GONE",
              });
            }
            try {
              if (audit) audit.record({ event: "egoCall.dropped", caller: entry.currentCaller, round: roundId, callId: msg.callId });
            } catch { /* ignore */ }
            return;
          }
          const ctx = {
            upload: entry.pendingRounds.get(roundId).upload,
            stage: entry.pendingRounds.get(roundId).stage,
            signal: entry.pendingRounds.get(roundId).controller.signal,
            sendToHost: sendResult,
            caller: entry.currentCaller,
          };
          Promise.resolve()
            .then(() => handleEgoCall({ method: msg.method, args: msg.args, spaceId: msg.spaceId }, ctx))
            .then((result) => {
              if (msg.callId !== null && msg.callId !== undefined) {
                sendResult({
                  type: "egoResult",
                  callId: msg.callId,
                  ...(result || { ok: false, message: "no result", code: "EGO_OPERATION_FAILED" }),
                });
              }
            })
            .catch((error) => {
              if (msg.callId !== null && msg.callId !== undefined) {
                sendResult({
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
          // C-1/C-9: only forward output that belongs to a round we are still
          // waiting on; a stale id (timed-out round, old host) must not leak
          // into the next round's connection.
          if (msg.id === undefined || !entry.pendingRounds.has(msg.id)) return;
          if (entry.conn && !entry.conn.destroyed) {
            // C-3: if the client socket is full, pause the host's stdout until
            // the socket drains instead of buffering unbounded output.
            const ok = writeJsonLine(entry.conn, { type: "out", stream: msg.stream, chunk: msg.chunk });
            if (ok === false && !entry.paused) {
              entry.paused = true;
              entry.host.pause();
              entry.conn.once("drain", () => {
                entry.paused = false;
                try { entry.host.resume(); } catch { /* host gone */ }
              });
            }
          }
          return;
        }
        if (msg.type === "done") {
          // M3a: only a done for a round we are actually waiting on counts.
          // A late done from an old host (unknown id) must not acknowledge the
          // new round or get forwarded to the current connection.
          const pending = entry.pendingRounds.get(msg.id);
          if (!pending) return;
          if (msg.releaseUpload && pending.upload) pending.stage.release();
          // The round is over; any still-pending forwarded CDP request from
          // this host was abandoned by the script (or timed out in the SDK).
          dropPendingForCaller(entry.key);
          if (entry.conn && !entry.conn.destroyed) {
            writeJsonLine(entry.conn, { type: "done", code: msg.code, ...(msg.failure ? { failure: msg.failure } : {}) });
          }
          entry.pendingRounds.delete(msg.id);
          if (audit) audit.record({ event: "round.end", caller: entry.currentCaller, round: msg.id, code: msg.code });
          clearTimeout(pending.timer);
          pending.resolve();
        }
      },
    });
    entries.set(key, entry);
    return entry;
  }

  function handleConnection(socket, mode = "local") {
    // M7: track every live socket so close() can tear down idle connections
    // (net.Server.close() otherwise waits for them forever).
    openSockets.add(socket);
    if (mode === "remote") remoteSockets.add(socket);
    socket.on("close", () => {
      openSockets.delete(socket);
      remoteSockets.delete(socket);
    });
    let peerState = mode === "remote" ? "remote" : authorizePeer ? "pending" : "trusted";
    const caller = { kind: mode, uid: null, tokenId: null, tokenName: null };
    let peerToken = "";
    let stage;
    createJsonLineReader(
      socket,
      (msg) => {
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
          peerToken = msg.token;
          caller.tokenId = identity.id;
          caller.tokenName = identity.name;
          caller.profileId = identity.profileId || "default";
          // Access type (how the caller reached the bridge): "mcp", "cli", "script"...
          caller.client = typeof msg.client === "string" && /^[a-z0-9_-]{1,20}$/i.test(msg.client) ? msg.client.toLowerCase() : "";
          writeJsonLine(socket, { type: "authed", name: identity.name, id: identity.id });
          return;
        }
        if (peerState === "pending") {
          if (msg.type !== "peer" || !Number.isInteger(msg.uid)) {
            writeJsonLine(socket, { type: "fatal", message: "missing peer credentials" });
            socket.end();
            return;
          }
          if (peerSecret && msg.secret !== peerSecret) {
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
          localOwners.set(socket, callerKey(caller));
          return;
        }
        if (msg.type === "auth" && mode === "remote") {
          // M4: re-validate the token on an already-trusted pooled connection
          // (the MCP server sends this before serving each HTTP request).
          // A connection may not switch identity mid-stream: the token must be
          // the exact one this connection authenticated with, and must still
          // map to the same token id.
          if (typeof msg.token !== "string" || !peerToken || msg.token !== peerToken) {
            writeJsonLine(socket, { type: "fatal", message: "connection token mismatch" });
            socket.end();
            return;
          }
          const identity = remote && remote.verifyToken ? remote.verifyToken(msg.token) : null;
          if (!identity || (caller.tokenId && identity.id !== caller.tokenId)) {
            writeJsonLine(socket, { type: "fatal", message: "invalid or revoked token" });
            socket.end();
            return;
          }
          caller.profileId = identity.profileId || "default";
          if (typeof msg.client === "string" && /^[a-z0-9_-]{1,20}$/i.test(msg.client)) caller.client = msg.client.toLowerCase();
          writeJsonLine(socket, { type: "authed", name: identity.name, id: identity.id });
          return;
        }
        if (msg.type === "stage" || msg.type === "stageChunk") {
          if (!staging || mode !== "local") return socket.destroy();
          stage ??= staging(socket, caller);
          void stage.receive(msg);
          return;
        }
        // This path accepts no code, arguments, space id or client-supplied identity.
        if ((msg.type === "spaces" || msg.type === "spacesLive") && mode === "local") {
          if (authorizePeer && !authorizePeer(caller.uid)) return socket.destroy();
          const liveOnly = msg.type === "spacesLive";
          void handleEgoCall({ method: "listTaskSpaces", args: [] }, { caller, cachedOnly: !liveOnly, liveOnly })
            .then(result => {
              if (socket.destroyed || (authorizePeer && !authorizePeer(caller.uid))) return socket.destroy();
              writeJsonLine(socket, { type: "spaces", ...result });
            })
            .catch(() => socket.destroy());
          return;
        }
        if (msg.type === "ping") {
          writeJsonLine(socket, { type: "pong" });
          return;
        }
        if (msg.type === "gateway") {
          // Local CLI management calls (token list/create/revoke) are proxied to
          // the gateway HTTP handler. Only root on the packaged peer socket
          // may use this path; the admin header is set here, never taken from
          // the client, so a remote token cannot manage tokens.
          if (caller.kind !== "local" || (authorizePeer && caller.uid !== 0) || !gatewayRequest) {
            writeJsonLine(socket, {
              type: "gatewayResult",
              id: msg.id,
              status: 403,
              body: { error: "management requires root or the fnOS administrator panel" },
            });
            return;
          }
          Promise.resolve()
            .then(() =>
              gatewayRequest({
                method: msg.method,
                path: msg.path,
                body: msg.body,
                headers: { "x-trim-isadmin": "1", "x-trim-userid": String(caller.uid ?? process.getuid?.() ?? 0) },
              }),
            )
            .then((result) => {
              writeJsonLine(socket, { type: "gatewayResult", id: msg.id, status: result.status, body: result.body });
            })
            .catch((error) => {
              writeJsonLine(socket, {
                type: "gatewayResult",
                id: msg.id,
                status: 500,
                body: { error: String((error && error.message) || error) },
              });
            });
          return;
        }
        if (msg.type === "run") {
          if (mode === "remote" && remote && remote.verifyToken && peerToken) {
            const still = remote.verifyToken(peerToken);
            if (!still || still.id !== caller.tokenId) {
              writeJsonLine(socket, { type: "fatal", message: "invalid or revoked token" });
              socket.end();
              return;
            }
            caller.profileId = still.profileId || caller.profileId;
          }
          const queuedCaller = { ...caller };
          const entry = getEntry(queuedCaller);
          entry.chain = entry.chain
            .then(() => {
              const dispatch = (awake = false) =>
                new Promise((resolve, reject) => {
                  // M3c: a queued round whose client already went away must
                  // not start (or spawn a host) at all.
                  if (socket.destroyed || socket.writableEnded || shuttingDown) {
                    resolve();
                    return;
                  }
                  // A token may have been revoked or rebound while waiting behind another round.
                  if (mode === "remote") {
                    const identity = remote.verifyToken(peerToken);
                    if (!identity || identity.id !== queuedCaller.tokenId ||
                        (identity.profileId || "default") !== queuedCaller.profileId) {
                      writeJsonLine(socket, { type: "fatal", message: "invalid or revoked token" });
                      socket.end();
                      resolve();
                      return;
                    }
                  }
                  if (mode === "local" && authorizePeer && !authorizePeer(queuedCaller.uid)) {
                    writeJsonLine(socket, { type: "fatal", message: "local authorization revoked" });
                    socket.end();
                    resolve();
                    return;
                  }
                  if (idle && !awake) {
                    idle.round(callerKey(queuedCaller), queuedCaller.profileId, () => dispatch(true)).then(resolve, reject);
                    return;
                  }
                  const upload = stage?.take();
                  if (stage && !upload) {
                    writeJsonLine(socket, { type: "fatal", message: "incomplete or expired local upload" });
                    resolve();
                    return;
                  }
                  cancelHostIdle(entry);
                  entry.paused = false;
                  try { entry.host.resume(); } catch { /* ignore */ }
                  entry.conn = socket;
                  entry.currentCaller = queuedCaller;
                  const id = ++roundSeq;
                  let settled = false;
                  let onClose = null;
                  const pending = { upload, stage, resolve: null, timer: null, controller: new AbortController() };
                  const finish = () => {
                    if (settled) return;
                    settled = true;
                    pending.controller.abort();
                    if (pending.timer) clearTimeout(pending.timer);
                    if (onClose) socket.removeListener("close", onClose);
                    if (entry.pendingRounds.get(id) === pending) entry.pendingRounds.delete(id);
                    if (entry.conn === socket) entry.conn = null;
                    // C-3: a paused host must always be resumed when the round
                    // ends, otherwise a reused hot host hangs forever.
                    entry.paused = false;
                    try { entry.host.resume(); } catch { /* ignore */ }
                    if (entry.pendingRounds.size === 0) scheduleHostIdle(entry);
                    resolve();
                  };
                  pending.resolve = finish;
                  const failRound = (error) => {
                    const message = String((error && error.message) || error);
                    process.stderr.write(`[bridge] round failed: ${message}\n`);
                    try {
                      if (audit) audit.record({ event: "round.error", caller: entry.currentCaller, round: id, error: message });
                    } catch { /* ignore */ }
                    try {
                      if (socket && !socket.destroyed) {
                        writeJsonLine(socket, { type: "out", stream: "stderr", chunk: `round failed: ${message}\n` });
                        writeJsonLine(socket, { type: "done", code: 1, failure: { message, errorCode: "EGO_OPERATION_FAILED" } });
                      }
                    } catch { /* ignore */ }
                    finish();
                  };
                  try {
                    if (audit) audit.record({ event: "round.start", caller: entry.currentCaller, round: id });
                    // Flush takeover notices that arrived while this caller had no
                    // active round (e.g. between MCP tool calls).
                    const stashed = pendingNoticesByCaller.get(entry.key);
                    if (stashed && stashed.length) {
                      entry.pendingNotices.push(...stashed.splice(0));
                      pendingNoticesByCaller.delete(entry.key);
                    }
                    if (entry.pendingNotices && entry.pendingNotices.length) {
                      for (const notice of entry.pendingNotices.splice(0)) {
                        if (!socket.destroyed) writeJsonLine(socket, { type: "out", stream: "stderr", chunk: notice });
                      }
                    }
                    if (roundTimeoutMs > 0) {
                      pending.timer = setTimeout(() => {
                        if (settled) return;
                        if (audit) audit.record({ event: "round.timeout", caller: entry.currentCaller, round: id });
                        try { entry.host.kill(); } catch { /* ignore */ }
                        dropPendingForCaller(entry.key);
                        if (socket && !socket.destroyed) {
                          writeJsonLine(socket, { type: "out", stream: "stderr", chunk: `round timed out after ${roundTimeoutMs}ms\n` });
                          writeJsonLine(socket, {
                            type: "done",
                            code: 1,
                            failure: { message: `round timed out after ${roundTimeoutMs}ms`, errorCode: "FNAB_ROUND_TIMEOUT" },
                          });
                        }
                        finish();
                      }, roundTimeoutMs);
                      pending.timer.unref?.();
                    }
                    entry.pendingRounds.set(id, pending);
                    onClose = () => {
                      if (entry.pendingRounds.has(id)) {
                        entry.host.kill();
                        dropPendingForCaller(entry.key);
                        if (audit) audit.record({ event: "round.end", caller: entry.currentCaller, round: id, code: 1, reason: "client-disconnect" });
                        entry.pendingRounds.delete(id);
                        finish();
                      }
                    };
                    socket.once("close", onClose);
                    // S-H3: remote callers may never pick a host SDK path;
                    // only the local CLI (trusted) can override it.
                    entry.host.send({
                      type: "round",
                      id,
                      sdkPath: caller.kind === "remote" || (authorizePeer && queuedCaller.uid !== 0) ? null : typeof msg.sdkPath === "string" ? msg.sdkPath : null,
                      script: msg.script,
                      caller: queuedCaller,
                      files: filePolicy ? { ...filePolicy(queuedCaller), upload } : null,
                    });
                  } catch (error) {
                    failRound(error);
                  }
                });
              return dispatch();
            })
            .catch((error) => {
              // D2: a rejection must never poison this caller's queue.
              const message = String((error && error.message) || error);
              process.stderr.write(`[bridge] round chain error: ${message}\n`);
              try {
                if (audit) audit.record({ event: "round.error", caller: entry.currentCaller, error: message });
              } catch { /* ignore */ }
              try {
                if (socket && !socket.destroyed) {
                  writeJsonLine(socket, { type: "out", stream: "stderr", chunk: `round failed: ${message}\n` });
                  writeJsonLine(socket, { type: "done", code: 1, failure: { message, errorCode: "EGO_OPERATION_FAILED" } });
                }
              } catch { /* ignore */ }
              if (entry.conn === socket) entry.conn = null;
            });
        }
      },
      (line) => {
        // invalid JSON line: ignore (must not crash)
      },
    );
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
    async listenRemote({ port, host = "127.0.0.1" } = {}) {
      if (!port) return null;
      remoteServer = net.createServer((socket) => handleConnection(socket, "remote"));
      await new Promise((resolve, reject) => {
        remoteServer.once("error", reject);
        remoteServer.listen(port, host, () => {
          remoteServer.removeListener("error", reject);
          remotePort = remoteServer.address().port;
          remoteHost = host;
          resolve();
        });
      });
      return { port: remotePort, host };
    },
    // D6: switch the remote listener between loopback-only and LAN without a
    // package restart (设置 → 安全「允许局域网远程接入」).
    rebindRemote({ host } = {}) {
      const next = rebindChain.then(async () => {
        if (shuttingDown || !remoteServer || !remotePort) return null;
        const port = remotePort;
        const oldHost = remoteHost;
        const old = remoteServer;
        remoteServer = null;
        // net.Server.close waits for every client, including idle pooled sockets.
        const closed = new Promise((resolve) => old.close(resolve));
        for (const socket of remoteSockets) socket.destroy();
        await closed;
        if (shuttingDown) return null;
        try {
          return await this.listenRemote({ port, host });
        } catch (error) {
          // R3: roll back to the previous binding so the remote port is not lost.
          try {
            await this.listenRemote({ port, host: oldHost || "127.0.0.1" });
          } catch {
            // best effort
          }
          throw error;
        }
      });
      rebindChain = next.catch(() => {});
      return next;
    },
    remoteAddress() {
      return remotePort ? { port: remotePort, host: remoteHost } : null;
    },
    async close() {
      shuttingDown = true;
      await rebindChain;
      for (const entry of entries.values()) {
        cancelHostIdle(entry);
        for (const pending of entry.pendingRounds.values()) pending.controller.abort();
        entry.host.kill();
        if (entry.conn) entry.conn.destroy();
      }
      entries.clear();
      // M7: destroy every open connection so closing never hangs on an idle
      // socket (net.Server has no per-server closeAllConnections guarantee).
      for (const socket of openSockets) {
        try { socket.destroy(); } catch { /* ignore */ }
      }
      openSockets.clear();
      if (remoteServer) {
        const closing = remoteServer;
        remoteServer = null;
        try { closing.closeAllConnections?.(); } catch { /* ignore */ }
        await new Promise((resolve) => closing.close(() => resolve()));
      }
      if (server) {
        try { server.closeAllConnections?.(); } catch { /* ignore */ }
        await new Promise((resolve) => server.close(() => resolve()));
      }
      await staging?.stop();
      await rm(socketPath, { force: true });
    },
    sendToHost(msg) {
      // legacy hook: route to the first entry if any
      const first = entries.values().next().value;
      return first ? first.host.send(msg) : false;
    },
    forgetCaller(key) {
      if (!key) return;
      pendingNoticesByCaller.delete(key);
      for (const socket of openSockets) if (localOwners.get(socket) === key) socket.destroy();
      const entry = entries.get(key);
      if (!entry) return;
      // Revocation can race an active round. End it before its next call can
      // recreate a space; queued rounds still revalidate at dispatch.
      entry.conn?.destroy();
      for (const pending of entry.pendingRounds.values()) pending.resolve();
      cancelHostIdle(entry);
      entry.host.kill();
      entries.delete(key);
      dropPendingForCaller(key);
    },
    localAgents() {
      return [...entries].flatMap(([key, entry]) => {
        if (key !== "dev" && !key.startsWith("uid:")) return [];
        const uid = key === "dev" ? null : Number(key.slice(4));
        if (authorizePeer && !authorizePeer(uid)) return [];
        return [{ key, uid, active: !!entry.conn && !entry.conn.destroyed, warm: true }];
      });
    },
    notifyControl(space, control, reason, overrideKey = null) {
      // Push a takeover notice to the caller currently connected for this space
      // so a running remote script sees it immediately instead of only when its
      // next browser call fails with EGO_TASK_SPACE_USER_IN_CONTROL.
      const targetKey = overrideKey || (space && space.caller) || null;
      const targets = targetKey
        ? [entries.get(targetKey)]
        : [...entries.values()];
      const name = space && space.name ? `"${space.name}"` : "space";
      const id = space && space.id !== undefined ? ` (id ${space.id})` : "";
      const text =
        reason === "paused"
          ? `[fn-agent-browser] ${name}${id}: user paused control (paused). Browser operations will fail with EGO_TASK_SPACE_USER_IN_CONTROL until resumed.\n`
          : reason === "delegated"
            ? `[fn-agent-browser] ${name}${id}: user delegated this space to you. Use listTaskSpaces() / claimTaskSpace(${space?.id}) / useTaskSpace(${space?.id}) to continue from the current page and login state.\n`
            : reason === "reassigned"
              ? `[fn-agent-browser] ${name}${id}: control was reassigned to another caller; stop operating on this space.\n`
              : control === "user"
                ? `[fn-agent-browser] ${name}${id}: user took control (${reason || "manual_takeover"}). Browser operations will fail with EGO_TASK_SPACE_USER_IN_CONTROL until control is handed back.\n`
                : `[fn-agent-browser] ${name}${id}: control handed back to the agent.\n`;
      let sent = 0;
      for (const entry of targets) {
        if (!entry) {
          if (targetKey && !targetKey.startsWith("browser:")) stashNotice(targetKey, text);
          continue;
        }
        if (entry.conn && !entry.conn.destroyed) {
          writeJsonLine(entry.conn, { type: "out", stream: "stderr", chunk: text });
          sent += 1;
        } else {
          // No active round: keep the notice for the next round (MCP tool
          // calls and other one-shot callers are idle between rounds).
          if (!Array.isArray(entry.pendingNotices)) entry.pendingNotices = [];
          entry.pendingNotices.push(text);
          if (entry.pendingNotices.length > 20) entry.pendingNotices.shift();
          sent += 1;
        }
      }
      return sent;
    },
  };
}
