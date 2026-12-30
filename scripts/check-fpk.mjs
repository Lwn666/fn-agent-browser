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

function verifyChecksums(data, entries, raw, file) {
  if (!isDigestMap(data)) return;
  const items = Object.entries(data).map(([name, digest]) => [name.replace(/^\.\//, ""), digest]);
  if (!items.every(([name]) => entries.includes(name))) return;
  for (const [name, digest] of items) {
    const index = entries.indexOf(name);
    const content = execFileSync("tar", ["-xOzf", file, raw[index]]);
    const actual = createHash(digest.length === 32 ? "md5" : "sha256").update(content).digest("hex");
    assert.equal(actual, digest.toLowerCase(), `checksums.json digest mismatch: ${name}`);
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
