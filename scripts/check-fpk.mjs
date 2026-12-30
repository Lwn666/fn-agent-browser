import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, realpathSync, readFileSync } from "node:fs";
import { posix as posixPath } from "node:path";
import { fileURLToPath } from "node:url";

const HASH_LENGTHS = Object.freeze({
  sha256: 64,
  sha512: 128,
  md5: 32,
});

// Supported META-INF/checksums.json formats:
// 1. fnpack manifest: { version: 1, hash: "sha256"|"sha512"|"md5", files: [{ path, <hash> }] }
//    Every entry path must be safe, unique, present in outer tar entries, and
//    match the streamed digest.
// 2. Legacy flat map: { "<path>": "<md5|sha256 hex>" } where every key matches
//    an outer tar entry.
// Genuinely unrecognized structures emit a warning to stderr and skip outer
// cross-checking instead of failing silently or guessing.
function isDigestMap(data) {
  const entries = Object.entries(data);
  return entries.length > 0 && entries.every(([name, digest]) =>
    typeof digest === "string" && /^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{64})$/.test(digest) &&
    name !== "" && !name.startsWith("/") && !name.split("/").includes(".."));
}

function normalizeChecksumPath(rawPath) {
  assert.ok(typeof rawPath === "string", `checksums.json entry path must be a string: ${String(rawPath)}`);
  assert.ok(!rawPath.includes("\0"), `checksums.json entry path contains null byte: ${rawPath}`);
  assert.ok(!rawPath.includes("\\"), `checksums.json unsafe path separator: ${rawPath}`);
  assert.ok(!rawPath.startsWith("/"), `checksums.json absolute path not allowed: ${rawPath}`);
  const stripped = rawPath.replace(/^(?:\.\/)+/, "");
  assert.ok(stripped !== "", "checksums.json entry path must not be empty");
  assert.ok(!stripped.startsWith("/"), `checksums.json absolute path not allowed: ${rawPath}`);
  assert.ok(!stripped.split("/").includes(".."), `checksums.json path traversal not allowed: ${rawPath}`);
  const normalized = posixPath.normalize(stripped);
  assert.ok(
    normalized !== "" && normalized !== "." && !normalized.startsWith("/") && !normalized.split("/").includes(".."),
    `checksums.json invalid path: ${rawPath}`,
  );
  return normalized;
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

function verifyDigestTargets(file, targets) {
  const digests = hashTarEntries(file, targets.map(({ rawName, algo }) => ({ rawName, algo })));
  for (let i = 0; i < targets.length; i++) {
    assert.equal(digests[i], targets[i].expected, `checksums.json digest mismatch: ${targets[i].name}`);
  }
}

function verifyFnpackChecksums(data, entries, raw, file) {
  assert.strictEqual(data.version, 1, `checksums.json unsupported version: ${String(data.version)}`);
  const algo = data.hash;
  assert.ok(
    typeof algo === "string" && Object.hasOwn(HASH_LENGTHS, algo),
    `checksums.json unsupported hash algorithm: ${String(algo)}`,
  );
  assert.ok(data.files.length > 0, "checksums.json files array must be non-empty");
  const hexLen = HASH_LENGTHS[algo];
  const digestRe = new RegExp(`^[0-9a-fA-F]{${hexLen}}$`);
  const seen = new Set();
  const targets = data.files.map((item, idx) => {
    assert.ok(item && typeof item === "object" && !Array.isArray(item), `checksums.json files[${idx}] must be an object`);
    const name = normalizeChecksumPath(item.path);
    assert.ok(!seen.has(name), `checksums.json duplicate path: ${name}`);
    seen.add(name);
    const entryIndex = entries.indexOf(name);
    assert.ok(entryIndex !== -1, `checksums.json missing entry in package: ${name}`);
    const expected = Object.hasOwn(item, algo) ? item[algo] : undefined;
    assert.ok(
      typeof expected === "string" && digestRe.test(expected),
      `checksums.json invalid ${algo} digest for ${name}: expected ${hexLen} hex chars`,
    );
    return {
      name,
      rawName: raw[entryIndex],
      algo,
      expected: expected.toLowerCase(),
    };
  });
  verifyDigestTargets(file, targets);
}

function verifyChecksums(data, entries, raw, file) {
  if (Array.isArray(data.files)) {
    verifyFnpackChecksums(data, entries, raw, file);
    return;
  }
  if (!isDigestMap(data)) {
    console.error("check-fpk: warning: skipping META-INF/checksums.json verification (unrecognized format)");
    return;
  }
  const items = Object.entries(data).map(([name, digest]) => [name.replace(/^\.\//, ""), digest]);
  // Legacy compatibility guard: a flat digest map whose keys do not all match
  // outer entries cannot be verified as outer checksums, so warn and skip.
  if (!items.every(([name]) => entries.includes(name))) {
    console.error("check-fpk: warning: skipping META-INF/checksums.json verification (unrecognized format: digest map keys do not all match outer entries)");
    return;
  }
  const targets = items.map(([name, digest]) => ({
    name,
    rawName: raw[entries.indexOf(name)],
    algo: digest.length === 32 ? "md5" : "sha256",
    expected: digest.toLowerCase(),
  }));
  verifyDigestTargets(file, targets);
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
