#!/usr/bin/env node
// Stage 1 gate: an Agent completes a multi-step task on a real website.
// Open Bing, type a Chinese query, submit, read results, click a result link
// (which opens a popup), and read the destination page.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bin = path.join(root, "bin/fn-agent-browser");
const sdk = path.join(root, "vendor/ego-sdk/index.js");

const script = `
const task = await taskSpace("real-site-task");
const page = task.page("p1");
await page.goto("https://www.bing.com/");
await page.fill('loc=role:combobox[name="Enter your search term"]', "飞牛 fnOS 官网");
console.log("TYPED=" + await page.evaluate(() => document.querySelector("textarea, input[type=search], input[type=text]")?.value));
await page.keyboard.press("Enter");
await page.waitForFunction(() => /fnnas\\.com/.test(document.body ? document.body.innerText : ""), undefined, { timeout: 30000 });
const snap = await page.snapshot({ scope: "full_page" });
console.log("SEARCH_URL=" + await page.url());
console.log("RESULTS_HAVE_FNOS=" + /飞牛/.test(snap));
const m = snap.match(/link "fnnas\\.com" \\[ref=(\\d+)/);
console.log("RESULT_REF=" + (m && m[1]));
if (!m) throw new Error("no fnnas.com result link in snapshot");
const popupPromise = page.waitForEvent("popup");
await page.click("@" + m[1]);
const popup = await popupPromise;
await popup.waitForLoadState();
console.log("POPUP_URL=" + await popup.url());
console.log("POPUP_TITLE=" + await popup.title());
const dest = await popup.snapshot({ scope: "full_page" });
console.log("DEST_HAVE_FNOS=" + /飞牛/.test(dest));
`;

const home = await mkdtemp(path.join(os.tmpdir(), "fnb-real-"));
const child = spawn(bin, ["nodejs", "--sdk-path", sdk], {
  env: {
    ...process.env,
    FNAB_HOME: home,
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ""}`,
  },
});
let stdout = "";
let stderr = "";
child.stdout.on("data", (c) => (stdout += c));
child.stderr.on("data", (c) => (stderr += c));
child.stdin.end(script);
const timer = setTimeout(() => child.kill("SIGKILL"), 120000);
const status = await new Promise((resolve) => child.on("close", resolve));
clearTimeout(timer);

try {
  const pid = Number((await readFile(path.join(home, "bridge.pid"), "utf8")).trim());
  if (pid > 0) process.kill(pid, "SIGTERM");
} catch {
  // bridge may not have started
}
await new Promise((r) => setTimeout(r, 500));
await rm(home, { recursive: true, force: true });

const checks = [
  ["TYPED=飞牛 fnOS 官网", "chinese query entered"],
  ["RESULTS_HAVE_FNOS=true", "search results shown"],
  ["RESULT_REF=", "result link found"],
  ["POPUP_URL=https://fnnas.com", "result opened in popup"],
  ["DEST_HAVE_FNOS=true", "destination page readable"],
];
let ok = status === 0;
for (const [needle, label] of checks) {
  const passed = stdout.includes(needle);
  if (!passed) ok = false;
  console.log(`${passed ? "PASS" : "FAIL"} ${label}`);
}
console.log("--- script output ---");
console.log(stdout.trim());
if (stderr.trim()) {
  console.log("--- stderr ---");
  console.log(stderr.trim());
}
process.exit(ok ? 0 : 1);
