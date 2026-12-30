import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, realpathSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// A checksums.json that maps outer package paths to hex digests (32 hex
// chars = md5, 64 = sha256) is cross-checked against the packaged files; a
// digest mismatch fails the check. fnpack's exact format is unconfirmed
// (keys might be inner app.tgz paths), so a map whose keys do not all match
// outer entries is not recognised as an outer digest map and only gets the
// non-empty-object check below — never reject a real signed package over an
// unconfirmed format guess.
function isDigestMap(data) {
  const entries = Object.entries(data);
  return entries.length > 0 && entries.every(([name, digest]) =>
    typeof digest === "string" && /^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{64})$/.test(digest) &&
    name !== "" && !name.startsWith("/") && !name.split("/").includes(".."));
}

const STREAM_HASH_SCRIPT = `
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const { file, items } = JSON.parse(readFileSync(0, "utf8"));
const MAX_STDERR = 64 * 1024;

function hashEntry(rawName, algo) {
  return new Promise((resolve, reject) => {
    const hash = createHash(algo);
    const child = spawn("tar", ["-xOzf", file, "--", rawName], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let stderrTruncated = false;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(err);
    };
    child.on("error", fail);
    child.stdout.on("error", fail);
    child.stderr.on("error", fail);
    child.stdout.on("data", (chunk) => hash.update(chunk));
    child.stderr.on("data", (chunk) => {
      if (stderr.length < MAX_STDERR) {
        const remaining = MAX_STDERR - stderr.length;
        stderr += chunk.subarray(0, remaining).toString("utf8");
        if (chunk.length > remaining) stderrTruncated = true;
      } else {
        stderrTruncated = true;
      }
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      const errText = (stderr + (stderrTruncated ? "...(truncated)" : "")).trim();
      if (signal) return reject(new Error(\`tar killed by signal \${signal} while reading \${rawName}\`));
      if (code !== 0) return reject(new Error(\`tar exited with code \${code} while reading \${rawName}\${errText ? ": " + errText : ""}\`));
      if (errText) return reject(new Error(\`tar wrote to stderr while reading \${rawName}: \${errText}\`));
      resolve(hash.digest("hex"));
    });
  });
}

try {
  const results = [];
  for (const item of items) {
    results.push(await hashEntry(item.rawName, item.algo));
  }
  process.stdout.write(JSON.stringify(results));
} catch (err) {
  process.stderr.write(String((err && err.message) || err));
  process.exit(1);
}
`;

// Stream tar entries through crypto.createHash in a small helper process so
// checkPackage stays synchronous without buffering large entries (e.g. ~158 MiB
// app.tgz) into execFileSync's 1 MiB default maxBuffer.
function hashTarEntries(file, items) {
  let out;
  try {
    out = execFileSync(process.execPath, ["--input-type=module", "-e", STREAM_HASH_SCRIPT], {
      input: JSON.stringify({ file, items }),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    const detail = String(err.stderr || err.message || err).trim();
    throw new Error(`checksums.json streaming read failed: ${detail}`);
  }
  return JSON.parse(out);
}

function verifyChecksums(data, entries, raw, file) {
  if (!isDigestMap(data)) return;
  const items = Object.entries(data).map(([name, digest]) => [name.replace(/^\.\//, ""), digest]);
  // Intentional compatibility guard: until fnpack's checksums.json format is
  // confirmed, any key absent from outer entries skips outer cross-checking.
  if (!items.every(([name]) => entries.includes(name))) return;
  const targets = items.map(([name, digest]) => ({
    name,
    rawName: raw[entries.indexOf(name)],
    algo: digest.length === 32 ? "md5" : "sha256",
    expected: digest.toLowerCase(),
  }));
  const digests = hashTarEntries(file, targets.map(({ rawName, algo }) => ({ rawName, algo })));
  for (let i = 0; i < targets.length; i++) {
    assert.equal(digests[i], targets[i].expected, `checksums.json digest mismatch: ${targets[i].name}`);
  }
}

// Structural check only. Platform signature trust is checked by fnOS.
export function checkPackage(file, mode) {
  assert.ok(["debug", "signed"].includes(mode));
  const tar = (...args) => execFileSync("tar", [...args, file], { encoding: "utf8" });
  const raw = tar("-tzf").trim().split("\n");
  const entries = raw.map(s => s.replace(/^\.\//, ""));
  assert.equal(new Set(entries).size, entries.length);
  for (const name of ["app.tgz", "manifest", "ICON.PNG", "cmd/main"]) assert.ok(entries.includes(name), name);
  if (mode === "debug") {
    assert.ok(!entries.some(name => name.startsWith("META-INF/")));
  } else {
    for (const name of ["signature.json", "checksums.json", "developer.crt"]) {
      const entry = "META-INF/" + name;
      assert.ok(entries.includes(entry), entry);
      const content = execFileSync("tar", ["-xOzf", file, raw[entries.indexOf(entry)]]);
      if (name.endsWith(".json")) {
        const data = JSON.parse(content);
        assert.ok(data && typeof data === "object" && !Array.isArray(data) && Object.keys(data).length, entry);
        if (name === "checksums.json") verifyChecksums(data, entries, raw, file);
      } else execFileSync("openssl", ["x509", "-noout", "-checkend", "0", "-fingerprint", "-sha256"], { input: content, stdio: ["pipe", "inherit", "inherit"] });
    }
  }
  execFileSync("python3", [fileURLToPath(new URL("./check-payload.py", import.meta.url)), file], { stdio:"pipe" });
  console.log(mode, "structure only, SHA256", createHash("sha256").update(readFileSync(file)).digest("hex"));
}

const USAGE = "Usage: node scripts/check-fpk.mjs <debug|signed> <file.fpk>";
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, file, ...extra] = process.argv.slice(2);
  if (!["debug", "signed"].includes(mode) || !file || extra.length) {
    console.error(USAGE);
    process.exit(2);
  }
  if (!existsSync(file)) {
    console.error(`check-fpk: file not found: ${file}\n${USAGE}`);
    process.exit(2);
  }
  try {
    checkPackage(file, mode);
  } catch (err) {
    console.error(`check-fpk: ${err.message}`);
    process.exit(1);
  }
}
