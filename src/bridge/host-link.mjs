import { spawn } from "node:child_process";
import { createJsonLineReader, writeJsonLine } from "../shared/ndjson.mjs";
import { sanitizedEnv } from "../shared/env.mjs";

export function createHostLink({ hostScript, onMessage, onExit, env, nodeArgs = [], command = process.execPath }) {
  let proc = null;

  function ensure() {
    if (proc && proc.exitCode === null && !proc.killed) return proc;
    const child = spawn(command, [...nodeArgs, hostScript], {
      stdio: ["pipe", "pipe", "pipe"],
      env: sanitizedEnv(env || {}),
    });
    proc = child;
    createJsonLineReader(child.stdout, onMessage, (info) => {
      if (info && info.overflow) process.stderr.write(`host output overflow: ${info.message}\n`);
    });
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    // M2: exit and error share one deduplicated handler, and an old child that
    // exits after a newer one was spawned must not tear down the new host's
    // rounds (proc !== child).
    let finished = false;
    const handleGone = (code, signal) => {
      if (finished) return;
      finished = true;
      if (proc !== child) return;
      proc = null;
      if (onExit) onExit(code, signal);
    };
    child.on("exit", (code, signal) => handleGone(code, signal));
    child.on("error", (error) => {
      process.stderr.write(`host spawn error: ${error.message}\n`);
      handleGone(null, null);
    });
    child.stdin.on("error", () => {});
    child.stdout.on("error", () => {});
    return child;
  }

  return {
    send(msg) {
      const child = ensure();
      writeJsonLine(child.stdin, msg);
      return true;
    },
    kill() {
      const child = proc;
      proc = null;
      if (child && child.exitCode === null) {
        try {
          child.kill("SIGTERM");
        } catch {
          // already gone
        }
      }
    },
    get pid() {
      return proc ? proc.pid : null;
    },
  };
}
