import path from "node:path";
import { lstat, mkdir, mkdtemp, open, readdir, rm } from "node:fs/promises";
import { writeJsonLine } from "../shared/ndjson.mjs";

// Outside every script's writable roots. Chromium may still read a selected
// File after the script exits, so release dispatched files on a bounded lease.
export async function createStaging(root, allowed) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stat = await lstat(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077))
    throw new Error("unsafe CLI staging directory");
  for (const name of await readdir(root)) {
    if (/^file-[a-zA-Z0-9]{6}$/.test(name)) await rm(path.join(root, name), { recursive: true, force: true });
  }
  const active = new Map();
  staging.revoke = uid => Promise.all([...(active.get(uid) || [])].map(cancel => cancel()));
  staging.policyChanged = () => Promise.all([...active.keys()].filter(uid => !allowed(uid)).map(staging.revoke));
  staging.stop = () => Promise.all([...active.keys()].map(staging.revoke));
  return staging;

  function staging(socket, caller) {
    let dir, file, handle, size, timer;
    let bytes = 0, busy = false, closed = false, dispatched = false, selected = 0;
    let cleaning = false;
    const cleanup = async () => {
      if (cleaning) return;
      cleaning = true;
      clearTimeout(timer);
      try {
        await handle?.close();
        if (dir) await rm(dir, { recursive: true, force: true });
      } catch (error) {
        process.stderr.write(`[stage] cleanup failed: ${error.code}\n`);
      } finally {
        const slots = active.get(caller.uid);
        slots?.delete(cancel);
        if (!slots?.size) active.delete(caller.uid);
      }
    };
    const cancel = () => {
      closed = true;
      if (!dispatched) socket.destroy();
      if (!busy) return cleanup();
      // An in-flight open/write owns the handle until its finally block.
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
        timer = setTimeout(cleanup, 30 * 60_000).unref();
        return file;
      },
      async receive(msg) {
        if (closed || busy || dispatched || caller.kind !== "local" || !allowed(caller.uid))
          return fail("local upload unavailable: check authorization and 设置 → 安全 → 文件上传");
        busy = true;
        try {
          clearTimeout(timer);
          timer = setTimeout(() => fail("upload staging timed out"), 60_000).unref();
          if (msg.type === "stage" && !dir) {
            const slots = active.get(caller.uid) || new Set();
            if (slots.size >= 4) throw new Error("upload staging slot busy");
            if (typeof msg.name !== "string" || !msg.name || /[\\/\x00-\x1f]/.test(msg.name) ||
                [".",".."].includes(msg.name) || !Number.isSafeInteger(msg.size) || msg.size < 0 ||
                msg.size > 512 * 1024 ** 2) throw new Error("invalid upload name or size (maximum 512 MiB)");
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
          }
          if (!closed) writeJsonLine(socket, { type: "staged", bytes });
        } catch (error) {
          fail(error.code || error.message);
        } finally {
          busy = false;
          if (closed) void cleanup();
        }
      },
    };
  }
}
