#!/usr/bin/env node
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fnbHome, pidFile, socketPath } from "../shared/paths.mjs";
import { createBridge } from "./server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const hostScript = path.resolve(here, "../host/main.mjs");

async function main() {
  await mkdir(fnbHome(), { recursive: true, mode: 0o700 });
  await chmod(fnbHome(), 0o700).catch(() => {});
  const bridge = createBridge({
    socketPath: socketPath(),
    hostScript,
    handleEgoCall: async () => ({
      ok: false,
      message: "not implemented",
      code: "EGO_OPERATION_FAILED",
    }),
  });
  await bridge.listen();
  await writeFile(pidFile(), `${process.pid}\n`);

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      await bridge.close();
    } catch {
      // best effort
    }
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((error) => {
  process.stderr.write(`${(error && error.stack) || String(error)}\n`);
  process.exit(1);
});
