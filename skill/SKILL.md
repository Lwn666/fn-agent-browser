# fn-agent-browser — drive a real browser on fnOS from an agent

`fn-agent-browser` runs a headless Chrome on the NAS and lets an agent drive it with the
`ego-browser` SDK API (TaskSpace / Page / snapshot / actions). It keeps login state in a
persistent profile on the NAS, so sites you are already signed in to stay signed in.

Run the full SDK reference with `fn-agent-browser skill --sdk` (same API as ego-lite's
`ego-browser` skill: TaskSpace, Page, snapshot refs, actions, keyboard, mouse, popups,
dialogs, iframes). What follows is how to connect and the rules for this deployment.

## Connecting

### On the NAS (any authorized system user)

```bash
fn-agent-browser nodejs <<'JS'
const task = await createTaskSpace("find prices");
const page = task.page("p1");
await page.goto("https://example.com/");
console.log(await page.snapshot());
JS
```

- The binary lives at `/usr/local/bin/fn-agent-browser` (link into the app package).
- Your Unix uid must be authorized by the NAS admin on the app page (`授权`). The bridge
  identifies you with the kernel (SO_PEERCRED); there is no password or token on this path.
- One script per call: state that must survive between calls is the TaskSpace (name), its
  Pages (labels like `p1`), and snapshot refs — keep using the same space name.

### MCP

An MCP server is provided as a single file (`fnab-mcp.mjs`, repo root; also runnable as
`fn-agent-browser mcp`). It exposes typed tools (bridge_info, list_task_spaces,
create_task_space, list_pages, goto, snapshot, click, fill, screenshot, ...) instead of arbitrary
scripts; sensitive tools (evaluate, cdp, cookies, storage, route, pdf, viewport) stay off
unless enabled.

- stdio: `node fnab-mcp.mjs --stdio --remote <NAS-IP>:18770 --token fnab_xxxxxxxx`
  (or set FNAB_REMOTE / FNAB_TOKEN).
- HTTP: enable 设置 → 安全 → MCP 服务 in the app (default off, port 18771, loopback only);
  clients POST JSON-RPC to `/mcp` with `Authorization: Bearer fnab_xxxxxxxx`.
- Tool table and security notes: the MCP section of this guide (`fn-agent-browser skill`),
  or `docs/6-mcp.md` (shipped in the app package's `docs/` directory alongside `README.md`,
  `PRIVACY.md`, `TERMS.md`, `BUILD.md` and the other docs). There is no `skill --mcp`
  subcommand.

After a human takes over, use `wait_for_agent_control` rather than retrying an action.
Call `list_pages({space})`, check the intended label and get a fresh `snapshot` with
that explicit `page`. A missing explicit page returns `EGO_PAGE_LABEL_NOT_FOUND`.
Do not drop the label to force a fallback or replay a submission without checking.

### From a remote machine (token)

The remote port listens on `127.0.0.1` only by default. To connect from another
machine, the NAS admin must first enable 设置 → 安全 → 「允许局域网其他设备访问远程端口」
(or use an SSH tunnel / Tailscale / WireGuard).

```bash
fn-agent-browser nodejs --remote <NAS-IP>:18770 --token fnab_xxxxxxxx <<'JS'
console.log(await listTaskSpaces());
JS
```

- No `--sdk-path` is needed in remote mode: the script runs on the NAS with the
  SDK bundled there. Remote callers cannot choose an SDK path (`--sdk-path` is
  local-CLI only and is ignored for remote runs since 1.2.23).
- Generate a token on the app page (`设置` → 令牌 → 创建). It is shown once; only
  a hash is stored. Revoke it any time from the same panel.
- Or set `FNAB_REMOTE=host:port` and `FNAB_TOKEN=fnab_...` in the environment.
- Only a single Node file is required if you cannot install the repo: copy
  `remote-client.mjs` (repo root) and run
  `node remote-client.mjs --remote host:18770 --token fnab_... < script.js`.
- The token identifies the remote caller; the same SDK API and space rules apply.
- Port 18770 is the remote port (set by the app) and binds `127.0.0.1` unless the admin
  enables LAN access. It is plain TCP: expose it only on LAN / Tailscale / a WireGuard
  tunnel, or forward it over SSH.

### Output, navigation result and spaces

- `console.log()` / `cliLog()` lines are streamed to your output as they happen
  (set `FNAB_STREAM_OUTPUT=0` to buffer until the script ends). Long scripts show
  progress immediately.
- `fn-agent-browser nodejs --json` prints one JSON document
  `{ ok, code, durationMs, mode, stdout, stderr, error?, errorCode? }` instead of
  raw streams — handy for scripts that parse results. Failures before the script
  runs (bad arguments, missing token, bridge not running, rejected token) also
  print such a document with `ok:false` and `errorCode` `CLI_USAGE` or
  `CLI_CONNECT_FAILED`; `fn-agent-browser --json nodejs …` works as a shorthand.
  `console.warn` / `console.error` lines go to `stderr` (process stderr), so the
  JSON `stdout` field carries only what the script printed with `console.log`.
- `fn-agent-browser token list | create <name> | revoke <id>` manages remote
  tokens from the CLI (root only on the installed app; ordinary authorized UIDs
  can only run tasks, and the fnOS administrator panel can manage tokens too).
- `await page.pdf({ path?, encoding?, landscape?, printBackground?, paperWidth?,
  paperHeight?, scale? })` prints the page to PDF; returns a path, or base64
  when `encoding: "base64"` (remote callers default to base64 when `path` is
  omitted; an explicit `path` always writes the file and returns that path).
- `await page.consoleLogs({ wait?, clear? })` returns page `console.*` entries
  `{ type, text, url?, lineNumber? }` captured since the last call.
- If Chrome exits unexpectedly the bridge relaunches it automatically; open
  Pages of the old browser are gone, so create a new one with `task.newPage()`.
- `await page.setViewport({ width, height, deviceScaleFactor?, mobile? })` and
  `await page.resetViewport()` emulate a device viewport on this Page.
- `await page.setUserAgent(preset, { userAgent?, acceptLanguage?, platform?, applyViewport?, reload?, width?, height?, deviceScaleFactor?, mobile?, touch? })`
  switches this **task space's** User-Agent and (by default) its device viewport
  + touch emulation; other spaces are untouched. Presets:
  `default` (also alias `auto`; restores default UA and clears viewport/touch),
  `desktop-chrome` (Windows 1280×800), `macos-chrome`, `linux-chrome`,
  `desktop-safari`, `android-chrome` (412×915 mobile+touch), `mobile`
  (generic Android 412×915), `ios-safari` (390×844 mobile+touch), `ipad-safari`
  (820×1180). For a custom UA, pass `preset: "custom"` with `{ userAgent }`
  (no CR/LF/control chars, ≤512 chars); arbitrary preset strings are rejected.
  `applyViewport: false` skips the viewport/touch change;
  `reload: true` reloads open pages. The per-space setting is inherited by new
  tabs; `await page.getUserAgent()` shows the current config and
  `await page.resetUserAgent({ reload? })` restores `default` (keeps a manually set
  viewport via `page.setViewport` when one was recorded). Unknown preset names throw
  `EGO_INVALID_ARGUMENT`; custom UAs must use `page.setUserAgent("custom", { userAgent })`.
  Optional custom viewport: `{ width, height, deviceScaleFactor, mobile, touch }`.
  Note: phone takeover currently injects mouse events; sites that only react to real
  touch events may not respond while touch emulation is on. UA/device switching is for
  site compatibility only, not anti-detection: Safari presets still run in Chromium
  (window.chrome / userAgentData / vendor remain Chromium-like), and headless Chrome
  may report coarse/no-hover media features even in desktop presets. The phone UI has
  the same control in 设置 → 安全 → User-Agent / 视口切换 (per selected space).
  MCP exposes normal-level (default-visible) tools `set_user_agent`,
  `get_user_agent`, `reset_user_agent` with the same presets/options.
- `await page.readableText({ maxLength? })` returns the page body's innerText
  with whitespace collapsed.
- `await page.cookies()` / `page.setCookie(name, value, { path?, maxAge?,
  secure?, sameSite? })` / `page.clearCookies()` work on same-origin cookies
  from the page context (HttpOnly cookies are not visible; use the browser's
  saved login instead of reading them).
- `await page.storage()` returns `{ localStorage, sessionStorage }`;
  `page.setStorage(key, value, { session? })` and `page.clearStorage({ session? })`
  edit them.
- `fn-agent-browser nodejs --repl` (and `remote-client.mjs --repl` for the
  single-file client) runs one script per input line on a single connection;
  `--repl --json` prints one JSON document per line with the same fields as
  `nodejs --json` (`ok, code, durationMs, mode, stdout, stderr, error?,
  errorCode?`; warn/error and error stacks land in `stderr`). `.exit` or EOF
  ends the session. The single-file `remote-client.mjs` supports `--repl` but
  not `--json` (it only streams text).
- `-e` and a script-file argument are mutually exclusive (combining them is a
  `CLI_USAGE` error). `--json` applies to the `nodejs` command only
  (`fn-agent-browser --json nodejs …` works as a shorthand); `token` / `skill`
  reject `--json` with a clear message.
- `await page.goto(url)` resolves to `{ url, title, status }` (the landing URL,
  document title and HTTP status) plus any `popups`/`dialog` receipt fields.
- `await bridgeInfo()` describes the bridge this caller is talking to:
  `{ app, version, uptimeSec, chromeVersion, caller: { kind, name },
  spaces: { total, mine }, remote: { host, port } | null }`.
- `await page.route(pattern, action)` installs a request rule for this Page's
  space (first match wins, applied after the loopback policy so it can never
  re-open a blocked address). `pattern` is a URL substring, a glob with `*`,
  or a RegExp (g/y flags are ignored). `action` is `"abort"`, `"continue"`, or
  an object `{ status?, headers?, contentType?, body? }` (or
  `{ fulfill: {...} }`) to answer the request without the network. Returns
  `{ rules }` (the number of active rules). `await page.unroute(pattern?)`
  removes one rule or all rules and returns `{ rules }`. For remote callers a
  `Set-Cookie` header in a fulfill is dropped (same rule as Network.setCookie).
  Limits: resources served from the disk cache and cross-origin iframe
  subresources do not pass through `route` (or appear in `networkLog`).
- `await page.networkLog({ wait?, clear?, filter? })` returns the Page's
  network requests as `{ id, url, method, resourceType?, status?, statusText?,
  mimeType?, ok?, error?, bytes?, startedAt? }`. Capture starts on the first
  call (requests already in the Page's event buffer are seeded), `wait` lets
  in-flight requests settle, and the buffer is cleared after returning unless
  `clear: false`. `ok` is true only when the request succeeded (no network
  error and HTTP status < 400); `error` carries the Chromium error text.
  `filter` accepts a case-insensitive URL substring or resourceType, a RegExp
  tested against the URL (g/y flags are ignored), or an object `{ url?,
  resourceType?, method?, status? }`. A redirect yields one entry per hop with
  the same `id`; the earlier entry carries the 3xx `status` and `redirectedTo`.
- `await page.goBack()` / `await page.goForward()` move through the Page's
  history and return `{ moved, url?, title? }` (`moved: false` at either end).
- `await page.setInputFiles(selector, path)`, `await page.waitForFileChooser()`
  and `await page.waitForEvent("download")` work only when the NAS administrator
  enabled file uploads / downloads in 设置 → 安全; otherwise they throw
  `EGO_NOT_SUPPORTED`. Downloads can only be saved into the whitelisted
  download directory (default: the fnOS app-files folder
  `/vol*/@appshare/fn-agent-browser`, or `<data>/downloads` when the share is
  missing); remote callers download into their own staging directory and may
  only upload files from their own directories.
- `await listTaskSpaces()` entries include `id`, `name`, `ownership`, `control`
  (`"agent"` or `"user"`), `recentTabTitles` (most recent tabs first),
  `tabCount` and `lastActiveAt` — enough to recognize a space when resuming work.
- Errors carry a stable `error_code`: `EGO_TASK_SPACE_NOT_FOUND` (unknown space
  for `useTaskSpace`/`claimTaskSpace`/`completeTaskSpace`),
  `EGO_TASK_SPACE_USER_IN_CONTROL`, `EGO_PAGE_LABEL_NOT_FOUND`,
  `EGO_ACTION_TIMEOUT` / `EGO_ELEMENT_NOT_FOUND` (click/fill/wait targets),
  `EGO_NAVIGATION_TIMEOUT` / `EGO_NAVIGATION_FAILED` (goto),
  `EGO_NOT_SUPPORTED` (uploads/downloads disabled), `EGO_EVALUATION_FAILED`
  (page JS threw), `EGO_INVALID_ARGUMENT` (bad option or argument to an API
  call), `EGO_PAGE_DIALOG_OPENED` (a JS dialog blocks the page — call
  `page.acceptDialog()` / `page.dismissDialog()`). Branch on `err.error_code`,
  not on the message text.
- `page.goto()` returns `{ url, title, status }` even for HTTP error pages
  (403/500/502 without a body report the status instead of throwing).
- `page.cdp()` runs on the page's own session: browser-level commands
  (`Target.*`, `Browser.*`) are refused there — use `task.cdp()` for those, and
  `Fetch.*` / `Network.setBlockedURLs` are not available to scripts at all.
  Remote callers cannot dump the whole cookie jar (`Network.getAllCookies`,
  `Storage.getCookies` are refused); read `document.cookie` on the page instead.
- Loopback blocking resolves hostnames: names like `localtest.me` or `0` that
  resolve to 127.0.0.1 are blocked just like `127.0.0.1` itself. A blocked
  subresource (image, script) simply fails to load; only a blocked document
  load reports an error.
- Downloads are disabled by default: `Page.setDownloadBehavior` and
  `Browser.setDownloadBehavior` are refused unless the admin enabled downloads,
  and then only with a `downloadPath` inside the caller's whitelisted download
  directory (remote callers: their own staging directory; `behavior: "default"`
  is refused for remote callers). `Target.attachToTarget` must use `flatten: true`.

### Waiting for a dynamic page

`page.goto(url)` waits for load by default. A SPA can still show only a root
while its data loads. Wait for a business-specific signal before taking a snapshot.

```js
await page.goto(url);
await page.waitForSelector("#review-form", { state: "visible", timeout: 30000 });
await page.waitForFunction(() => document.querySelector("#review-form button")?.disabled === false,
  undefined, { timeout: 30000 });
console.log(await page.snapshot());
```

The default Page snapshot uses the viewport. In `scope: "full_page"` and
`"subtree"`, `[offscreen: possibly hidden]` marks content far outside the main
document on the negative axis. Verify the dialog is visible before interacting.
A normal control below the fold may simply need scrolling.

### Local file selection

Enable Agent file uploads in 设置 → 安全. From an authorized NAS account, use
one local regular file per non-REPL round. The CLI opens the file with your UID.
The private copy keeps its basename. Do not copy files into the service account's
directory from your shell or loosen its permissions.

```bash
fn-agent-browser nodejs --upload ./package.fpk <<'JS'
const task = await useTaskSpace("review");
const page = task.page("p1");
await page.setInputFiles('input[type=file]', globalThis.FNAB_UPLOAD_PATH);
console.log("Selected. Checking the site's parse result.");
// Adapt this selector to a NEW result for this file on the target site.
await page.waitForSelector('[data-upload-state="parsed"]', { state: "visible", timeout: 90000 });
globalThis.FNAB_RELEASE_UPLOAD();
JS
```

The CLI reports acknowledged staging bytes and browser selection on stderr
(in the single result document's `stderr` for `--json`). Selection can trigger
a POST. Neither phase confirms site receipt or parsing. After a timeout, reuse
the space and inspect its page or site history before selecting again. Avoid
automatic resubmission. On sites you control, use multipart FormData with
the original File where supported. Reading a large file into a single
ArrayBuffer can exhaust Chromium resources during request interception.
After a browser restart, check the website's server-side records first.

### Listing tasks while an upload runs

- `fn-agent-browser nodejs --spaces-live --json` returns the caller's current
  task list with live tab counts and titles. The JSON envelope's `stdout`
  contains `{"taskSpaces":[...]}`. It does not wake sleeping profiles.
  Each visible profile has a 750 ms CDP budget. Failure to query any profile
  returns `FNAB_SPACES_UNAVAILABLE` without cached data. The local CLI waits
  up to two seconds after connecting, or a shorter configured CLI timeout.
- The following complete local scripts use the same read-only request with
  their usual output formats. A final semicolon is optional. No script runs
  on the bridge. Additional statements, custom SDK paths, upload rounds,
  remote calls and REPL sessions stay in the normal per-caller queue.

```js
await listTaskSpaces()
console.log(await listTaskSpaces())
console.log(JSON.stringify(await listTaskSpaces()))
```

- For compound scripts, move the list check to a separate `--spaces-live`
  call and process its JSON locally. A queued SDK call can return cached
  counts marked `tabInfoCached: true` if a browser is busy.
- `fn-agent-browser nodejs --spaces --json` explicitly requests cached counts
  with `tabInfoCached: true`. Titles are empty and counts can lag. Both list
  options bypass the script queue and apply the same local authorization.

### Staging limits and cleanup

The staging limit is 512 MiB per file and four copies per UID, separate from
the manual takeover limit of 64 MiB. The path is authorized for the current
round only. Call `globalThis.FNAB_RELEASE_UPLOAD()` after the site finishes
reading to remove the copy at round end. Otherwise selected files expire
30 minutes after dispatch to support asynchronous uploads. Unselected files
are discarded on disconnect. Remote callers use files already in their
private directories, including `globalThis.EGO_BROWSER_OUTPUT_DIR`.
`--upload`, `--spaces` and `--spaces-live` are local only.

### Screenshots for local and remote callers

`page.screenshot()` writes a PNG on the NAS and returns its path, which a remote
caller cannot read. Remote callers get base64 PNG by default; local callers can
pass `page.screenshot({ encoding: "base64" })` to get the same (also supports
`fullPage` and `clip`). A caller that passes an explicit `path` gets the
PNG written to that file instead — use a path inside its own output directory
(`globalThis.EGO_BROWSER_OUTPUT_DIR`); paths outside the sandbox fail with an
error instead of being ignored. Authorized non-root local scripts also use a
private output directory. To inspect it or save a screenshot, use
`console.log(globalThis.EGO_BROWSER_OUTPUT_DIR)` and
`await page.screenshot({path: globalThis.EGO_BROWSER_OUTPUT_DIR + "/review.png"})`.
Use base64 to retrieve the image when the shell cannot read the service directory.

`page.fetch()` runs inside the page and obeys browser CORS. For cross-origin data
use `page.fetch()` (same-origin or CORS-enabled endpoints), `page.evaluate()` against
a same-origin API, or `page.cdp("Page.captureScreenshot")`. Node's global `fetch()`
in the script does **not** work for remote callers: since 1.1.0 a remote host runs in
its own network namespace with no network access (`ENETUNREACH` / `EAI_AGAIN`). Local
(uid-authorized) scripts still have the NAS network, but prefer the browser APIs so
the same script works remotely. File uploads and downloads require the administrator to enable them
in 设置 → 安全: `page.setInputFiles`, `page.waitForFileChooser` and
`page.waitForEvent("download")` throw `EGO_NOT_SUPPORTED` while the switches are
off.

## Rules on fnOS

- Login: reuse the persistent profile; do not try to handle credentials unless the site
  shows a login form and a human is expected to take over.
- Takeover: the phone viewer can take control of a TaskSpace at any time. While a human
  holds it, state-changing calls fail with `EGO_TASK_SPACE_USER_IN_CONTROL` — including
  `setRoute` / `clearRoutes` / `handOffTaskSpace` / `claimTaskSpace` / `takeOverTaskSpace`;
  routes installed before the takeover are suspended until the human hands control back,
  so the user's reloads hit the real server. Stop and wait for the human to hand it back.
  A running remote script also receives an immediate notice line on stderr
  (`[fn-agent-browser] "<name>" (id N): user took control ...`), and
  `await waitForAgentControl(spaceName)` / `task.waitForControl()` block until the
  human hands control back.
- Timeouts: one script round has a default 10-minute wall-clock limit; when it expires the
  bridge kills the host and the caller gets `error_code` `FNAB_ROUND_TIMEOUT`. Keep long
  waits inside a round short or split the work into rounds. `page.cdp()` and
  `page.goto()` honor the `timeout` you pass (the bridge does not cut forwarded SDK
  requests short). The bridge does cap its own browser-side CDP calls (frame capture,
  snapshot on a frozen page) at 30 seconds (`FNAB_CDP_TIMEOUT_MS`), and CLI/remote-client
  waiters stop after 11 minutes by default (`FNAB_CLI_TIMEOUT_MS`; timeout error
  code `FNAB_CLI_TIMEOUT`).
  The NAS admin can tune `FNAB_ROUND_TIMEOUT_MS` / `FNAB_CDP_TIMEOUT_MS` /
  `FNAB_EGO_CALL_TIMEOUT_MS` / `FNAB_CLI_TIMEOUT_MS` (`0` disables).
- Not supported in this version: downloads and uploads are off unless enabled in
  设置 → 安全; there is no high-level scroll helper (use `page.mouse.wheel`),
  no `emulateMedia` / `setExtraHTTPHeaders` / `addInitScript`
  high-level helpers (some are reachable with `page.cdp`; remote callers may not
  call `Network.setExtraHTTPHeaders` or `Network.setCookie`, since those can
  forge credentials), and `setViewport({ mobile:
  true })` does not change the user agent or enable touch events (call
  `page.setUserAgent(...)` separately for the UA).
- CLI: `fn-agent-browser --version` prints the version; `--help` lists the
  commands.
- Only one TaskSpace per task; name spaces so they are easy to recognize in the phone UI.
