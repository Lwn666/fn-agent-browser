import test from "node:test";
import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { createJsonLineReader, writeJsonLine } from "../src/shared/ndjson.mjs";
import {
  fnbHome,
  socketPath,
  stateFile,
  pidFile,
  chromeProfileDir,
} from "../src/shared/paths.mjs";

test("ndjson reader handles split lines, multiple lines per chunk, and blank lines", async () => {
  const seen = [];
  const s = new Readable({ read() {} });
  createJsonLineReader(s, (m) => seen.push(m));
  const ended = new Promise((resolve) => s.on("end", resolve));
  s.push('{"a":1}\n{"b"');
  s.push(':2}\n\n{"c":3}\n');
  s.push(null);
  await ended;
  assert.deepEqual(seen, [{ a: 1 }, { b: 2 }, { c: 3 }]);
});

test("writeJsonLine writes one JSON object plus newline", () => {
  let out = "";
  const w = new Writable({
    write(c, _e, cb) {
      out += c;
      cb();
    },
  });
  writeJsonLine(w, { x: 1 });
  writeJsonLine(w, { y: "z" });
  assert.equal(out, '{"x":1}\n{"y":"z"}\n');
});

test("paths honour FNAB_HOME and FNAB_SOCKET", () => {
  const prevHome = process.env.FNAB_HOME;
  const prevSock = process.env.FNAB_SOCKET;
  try {
    process.env.FNAB_HOME = "/tmp/fnb-home";
    delete process.env.FNAB_SOCKET;
    assert.equal(fnbHome(), "/tmp/fnb-home");
    assert.equal(socketPath(), "/tmp/fnb-home/bridge.sock");
    assert.equal(stateFile(), "/tmp/fnb-home/state.json");
    assert.equal(pidFile(), "/tmp/fnb-home/bridge.pid");
    assert.equal(chromeProfileDir(), "/tmp/fnb-home/chrome-profile");
    process.env.FNAB_SOCKET = "/tmp/other.sock";
    assert.equal(socketPath(), "/tmp/other.sock");
  } finally {
    if (prevHome === undefined) delete process.env.FNAB_HOME;
    else process.env.FNAB_HOME = prevHome;
    if (prevSock === undefined) delete process.env.FNAB_SOCKET;
    else process.env.FNAB_SOCKET = prevSock;
  }
});
