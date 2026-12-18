import { spawn } from "node:child_process";
import { createJsonLineReader, writeJsonLine } from "../shared/ndjson.mjs";

export function createHostLink({ hostScript, onMessage, onExit }) {
  let proc = null;

  function ensure() {
    if (proc && proc.exitCode === null && !proc.killed) return proc;
    const child = spawn(process.execPath, [hostScript], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    proc = child;
    createJsonLineReader(child.stdout, onMessage);
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    child.on("exit", (code, signal) => {
      if (proc === child) proc = null;
      if (onExit) onExit(code, signal);
    });
    child.on("error", (error) => {
      process.stderr.write(`host spawn error: ${error.message}\n`);
      if (proc === child) proc = null;
      if (onExit) onExit(null, null);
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
