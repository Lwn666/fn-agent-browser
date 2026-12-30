import { constants } from "node:fs";
import path from "node:path";
import { lstat, mkdir, mkdtemp, open, readlink, readdir, rm } from "node:fs/promises";
import { writeJsonLine } from "../shared/ndjson.mjs";

// I-A5: when the staging directory cannot be trusted/created, the bridge
// still starts with uploads disabled instead of dying wholesale. snapshot
// and receive explain the outage and point at the recovery steps;
// revoke/policyChanged/stop are no-ops so shutdown paths stay simple.
export function createDisabledStaging(reason) {
  const detail = String((reason && reason.message) || reason || "staging directory unavailable");
  const message = `upload unavailable: CLI staging failed to initialize (${detail}); see docs/QA.md for recovery steps, then restart the app`;
  function staging(socket) {
    return {
      selected() {},
      confirm() {},
      release() {},
      take() { return null; },
      async receive() {
        try {
          if (socket && !socket.destroyed) socket.end(JSON.stringify({ type: "fatal", message }) + "\n");
        } catch { /* socket already gone */ }
      },
    };
  }
  staging.snapshot = async () => { throw new Error(message); };
  staging.revoke = async () => {};
  staging.policyChanged = async () => {};
  staging.stop = async () => {};
  staging.disabled = true;
  return staging;
}

// Outside every script's writable roots. Chromium may still read a selected
// File after the script exits, so release dispatched files on a bounded lease.
export async function createStaging(root, allowed, {
  maxBytes = 2 * 1024 ** 3, idleMs = 60_000, receiveMs = 60 * 60_000,
  queueMs = 30 * 60_000, leaseMs = 30 * 60_000,
} = {}) {
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077))
      throw new Error("unsafe CLI staging directory");
    for (const name of await readdir(root)) {
      if (/^file-[a-zA-Z0-9]{6}$/.test(name)) await rm(path.join(root, name), { recursive: true, force: true });
    }
  } catch (error) {
    // Point at the recovery steps (stop, verify ownership/0700, quarantine
    // the bad directory, restart) instead of a bare errno.
    throw Object.assign(
      new Error(`CLI staging unavailable: ${(error && error.message) || error}; see docs/QA.md for recovery steps`),
      { code: error && error.code, cause: error },
    );
  }
  const active = new Map();
  let stopped = false;
  let reserved = 0, count = 0;
  const usage = new Map();
  function reserve(key, size, snapshot = false) {
    const user = usage.get(key) || { bytes: 0, copies: 0, cli: 0, copyBytes: 0 };
    if (!snapshot && user.cli >= 4) throw new Error("upload staging slot busy");
    // Reserve room for other callers and leave a CLI allowance even at the snapshot limit.
    if (user.bytes + size > 1024 ** 3 ||
        (snapshot && (user.copies >= 24 || user.copyBytes + size > 768 * 1024 ** 2)))
      throw new Error("upload staging caller capacity exhausted");
    if (count >= 64 || size > maxBytes - reserved) throw new Error("upload staging capacity exhausted");
    reserved += size;
    count++;
    usage.set(key, user);
    function account(delta) {
      user.bytes += delta * size;
      if (snapshot) {
        user.copies += delta;
        user.copyBytes += delta * size;
      } else user.cli += delta;
    }
    account(1);
    return () => {
      reserved -= size;
      count--;
      account(-1);
      if (!user.cli && !user.copies) usage.delete(key);
    };
  }

  // Open once, verify the descriptor against the permitted physical path,
  // then copy only the reserved bytes. Chrome never sees the mutable source.
  staging.snapshot = async (source, { expected, stat }, key, signal) => {
    if (stopped) throw new Error("upload unavailable: staging stopped");
    if (!allowed(key)) throw new Error("upload unavailable");
    const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let release, dir, timer, cancelled = false, copying = true, cleanup;
    const done = Promise.withResolvers();
    const cancel = async () => {
      cancelled = true;
      if (copying) await done.promise;
      if (cleanup) return cleanup;
      // A failed cleanup must stay retryable: do not cache the rejection,
      // keep the active registration, and release the quota only after the
      // directory is actually gone.
      cleanup = (async () => {
        clearTimeout(timer);
        if (dir) await rm(dir, { recursive: true, force: true });
        release?.();
        release = undefined;
        const slots = active.get(key);
        slots?.delete(cancel);
        if (!slots?.size) active.delete(key);
      })();
      try {
        await cleanup;
      } catch (error) {
        cleanup = null;
        throw error;
      }
    };
    try {
      const before = await input.stat({ bigint: true });
      if (before.dev !== stat.dev || before.ino !== stat.ino || before.ctimeNs !== stat.ctimeNs ||
          !before.isFile() || before.nlink !== 1n || before.size > 512n * 1024n ** 2n ||
          await readlink("/proc/self/fd/" + input.fd) !== expected) throw new Error("invalid upload source");
      const size = Number(before.size);
      signal?.throwIfAborted();
      if (!allowed(key)) throw new Error("upload unavailable");
      // Rechecked synchronously with registration below: a stop() that ran
      // while the source was being verified must not gain a new lease.
      if (stopped) throw new Error("upload unavailable: staging stopped");
      release = reserve(key, size, true);
      const slots = active.get(key) || new Set();
      slots.add(cancel);
      active.set(key, slots);
      dir = await mkdtemp(path.join(root, "file-"));
      const file = path.join(dir, path.basename(source));
      const output = await open(file, "wx", 0o600);
      try {
        const buf = Buffer.alloc(256 * 1024);
        for (let left = size; left > 0;) {
          signal?.throwIfAborted();
          if (cancelled) throw new Error("upload cancelled");
          const { bytesRead } = await input.read(buf, 0, Math.min(buf.length, left));
          if (!bytesRead) throw new Error("upload source truncated");
          await output.writeFile(buf.subarray(0, bytesRead));
          left -= bytesRead;
        }
      } finally { await output.close(); }
      const after = await input.stat({ bigint: true });
      if (cancelled || before.ctimeNs !== after.ctimeNs || after.nlink !== 1n)
        throw new Error("upload source changed");
      timer = setTimeout(() => cancel().catch(console.error), leaseMs).unref();
      return { file, cancel };
    } catch (error) {
      copying = false;
      // Keep the original error; a failed cleanup stays registered so a
      // later revoke/stop can retry it.
      await cancel().catch(() => {});
      throw error;
    } finally { copying = false; done.resolve(); await input.close(); }
  };
  staging.revoke = async uid => {
    const results = await Promise.all([...(active.get(uid) || [])].map(cancel => cancel()));
    if (results.includes(false)) throw new Error("upload cleanup incomplete");
  };
  staging.policyChanged = () => Promise.all([...active.keys()].filter(uid => !allowed(uid)).map(staging.revoke));
  staging.stop = async () => {
    stopped = true;
    await Promise.all([...active.keys()].map(staging.revoke));
  };
  return staging;

  function staging(socket, caller) {
    let dir, file, handle, size, timer, deadline, release;
    let bytes = 0, busy = false, closed = false, dispatched = false, selected = 0;
    let cleaning, received;
    const cleanup = () => {
      if (cleaning) return cleaning;
      // A failed cleanup must stay retryable: do not cache the failure,
      // keep the active registration, and release the quota only after the
      // directory is actually gone.
      cleaning = (async () => {
        clearTimeout(timer);
        clearTimeout(deadline);
        try {
          try { await handle?.close(); } finally {
            if (dir) await rm(dir, { recursive: true, force: true });
          }
        } catch (error) {
          process.stderr.write(`[stage] cleanup failed: ${error.code}\n`);
          cleaning = null;
          return false;
        }
        release?.();
        release = undefined;
        const slots = active.get(caller.uid);
        slots?.delete(cancel);
        if (!slots?.size) active.delete(caller.uid);
        return true;
      })();
      return cleaning;
    };
    const cancel = async () => {
      closed = true;
      if (!dispatched) socket.destroy();
      if (busy) await received.promise;
      return cleanup();
    };
    const close = () => {
      if (closed) return;
      closed = true;
      if (!busy && !selected) void cleanup();
    };
    socket.once("close", close);
    function fail(message) {
      close();
      if (!socket.destroyed) socket.end(JSON.stringify({ type: "fatal", message }) + "\n");
    }
    return {
      selected() { selected++; },
      confirm(ok) {
        if (!ok) selected--;
        if (!closed) writeJsonLine(socket, {
          type: "out", stream: "stderr",
          chunk: ok ? "[upload] browser selected file; site upload and parsing unconfirmed\n"
            : "[upload] browser rejected selection; check site before retrying\n",
        });
      },
      release() { void cancel(); },
      take() {
        if (closed || busy || dispatched || !file || handle || !allowed(caller.uid)) return null;
        dispatched = true;
        clearTimeout(timer);
        timer = setTimeout(cleanup, leaseMs).unref();
        return file;
      },
      async receive(msg) {
        if (stopped)
          return fail("local upload unavailable: staging stopped");
        if (closed || busy || dispatched || caller.kind !== "local" || !allowed(caller.uid))
          return fail("local upload unavailable: check authorization and 设置 → 安全 → 文件上传");
        busy = true;
        received = Promise.withResolvers();
        try {
          clearTimeout(timer);
          timer = setTimeout(() => fail("upload staging timed out"), idleMs).unref();
          if (msg.type === "stage" && !dir) {
            const slots = active.get(caller.uid) || new Set();
            if (typeof msg.name !== "string" || !msg.name || /[\\/\x00-\x1f]/.test(msg.name) ||
                [".",".."].includes(msg.name) || !Number.isSafeInteger(msg.size) || msg.size < 0 ||
                msg.size > 512 * 1024 ** 2) throw new Error("invalid upload name or size (maximum 512 MiB)");
            release = reserve(caller.uid, msg.size);
            deadline = setTimeout(() => fail("upload receive deadline exceeded"), receiveMs).unref();
            slots.add(cancel);
            active.set(caller.uid, slots);
            size = msg.size;
            dir = await mkdtemp(path.join(root, "file-"));
            file = path.join(dir, msg.name);
            handle = await open(file, "wx", 0o600);
          } else if (msg.type === "stageChunk" && handle && typeof msg.data === "string" && msg.data.length <= 350000) {
            const chunk = Buffer.from(msg.data, "base64");
            if (!chunk.length || bytes + chunk.length > size) throw new Error("invalid upload length");
            await handle.writeFile(chunk);
            bytes += chunk.length;
          } else throw new Error("invalid staging sequence");
          if (bytes === size) {
            await handle.close();
            handle = null;
            clearTimeout(timer);
            clearTimeout(deadline);
            timer = setTimeout(() => fail("upload queue lease expired"), queueMs).unref();
          }
          if (!closed) writeJsonLine(socket, { type: "staged", bytes });
        } catch (error) {
          fail(error.code || error.message);
        } finally {
          busy = false;
          received.resolve();
          if (closed) void cleanup();
        }
      },
    };
  }
}
