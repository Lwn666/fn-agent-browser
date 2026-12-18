#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const indexFile = path.join(
  root,
  "vendor/ego-lite/package/ego-browser/scripts/real-browser-e2e/cases/index.mjs",
);
const logDir = path.join(root, ".dev");
const logFile = path.join(logDir, "check-0a.log");

const EXCLUDED = new Set([
  "pageAutomationHooks",
  "pageDownload",
  "concurrentTaskSpaceDownload",
  "concurrentPageSlowDownload",
  "pagePdfViewerDownload",
  "pageDownloadPrepareRound",
  "pageDownloadResumeRound",
  "pageRefUploadPrepare",
  "pageRefUploadResume",
  "pageMediaPlayback",
]);

const args = process.argv.slice(2);
let raw;
if (args[0] === "--from" && args[1]) {
  raw = await readFile(path.resolve(args[1]), "utf8");
} else {
  await mkdir(logDir, { recursive: true });
  raw = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(here, "run-e2e.mjs")], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("close", () => resolve(out));
  });
  await writeFile(logFile, raw);
}

const indexSrc = await readFile(indexFile, "utf8");
const re = /name:\s*"((?:[^"\\]|\\.)*)"[\s\S]{0,200}?body:\s*([A-Za-z0-9_]+)/g;
const idByName = new Map();
let m;
while ((m = re.exec(indexSrc))) {
  idByName.set(JSON.parse(`"${m[1]}"`), m[2].replace(/Case$/, ""));
}

const summary = (raw.match(/Passed:\s+\d+\/\d+[^\n]*\n\s+Failed:\s+\d+\/\d+/) || [""])[0];
console.log(summary || "no summary found");

const failures = [];
const missing = [];
const rows = [];
for (const line of raw.split("\n")) {
  const match = line.match(/^ {4}(.+?)\s{2,}(?:[\d.]+m?s|\d+m)\s{2,}(\d+) assertions\s{2,}(PASS|FAIL)\s*$/);
  if (!match) continue;
  const id = idByName.get(match[1]);
  const status = match[3];
  rows.push({ id, name: match[1], status });
  if (!id) missing.push(match[1]);
  if (status === "FAIL") failures.push({ id, name: match[1] });
}
const mustPassTotal = [...idByName.values()].filter((id) => !EXCLUDED.has(id)).length;
const mustPassFailed = failures.filter((f) => !EXCLUDED.has(f.id));
const passed = rows.filter((r) => r.status === "PASS").length;
console.log(`cases: ${rows.length}, pass: ${passed}, must-pass: ${mustPassTotal - mustPassFailed.length}/${mustPassTotal}`);
for (const f of failures) {
  console.log(`${EXCLUDED.has(f.id) ? "[excluded]" : "[MUST-PASS]"} ${f.id} — ${f.name}`);
}
if (missing.length) {
  console.log(`unmapped cases: ${missing.join(", ")}`);
  process.exit(1);
}
if (rows.length !== idByName.size) {
  console.log(`expected ${idByName.size} case rows, got ${rows.length}`);
  process.exit(1);
}
process.exit(mustPassFailed.length === 0 ? 0 : 1);
