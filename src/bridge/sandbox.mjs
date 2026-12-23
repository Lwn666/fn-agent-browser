import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "../..");

/**
 * Node permission-model flags for a remote (token) caller's host process.
 *
 * A remote token can run any Node script on the NAS as the app user, so the
 * host is started under Node's permission model: it may read the SDK bundle and
 * its own state/output directories, and write only its own directories. That
 * keeps a remote script away from the app's private data (state.json, audit.log,
 * the Chrome profile with its cookies and saved logins) and from spawning
 * processes, which is what the K1-K3 findings exploited.
 *
 * Local (uid-authorized) callers keep the full runtime: they are real NAS users
 * the administrator has explicitly trusted.
 */
export function remoteSandboxArgs(stateBase, shotsDir, callerKey, downloadsDir = "") {
  const safeKey = String(callerKey || "remote").replace(/[^a-zA-Z0-9._-]/g, "_");
  const stateDir = path.join(stateBase, safeKey);
  const outputDir = path.join(shotsDir, safeKey);
  const args = [
    "--permission",
    `--allow-fs-read=${appRoot}`,
    `--allow-fs-read=${stateDir}`,
    `--allow-fs-read=${outputDir}`,
    `--allow-fs-write=${stateDir}`,
    `--allow-fs-write=${outputDir}`,
  ];
  // The caller's download staging directory is readable so it can poll for
  // its download and saveAs it into its own output directory. Only the
  // waiters/ marker directory is writable: with no write access to the parent
  // the script cannot plant a symlink there (Z2) and cannot touch other
  // callers' files (Z1).
  if (downloadsDir) {
    const downloads = path.resolve(downloadsDir);
    args.push(`--allow-fs-read=${downloads}`);
    args.push(`--allow-fs-write=${path.join(downloads, "waiters")}`);
  }
  return args;
}

/**
 * S2: remote host processes also run in their own network namespace (via
 * `unshare -rn`) when the kernel allows unprivileged user namespaces. The host
 * only talks to the bridge over stdin/stdout pipes, so it needs no network;
 * isolating it stops a remote script from reaching NAS LAN services or the
 * internet directly (it can still browse through the policy-checked browser).
 * Returns a spawn wrapper, or null when unshare is unavailable.
 */
let netnsProbe;
let netnsWarned = false;
export function remoteSandboxNetwork() {
  if (netnsProbe !== undefined) return netnsProbe;
  try {
    const result = spawnSync("/usr/bin/unshare", ["-rn", "/bin/true"], { timeout: 4000, stdio: "ignore" });
    netnsProbe = result.status === 0 ? { command: "/usr/bin/unshare", prefix: ["-rn", process.execPath] } : null;
  } catch {
    netnsProbe = null;
  }
  if (!netnsProbe && !netnsWarned) {
    netnsWarned = true;
    process.stderr.write("[sandbox] WARNING: unshare -rn unavailable; remote host network isolation is disabled\n");
  }
  return netnsProbe;
}

/** S-M1: report whether remote host processes get a private network namespace. */
export function networkIsolationAvailable() {
  return !!remoteSandboxNetwork();
}
