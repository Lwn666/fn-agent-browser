import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

test("G6: --json emits one structured result document", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const env = { FNAB_HOME: home };

  const ok = await runCli(["nodejs", "--sdk-path", SDK_PATH, "--json", "-e", 'console.log("hello"); console.warn("careful"); console.error("note")'], { env });
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  const doc = JSON.parse(ok.stdout.trim());
  assert.equal(doc.ok, true);
  assert.equal(doc.code, 0);
  assert.equal(doc.mode, "local");
  assert.match(doc.stdout, /hello/);
  // R2: console.warn / console.error lines go to stderr, never into the JSON stdout field.
  assert.doesNotMatch(doc.stdout, /careful|note/);
  assert.match(doc.stderr, /\[warn\] careful/);
  assert.match(doc.stderr, /\[error\] note/);
  assert.equal(typeof doc.durationMs, "number");

  const bad = await runCli(
    ["nodejs", "--sdk-path", SDK_PATH, "--json", "-e", 'try { await taskSpace("x").page("p1").evaluate(() => 1) } catch (e) { console.log("CAUGHT=" + e.error_code) }'],
    { env },
  );
  assert.equal(bad.status, 0, bad.stderr + bad.stdout);
  const doc2 = JSON.parse(bad.stdout.trim());
  assert.equal(doc2.ok, true);
  assert.match(doc2.stdout, /CAUGHT=/);

  const thrown = await runCli(
    ["nodejs", "--sdk-path", SDK_PATH, "--json", "-e", 'throw Object.assign(new Error("boom"), { error_code: "EGO_TEST_CODE" })'],
    { env },
  );
  assert.equal(thrown.status, 1);
  const doc3 = JSON.parse(thrown.stdout.trim());
  assert.equal(doc3.ok, false);
  assert.equal(doc3.code, 1);
  assert.equal(doc3.errorCode, "EGO_TEST_CODE");
  assert.match(doc3.error, /boom/);
});

test("R1: --json emits one JSON document for pre-connection failures too", async (t) => {
  const home = await makeHome();
  const gatewayPort = await freePort();
  const remotePort = await freePort();
  const env = { FNAB_HOME: home, FNAB_TOKEN: "", FNAB_REMOTE: "" };
  t.after(() => stopBridge(home));
  const parse = (r) => {
    assert.equal(r.stderr, "", `stderr should stay quiet in --json mode: ${r.stderr}`);
    return JSON.parse(r.stdout.trim());
  };

  const usage = await runCli(["nodejs", "--json", "--bogus"], { env });
  assert.equal(usage.status, 2);
  let doc = parse(usage);
  assert.equal(doc.ok, false);
  assert.equal(doc.code, 2);
  assert.equal(doc.errorCode, "CLI_USAGE");
  assert.match(doc.error, /--bogus/);
  assert.match(doc.stderr, /Usage:/);

  const noScript = await runCli(["nodejs", "--json"], { env });
  assert.equal(noScript.status, 2);
  doc = parse(noScript);
  assert.equal(doc.errorCode, "CLI_USAGE");
  assert.match(doc.error, /no script given/);

  const noToken = await runCli(["nodejs", "--json", "--remote", "127.0.0.1:1", "-e", "1"], { env });
  assert.equal(noToken.status, 2);
  doc = parse(noToken);
  assert.equal(doc.mode, "remote");
  assert.equal(doc.errorCode, "CLI_USAGE");
  assert.match(doc.error, /needs a token/);

  const badAddr = await runCli(["nodejs", "--json", "--remote", "nope", "--token", "x", "-e", "1"], { env });
  assert.equal(badAddr.status, 2);
  doc = parse(badAddr);
  assert.match(doc.error, /invalid remote address/);

  const orphanHome = await makeHome();
  const noBridge = await runCli(["nodejs", "--json", "-e", "console.log(1)"], {
    env: { FNAB_HOME: orphanHome, FNAB_NO_AUTOSTART: "1" },
  });
  assert.equal(noBridge.status, 1);
  doc = parse(noBridge);
  assert.equal(doc.ok, false);
  assert.equal(doc.errorCode, "CLI_CONNECT_FAILED");
  assert.match(doc.error, /bridge is not running/);

  const unknown = await runCli(["--json", "bogus"], { env });
  assert.equal(unknown.status, 2);
  doc = parse(unknown);
  assert.equal(doc.errorCode, "CLI_USAGE");
  assert.match(doc.error, /Unknown command: bogus/);

  // Shorthand `--json nodejs …` works; a bad token is reported as JSON.
  const fullEnv = {
    ...env,
    FNAB_GATEWAY_PORT: String(gatewayPort),
    FNAB_GATEWAY_DEV: "1",
    FNAB_WWW_DIR: path.join(root, "web"),
    FNAB_REMOTE_PORT: String(remotePort),
    FNAB_REMOTE_HOST: "127.0.0.1",
  };
  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env: fullEnv, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);
  const badToken = await runCli(
    ["--json", "nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", "fnab_wrong", "-e", "1"],
    { env: { FNAB_HOME: home } },
  );
  assert.equal(badToken.status, 1);
  doc = parse(badToken);
  assert.equal(doc.mode, "remote");
  assert.equal(doc.errorCode, "CLI_CONNECT_FAILED");
  assert.match(doc.error, /invalid or revoked token/);

  const shorthand = await runCli(["--json", "nodejs", "--sdk-path", SDK_PATH, "-e", 'console.log("SHORT_OK")'], { env });
  assert.equal(shorthand.status, 0, shorthand.stdout + shorthand.stderr);
  doc = parse(shorthand);
  assert.equal(doc.ok, true);
  assert.match(doc.stdout, /SHORT_OK/);
});

test("G2: token list/create/revoke through the CLI", async (t) => {
  const home = await makeHome();
  const gatewayPort = await freePort();
  const env = { FNAB_HOME: home, FNAB_GATEWAY_PORT: String(gatewayPort), FNAB_GATEWAY_DEV: "1", FNAB_WWW_DIR: path.join(root, "web") };
  t.after(() => stopBridge(home));

  const boot = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env, input: "await listTaskSpaces()" });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);

  const created = await runCli(["token", "create", "cli-agent"], { env });
  assert.equal(created.status, 0, created.stderr + created.stdout);
  const token = created.stdout.trim();
  assert.match(token, /^fnab_/);

  const list = await runCli(["token", "list"], { env });
  assert.equal(list.status, 0, list.stderr + list.stdout);
  assert.match(list.stdout, /cli-agent/);
  const id = list.stdout.split("\n").find((l) => l.includes("cli-agent")).split("\t")[0];
  assert.ok(id);

  // The created token actually authenticates on the remote port.
  const remotePort = await freePort();
  const env2 = { ...env, FNAB_REMOTE_PORT: String(remotePort), FNAB_REMOTE_HOST: "127.0.0.1" };
  await stopBridge(home);
  const home2 = await makeHome();
  t.after(() => stopBridge(home2));
  const boot2 = await runCli(["nodejs", "--sdk-path", SDK_PATH], { env: { ...env2, FNAB_HOME: home2 }, input: "await listTaskSpaces()" });
  assert.equal(boot2.status, 0, boot2.stdout + boot2.stderr);
  const created2 = await runCli(["token", "create", "cli-agent-2"], { env: { ...env2, FNAB_HOME: home2 } });
  assert.equal(created2.status, 0, created2.stderr + created2.stdout);
  const token2 = created2.stdout.trim();
  const remote = await runCli(["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", token2, "-e", 'console.log("REMOTE_OK")'], {
    env: { FNAB_HOME: home2 },
  });
  assert.equal(remote.status, 0, remote.stdout + remote.stderr);
  assert.match(remote.stdout, /REMOTE_OK/);

  const list2 = await runCli(["token", "list"], { env: { ...env2, FNAB_HOME: home2 } });
  const id2 = list2.stdout.split("\n").find((l) => l.includes("cli-agent-2")).split("\t")[0];
  const revoked = await runCli(["token", "revoke", id2], { env: { ...env2, FNAB_HOME: home2 } });
  assert.equal(revoked.status, 0, revoked.stderr + revoked.stdout);
  const after = await runCli(["nodejs", "--remote", `127.0.0.1:${remotePort}`, "--token", token2, "-e", 'console.log("SHOULD_NOT_RUN")'], {
    env: { FNAB_HOME: home2 },
  });
  assert.equal(after.status, 1);
  assert.match(after.stderr, /invalid or revoked token/);
});

test("G3: --repl runs one script per line on one connection", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const env = { FNAB_HOME: home };
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH, "--repl"], {
    env,
    input: 'console.log("one")\nconsole.log("two")\n.exit\n',
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /one/);
  assert.match(r.stdout, /two/);
});

test("G3: --repl keeps state across lines and --json prints one doc per line", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const env = { FNAB_HOME: home };
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH, "--repl", "--json"], {
    env,
    input: 'await createTaskSpace("repl-space"); console.log("A")\nconsole.log("B=" + (await listTaskSpaces()).length)\n',
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const lines = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].ok, true);
  assert.equal(lines[0].mode, "local");
  assert.equal(typeof lines[0].stderr, "string");
  assert.match(lines[0].stdout, /A/);
  assert.match(lines[1].stdout, /B=1/);
});

test("T1: --repl --json lines carry the full document shape and route stderr", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const env = { FNAB_HOME: home };
  const r = await runCli(["nodejs", "--sdk-path", SDK_PATH, "--repl", "--json"], {
    env,
    input: [
      'console.log("o"); console.error("e"); console.warn("w"); process.stderr.write("direct-err\\n")',
      'throw Object.assign(new Error("boom"), { error_code: "EGO_TEST_CODE" })',
      'console.log("after")',
    ].join("\n") + "\n",
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.stderr, "");
  const docs = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(docs.length, 3);
  assert.equal(docs[0].ok, true);
  assert.equal(docs[0].mode, "local");
  assert.equal(docs[0].stdout.split("\n")[0], "o");
  assert.doesNotMatch(docs[0].stdout, /\[error\]|\[warn\]|direct-err/);
  assert.match(docs[0].stderr, /\[error\] e/);
  assert.match(docs[0].stderr, /\[warn\] w/);
  assert.match(docs[0].stderr, /direct-err/);
  assert.equal(docs[1].ok, false);
  assert.equal(docs[1].code, 1);
  assert.equal(docs[1].errorCode, "EGO_TEST_CODE");
  assert.match(docs[1].error, /boom/);
  assert.equal(docs[1].stdout, "");
  assert.match(docs[1].stderr, /boom/);
  assert.equal(docs[2].ok, true);
  assert.equal(docs[2].stdout.split("\n")[0], "after");
  assert.equal(docs[2].stderr, "");
});

test("T2: -e together with a script file is rejected instead of ignoring the file", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  const env = { FNAB_HOME: home };
  const { writeFile } = await import("node:fs/promises");
  const scriptFile = path.join(home, "script.js");
  await writeFile(scriptFile, 'console.log("FROM-FILE")\n');
  const plain = await runCli(["nodejs", "-e", 'console.log("FROM-EVAL")', scriptFile], { env });
  assert.equal(plain.status, 2);
  assert.equal(plain.stdout, "");
  assert.match(plain.stderr, /cannot combine -e with a script file/);
  const asJson = await runCli(["nodejs", "--json", "-e", 'console.log("FROM-EVAL")', scriptFile], { env });
  assert.equal(asJson.status, 2);
  assert.equal(asJson.stderr, "");
  const doc = JSON.parse(asJson.stdout.trim());
  assert.equal(doc.ok, false);
  assert.equal(doc.errorCode, "CLI_USAGE");
  assert.match(doc.error, /cannot combine -e/);
});

test("--json only applies to the nodejs command; other commands say so", async (t) => {
  const home = await makeHome();
  const r = await runCli(["--json", "token", "list"], { env: { FNAB_HOME: home, FNAB_REMOTE: "" } });
  assert.equal(r.status, 2);
  const doc = JSON.parse(r.stdout.trim());
  assert.equal(doc.errorCode, "CLI_USAGE");
  assert.match(doc.error, /--json only applies to the nodejs command/);
});

test("V3: --version/--help with --json give the nodejs-only hint", async () => {
  for (const args of [["--version", "--json"], ["-v", "--json"], ["help", "--json"], ["--help", "--json"]]) {
    const r = await runCli(args, { env: { FNAB_HOME: "/nonexistent-v3" } });
    assert.equal(r.status, 2, args.join(" ") + ": " + r.stdout + r.stderr);
    assert.equal(r.stderr, "");
    const doc = JSON.parse(r.stdout.trim());
    assert.equal(doc.errorCode, "CLI_USAGE");
    assert.match(doc.error, /--json only applies to the nodejs command/);
  }
});
