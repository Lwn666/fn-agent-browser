import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, realpathSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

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
      } else execFileSync("openssl", ["x509", "-noout", "-checkend", "0", "-fingerprint", "-sha256"], { input: content, stdio: ["pipe", "inherit", "inherit"] });
    }
  }
  execFileSync("python3", [fileURLToPath(new URL("./check-payload.py", import.meta.url)), file], { stdio:"pipe" });
  console.log(mode, "structure only, SHA256", createHash("sha256").update(readFileSync(file)).digest("hex"));
}
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  checkPackage(process.argv[3], process.argv[2]);
