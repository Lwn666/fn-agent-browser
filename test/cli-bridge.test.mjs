import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { makeHome, runCli, stopBridge, SDK_PATH } from "./helpers.mjs";

test("CLI reports a failed bridge startup without waiting for the cold-start deadline", async (t) => {
  const home = await makeHome();
  t.after(() => stopBridge(home));
  // A regular file cannot serve as the new bridge's home.
  const invalidHome = `${home}/not-a-directory`;
  await writeFile(invalidHome, "");
  const r = await runCli(["nodejs", "-e", "await listTaskSpaces()"], {
    env: { FNAB_HOME: invalidHome }, timeoutMs: 10000,
  });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /bridge exited before startup .*exit=1/);
});

test("thin CLI talks to the bridge and runs SDK scripts", async (t) => {
  const home = await makeHome();
  const env = { FNAB_HOME: home };
  t.after(() => stopBridge(home));

  await t.test("runs a script and exits 0", async () => {
    const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
      input: 'console.log("hello from bridge")',
      env,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /hello from bridge/);
  });

  await t.test("a throwing script exits 1 with the error text", async () => {
    const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
      input: 'throw new Error("boom")',
      env,
    });
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /boom/);
  });

  await t.test("reuses the running bridge for the next call", async () => {
    const r = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
      input: 'console.log("second")',
      env,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /second/);
  });

  await t.test("skill prints the fnOS usage guide and --sdk the full API guide", async () => {
    const r = await runCli(["skill"], { env });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /fn-agent-browser/);
    assert.match(r.stdout, /--remote/);
    const full = await runCli(["skill", "--sdk", "--sdk-path", SDK_PATH], { env });
    assert.equal(full.status, 0, full.stderr);
    assert.match(full.stdout, /\[ego-browser:skill\] end of guide/);
  });

  await t.test("an unknown subcommand exits 2", async () => {
    const r = await runCli(["bogus"], { env });
    assert.equal(r.status, 2);
  });

  await t.test("a script that kills the host fails the round and the next round works", async () => {
    const killed = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
      input: "process.exit(7)",
      env,
      timeoutMs: 15000,
    });
    assert.equal(killed.status, 1, killed.stdout + killed.stderr);
    const next = await runCli(["nodejs", "--sdk-path", SDK_PATH], {
      input: 'console.log("after host death")',
      env,
    });
    assert.equal(next.status, 0, next.stderr);
    assert.match(next.stdout, /after host death/);
  });
});
