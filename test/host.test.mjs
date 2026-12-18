import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJsonLineReader, writeJsonLine } from "../src/shared/ndjson.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hostScript = path.join(root, "src/host/main.mjs");
const sdkPath = path.join(root, "vendor/ego-sdk/index.js");

function startHost(onEgoCall) {
  const proc = spawn(process.execPath, [hostScript], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const frames = [];
  const waiters = [];
  let stderr = "";
  proc.stderr.on("data", (c) => {
    stderr += c;
  });
  proc.on("exit", (code, signal) => {
    for (const w of waiters.splice(0)) {
      w.reject(new Error(`host exited (code=${code}, signal=${signal}); stderr=${stderr}`));
    }
  });
  createJsonLineReader(proc.stdout, (m) => {
    frames.push(m);
    if (m.type === "egoCall" && onEgoCall) {
      const result = onEgoCall(m);
      if (result) {
        writeJsonLine(proc.stdin, { type: "egoResult", callId: m.callId, ...result });
      }
    }
    for (const w of [...waiters]) {
      if (w.pred(m)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(m);
      }
    }
  });
  return {
    frames,
    get stderr() {
      return stderr;
    },
    send(obj) {
      writeJsonLine(proc.stdin, obj);
    },
    waitFor(pred, ms = 20000) {
      return new Promise((resolve, reject) => {
        const existing = frames.find(pred);
        if (existing) return resolve(existing);
        const timer = setTimeout(() => reject(new Error(`timeout; stderr=${stderr}`)), ms);
        waiters.push({
          pred,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
      });
    },
    kill() {
      proc.kill("SIGKILL");
    },
  };
}

let nextId = 1;
async function runRound(host, script) {
  const id = nextId++;
  host.send({ type: "round", id, sdkPath, script });
  const done = await host.waitFor((m) => m.type === "done" && m.id === id, 30000);
  const out = host.frames
    .filter((m) => m.type === "out" && m.id === id)
    .map((m) => `${m.stream}:${m.chunk}`)
    .join("");
  return { code: done.code, out };
}

const defaultEgo = (m) => {
  if (m.method === "listTaskSpaces") return { ok: true, value: { taskSpaces: [] } };
  if (m.method === "listProfiles") {
    return { ok: true, value: { profiles: [{ id: "default", name: "Default", isDefault: true }] } };
  }
  if (m.method === "listTabs") {
    return { ok: false, message: "Task space not selected", code: "EGO_TASK_SPACE_NOT_SELECTED" };
  }
  return undefined;
};

test("round runs a script and reports stdout and exit 0", async () => {
  const host = startHost(defaultEgo);
  try {
    const r = await runRound(host, "console.log(1 + 1)");
    assert.equal(r.code, 0);
    assert.match(r.out, /2/);
  } finally {
    host.kill();
  }
});

test("a throwing script reports exit 1 and the error text", async () => {
  const host = startHost(defaultEgo);
  try {
    const r = await runRound(host, 'throw new Error("boom")');
    assert.equal(r.code, 1);
    assert.match(r.out, /boom/);
  } finally {
    host.kill();
  }
});

test("the SDK helpers are injected into the script scope", async () => {
  const host = startHost(defaultEgo);
  try {
    const r = await runRound(
      host,
      "console.log(typeof listTabs, typeof snapshotText, typeof useTaskSpace)",
    );
    assert.equal(r.code, 0);
    assert.match(r.out, /function function function/);
  } finally {
    host.kill();
  }
});

test("an ego error result surfaces as an error with error_code", async () => {
  const host = startHost((m) => {
    if (m.method === "listTabs") {
      return { ok: false, message: "Task space not selected", code: "EGO_TASK_SPACE_NOT_SELECTED" };
    }
    return defaultEgo(m);
  });
  try {
    const r = await runRound(
      host,
      'try { await listTabs(); } catch (e) { console.log("CODE=" + e.error_code); }',
    );
    assert.equal(r.code, 0);
    assert.match(r.out, /CODE=EGO_TASK_SPACE_NOT_SELECTED/);
  } finally {
    host.kill();
  }
});

test("task space selection does not carry over to the next round", async () => {
  const calls = [];
  const host = startHost((m) => {
    calls.push(m);
    return defaultEgo(m);
  });
  try {
    const a = await runRound(host, 'globalThis.ego.useTaskSpace(5); console.log("A")');
    assert.equal(a.code, 0);
    const b = await runRound(host, "try { await listTabs(); } catch (e) {}");
    assert.equal(b.code, 0);
    const listTabsCall = calls.filter((m) => m.method === "listTabs").at(-1);
    assert.ok(listTabsCall, "listTabs was called");
    assert.equal(listTabsCall.spaceId, null);
  } finally {
    host.kill();
  }
});

test("console output streams before the round finishes", async () => {
  const host = startHost(defaultEgo);
  try {
    const id = nextId++;
    host.send({
      type: "round",
      id,
      sdkPath,
      script: 'console.log("early"); await new Promise((r) => setTimeout(r, 800)); console.log("late");',
    });
    await host.waitFor((m) => m.type === "out" && m.id === id && /early/.test(m.chunk), 8000);
    const doneYet = host.frames.some((m) => m.type === "done" && m.id === id);
    assert.equal(doneYet, false, "early output must arrive before the round ends");
    const done = await host.waitFor((m) => m.type === "done" && m.id === id, 10000);
    assert.equal(done.code, 0);
    const all = host.frames.filter((m) => m.type === "out" && m.id === id).map((m) => m.chunk).join("");
    assert.match(all, /late/);
  } finally {
    host.kill();
  }
});
