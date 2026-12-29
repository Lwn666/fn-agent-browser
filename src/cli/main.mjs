import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import net from "node:net";
import { inspect } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJsonLineReader, writeJsonLine } from "../shared/ndjson.mjs";
import { socketPath } from "../shared/paths.mjs";

// F2: a closed output pipe (`... | head -1`) must end the process quietly
// instead of printing an unhandled EPIPE stack.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error) => {
    if (error && error.code === "EPIPE") process.exit(0);
  });
}

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const defaultSdkPath = path.join(root, "vendor/ego-sdk/index.js");
const bridgeMain = path.resolve(here, "../bridge/main.mjs");

// D1: the CLI must not wait forever for a bridge/host that stopped answering.
const DEFAULT_CLI_TIMEOUT_MS = 11 * 60 * 1000;
function cliTimeoutMs() {
  const raw = process.env.FNAB_CLI_TIMEOUT_MS;
  if (raw === undefined || raw === "") return DEFAULT_CLI_TIMEOUT_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_CLI_TIMEOUT_MS;
}

const USAGE = `fn-agent-browser — drive a headless browser on fnOS from an agent

Usage:
  fn-agent-browser nodejs [--sdk-path <bundle>]   run the script on stdin
  fn-agent-browser nodejs -e "<script>" | <file>  run inline code or a file
  fn-agent-browser nodejs --remote host:port --token <token>
  fn-agent-browser nodejs --json                  emit one JSON result document
  fn-agent-browser nodejs --upload FILE -e ...   local file as globalThis.FNAB_UPLOAD_PATH
  fn-agent-browser nodejs --spaces-live           fresh local task list or bounded error
  fn-agent-browser nodejs --spaces                local cached task list, bypass script queue
  fn-agent-browser nodejs --repl                  run one script per input line on one connection
  fn-agent-browser token list|create <name>|revoke <id>
                                                  manage remote agent tokens
  fn-agent-browser skill [--sdk] [--sdk-path <bundle>]
                                                  print the fnOS usage guide (--sdk: full API)
  fn-agent-browser mcp --stdio --remote host:port --token <token>
                                                  run the MCP server (stdio transport) for MCP clients
  fn-agent-browser --version                      print the CLI version
  fn-agent-browser help                           show this text

Remote agents need a token created on the app page (授权 → 远程 Agent 令牌).
The token can also be passed as FNAB_TOKEN; --remote defaults to FNAB_REMOTE.
`;

function connectOnce() {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath());
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

async function ensureBridge() {
  try {
    return await connectOnce();
  } catch {
    // not running yet
  }
  if (process.env.FNAB_NO_AUTOSTART === "1") {
    throw new Error(`bridge is not running at ${socketPath()}; start the fn-agent-browser app first`);
  }
  const child = spawn(process.execPath, [bridgeMain], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  let spawnError;
  child.once("error", (error) => { spawnError = error; });
  child.unref();
  // D1: cold-starting the bridge can include launching Chrome on a busy NAS;
  // wait up to 30s before giving up.
  for (let i = 0; i < 600; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      return await connectOnce();
    } catch {
      if (spawnError) throw spawnError;
      // A concurrent starter may lose the lock and exit 0 while the winner
      // is still booting. Only stop waiting for an actual startup failure.
      if (child.signalCode || (child.exitCode !== null && child.exitCode !== 0)) {
        throw new Error(`bridge exited before startup (exit=${child.exitCode ?? child.signalCode}); check the bridge logs and Chromium installation`);
      }
    }
  }
  throw new Error(`bridge did not start at ${socketPath()}`);
}

async function readStdin() {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

function parseSdkPathArgs(args) {
  let sdkPath = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--sdk-path" && i + 1 < args.length) {
      sdkPath = path.resolve(args[++i]);
    } else {
      return { error: true };
    }
  }
  return { error: false, sdkPath };
}

function parseRemoteAddr(value) {
  const text = String(value || "").trim();
  const index = text.lastIndexOf(":");
  if (index <= 0) return null;
  const host = text.slice(0, index).replace(/^\[|\]$/g, "");
  const port = Number(text.slice(index + 1));
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

async function connectRemote(addr, token) {
  return await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: addr.host, port: addr.port });
    let settled = false;
    const timer = setTimeout(
      () => fail(new Error("remote bridge did not accept the token within 10s")),
      10000,
    );
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    createJsonLineReader(socket, (msg) => {
      if (settled) return;
      if (msg.type === "fatal") return fail(new Error(msg.message || "authentication failed"));
      if (msg.type !== "authed") return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener("error", fail);
      resolve(socket);
    });
    socket.once("error", fail);
    socket.once("connect", () => writeJsonLine(socket, { type: "auth", token, client: "cli" }));
  });
}

async function readVersion() {
  for (const file of [path.join(root, "version.txt"), path.join(root, "fpk/manifest")]) {
    try {
      const text = await readFile(file, "utf8");
      const m = text.match(/^version\s*=\s*(\S+)/m) || text.match(/^v?(\d+\.\d+\.\d+\S*)$/m);
      if (m) return m[1];
    } catch {
      // next
    }
  }
  return "unknown";
}

async function runNodejs(args) {
  // --json callers must always get exactly one JSON document on stdout, even
  // when the run fails before a connection is made (usage, token, bridge).
  const wantJson = args.includes("--json");
  const startedAt = Date.now();
  let remote = process.env.FNAB_REMOTE || "";
  let token = process.env.FNAB_TOKEN || "";
  let evalCode = null;
  let scriptFile = null;
  let json = false;
  let repl = false;
  let upload = null, spaces = null;
  const rest = [];
  const fail = (message, code, errorCode, stderrText) => {
    if (wantJson) {
      const text = stderrText === undefined ? `${message}\n` : stderrText;
      const doc = {
        ok: false,
        code,
        durationMs: Date.now() - startedAt,
        mode: remote ? "remote" : "local",
        stdout: "",
        stderr: text.endsWith("\n") ? text : `${text}\n`,
        error: message,
        errorCode,
      };
      process.stdout.write(`${JSON.stringify(doc)}\n`);
      return code;
    }
    process.stderr.write(stderrText === undefined ? `${message}\n` : stderrText);
    return code;
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--json") json = true;
    else if (args[i] === "--spaces" && !spaces) spaces = "cached";
    else if (args[i] === "--spaces-live" && !spaces) spaces = "live";
    else if (args[i] === "--upload" && upload === null && i + 1 < args.length) upload = args[++i];
    else if (args[i] === "--repl") repl = true;
    else if (args[i] === "--remote" && i + 1 < args.length) remote = args[++i];
    else if (args[i] === "--token" && i + 1 < args.length) token = args[++i];
    else if ((args[i] === "-e" || args[i] === "--eval") && i + 1 < args.length) evalCode = args[++i];
    else if (args[i] === "--sdk-path" && i + 1 < args.length) rest.push(args[i], args[++i]);
    else if (args[i] === "--remote" || args[i] === "--token" || args[i] === "-e" || args[i] === "--eval" || args[i] === "--sdk-path") {
      return fail(`${args[i]} needs a value`, 2, "CLI_USAGE", USAGE);
    }
    else if (args[i].startsWith("-")) return fail(`unknown option: ${args[i]}`, 2, "CLI_USAGE", USAGE);
    else if (scriptFile === null) scriptFile = args[i];
    else return fail(`unexpected argument: ${args[i]}`, 2, "CLI_USAGE", USAGE);
  }
  if ((spaces || upload !== null) && (remote || repl || (spaces && (upload !== null || evalCode !== null || scriptFile !== null)))) {
    return fail("--spaces, --spaces-live and --upload require separate local non-REPL calls; list options take no script", 2, "CLI_USAGE");
  }
  if (evalCode !== null && scriptFile !== null) {
    return fail("cannot combine -e with a script file; pass one or the other", 2, "CLI_USAGE");
  }
  if (repl && (evalCode !== null || scriptFile !== null)) {
    return fail("--repl cannot be combined with -e or a script file", 2, "CLI_USAGE");
  }
  const parsed = parseSdkPathArgs(rest);
  if (parsed.error) return fail("--sdk-path needs a bundle path", 2, "CLI_USAGE", USAGE);
  let script = "";
  if (evalCode !== null) script = evalCode;
  else if (scriptFile !== null) {
    try { script = await readFile(path.resolve(scriptFile), "utf8"); }
    catch (error) { return fail(`cannot read script file: ${error.message}`, 2, "CLI_USAGE"); }
  } else if (!repl && !spaces) {
    script = await readStdin();
  }
  if (!spaces && !repl && !script.trim()) {
    return fail("no script given (use stdin, -e \"<code>\" or a script file)", 2, "CLI_USAGE");
  }
  // Compile only these complete, fixed statements to a read-only RPC.
  // Never send user code to a second host or execute it inside the bridge.
  if (!spaces && !remote && !repl && !parsed.sdkPath && upload === null) {
    switch (script.trim().replace(/;$/, "").trimEnd()) {
      case "await listTaskSpaces()": spaces = "silent"; break;
      case "console.log(await listTaskSpaces())": spaces = "inspect"; break;
      case "console.log(JSON.stringify(await listTaskSpaces()))": spaces = "array"; break;
    }
  }
  // In remote mode an explicit --sdk-path refers to a file on THIS machine,
  // so without one we send null and let the host use its bundled SDK.
  const sdkPath = parsed.sdkPath || (remote ? null : defaultSdkPath);
  let socket;
  if (remote) {
    const addr = parseRemoteAddr(remote);
    if (!addr) {
      return fail(`invalid remote address: ${remote} (expected host:port)`, 2, "CLI_USAGE");
    }
    if (!token) {
      return fail("remote mode needs a token (--token or FNAB_TOKEN)", 2, "CLI_USAGE");
    }
    try {
      socket = await connectRemote(addr, token);
    } catch (error) {
      return fail(error.message, 1, "CLI_CONNECT_FAILED");
    }
  } else {
    try {
      socket = await ensureBridge();
    } catch (error) {
      return fail(error.message, 1, "CLI_CONNECT_FAILED");
    }
  }
  if (repl) return await runRepl(socket, sdkPath, json, remote ? "remote" : "local");
  let source, size, offset = 0, lastReport = 0;
  if (upload !== null) {
    try {
      source = await open(upload, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await source.stat();
      if (!stat.isFile()) throw new Error("expected a regular file");
      size = stat.size;
    } catch (error) {
      await source?.close();
      socket.destroy();
      return fail("cannot stage upload: " + error.message, 1, "CLI_UPLOAD");
    }
  }
  const collected = { stdout: "", stderr: "" };
  return await new Promise((resolve) => {
    let invalid = false;
    let protocolError = null;
    let finished = false;
    let waitTimer = null;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      if (waitTimer) {
        clearTimeout(waitTimer);
        waitTimer = null;
      }
      void source?.close().catch(() => {});
      if (source || spaces) socket.destroy();
      else socket.end();
      if (!json) {
        resolve(result.code);
        return;
      }
      const doc = {
        ok: result.code === 0,
        code: result.code,
        durationMs: Date.now() - startedAt,
        mode: remote ? "remote" : "local",
        stdout: collected.stdout,
        stderr: collected.stderr,
        ...(result.failure ? { error: result.failure.message, errorCode: result.failure.errorCode } : {}),
        ...(protocolError ? { protocolError } : {}),
      };
      process.stdout.write(`${JSON.stringify(doc)}\n`);
      resolve(result.code);
    };
    const report = chunk => {
      collected.stderr += chunk;
      if (!json) process.stderr.write(chunk);
    };
    let submitted = false;
    const run = () => {
      if (submitted) return;
      submitted = true;
      writeJsonLine(socket, { type: "run", sdkPath, script });
    };
    async function advance(bytes) {
      if (finished || submitted || bytes !== offset) return;
      if (bytes === size || bytes - lastReport >= 16 * 1024 ** 2) {
        report(`[upload] staged ${bytes}/${size} bytes on NAS\n`);
        lastReport = bytes;
      }
      if (bytes === size) {
        report("[upload] submitting script; check site status before any retry\n");
        run();
        return;
      }
      const buf = Buffer.alloc(Math.min(256 * 1024, size - bytes));
      const { bytesRead } = await source.read(buf);
      if (!bytesRead) throw new Error("source truncated");
      offset += bytesRead;
      if (!finished) writeJsonLine(socket, { type: "stageChunk", data: buf.subarray(0, bytesRead).toString("base64") });
    }
    createJsonLineReader(
      socket,
      (msg) => {
        if (msg.type === "spaces" && spaces) {
          if (!msg.ok) {
            report(msg.message + "\n");
            finish({ code: 1, failure: { message: msg.message, errorCode: msg.code } });
            return;
          }
          const list = msg.value.taskSpaces;
          if (spaces === "inspect") collected.stdout = inspect(list, { depth: 6, breakLength: Infinity, compact: true }) + "\n";
          else if (spaces !== "silent") collected.stdout = JSON.stringify(spaces === "array" ? list : msg.value) + "\n";
          if (!json) process.stdout.write(collected.stdout);
          finish({ code: 0 });
        } else if (msg.type === "staged" && source) {
          advance(msg.bytes).catch(error => {
            report(error.message + "\n");
            finish({ code: 1, failure: { message: error.message, errorCode: "CLI_UPLOAD" } });
          });
        } else if (msg.type === "out") {
          collected[msg.stream === "stderr" ? "stderr" : "stdout"] += msg.chunk;
          if (!json) (msg.stream === "stderr" ? process.stderr : process.stdout).write(msg.chunk);
        } else if (msg.type === "done") {
          if (source && msg.code !== 0) report("[upload] script failed; inspect site state before any retry\n");
          finish({ code: invalid ? 1 : msg.code, failure: msg.failure });
        } else if (msg.type === "fatal") {
          if (json) collected.stderr += `${msg.message}\n`;
          else process.stderr.write(`${msg.message}\n`);
          finish({ code: 1, failure: { message: msg.message, errorCode: "EGO_OPERATION_FAILED" } });
        }
      },
      (info) => {
        if (info && info.overflow) {
          invalid = true;
          protocolError = info.message;
          if (!json) process.stderr.write(`protocol error: ${info.message}\n`);
        }
      },
    );
    socket.on("close", () => finish({ code: invalid ? 1 : 1 }));
    const configured = cliTimeoutMs();
    const limit = spaces ? Math.min(configured || 2000, 2000) : configured;
    if (limit > 0) {
      waitTimer = setTimeout(() => {
        const message = `round timed out after ${limit}ms waiting for the bridge`;
        if (json) collected.stderr += `${message}\n`;
        else process.stderr.write(`${message}\n`);
        finish({ code: 1, failure: { message, errorCode: "FNAB_CLI_TIMEOUT" } });
      }, limit);
      waitTimer.unref?.();
    }
    if (source) writeJsonLine(socket, { type: "stage", name: path.basename(upload), size });
    else if (spaces) writeJsonLine(socket, { type: spaces === "cached" ? "spaces" : "spacesLive" });
    else run();
  });
}

/**
 * Long-lived client: one connection, one script per input line. Each line is
 * sent as its own round; output is written before the next line is read. A line
 * starting with "exit" or EOF ends the session.
 */
async function runRepl(socket, sdkPath, json, mode) {
  const readline = await import("node:readline");
  let round = null;
  let closed = false;
  let exitCode = 0;
  let rl = null;
  const settle = (code, failure) => {
    const r = round;
    round = null;
    if (r) {
      if (r.timer) clearTimeout(r.timer);
      r.resolve({ code, out: r.out, err: r.err, failure: failure || null, startedAt: r.startedAt });
    }
  };
  createJsonLineReader(
    socket,
    (msg) => {
      if (msg.type === "out") {
        if (round) {
          if (msg.stream === "stderr") round.err += msg.chunk;
          else round.out += msg.chunk;
        }
        if (!json) (msg.stream === "stderr" ? process.stderr : process.stdout).write(msg.chunk);
      } else if (msg.type === "done") {
        settle(msg.code, msg.failure);
      } else if (msg.type === "fatal") {
        if (json) {
          if (round) round.err += `${msg.message}\n`;
        } else {
          process.stderr.write(`${msg.message}\n`);
        }
        closed = true;
        settle(1, { message: msg.message, errorCode: "EGO_OPERATION_FAILED" });
      }
    },
    (info) => {
      if (info && info.overflow) {
        if (json) {
          if (round) round.err += `protocol error: ${info.message}\n`;
        } else {
          process.stderr.write(`protocol error: ${info.message}\n`);
        }
      }
    },
  );
  socket.on("close", () => {
    closed = true;
    settle(1, { message: "connection closed", errorCode: null });
  });
  rl = readline.createInterface({ input: process.stdin, terminal: false });
  for await (const rawLine of rl) {
    if (closed) break;
    const line = rawLine.trim();
    if (!line) continue;
    if (line === ".exit" || line === "exit") break;
    const result = await new Promise((resolve) => {
      round = { resolve, out: "", err: "", startedAt: Date.now(), timer: null };
      const limit = cliTimeoutMs();
      if (limit > 0) {
        round.timer = setTimeout(() => {
          if (!round) return;
          const message = `round timed out after ${limit}ms waiting for the bridge`;
          if (json) round.err += `${message}\n`;
          else process.stderr.write(`${message}\n`);
          settle(1, { message, errorCode: "FNAB_CLI_TIMEOUT" });
          // Z18: the bridge still owes us a late `done` for this round; keeping
          // the connection would attribute it to the next input line. Drop the
          // connection and end the REPL with a failure code.
          exitCode = 1;
          closed = true;
          try { socket.destroy(); } catch { /* ignore */ }
          try { rl?.close(); } catch { /* ignore */ }
        }, limit);
        round.timer.unref?.();
      }
      writeJsonLine(socket, { type: "run", sdkPath, script: line });
    });
    if (json) {
      const doc = {
        ok: result.code === 0,
        code: result.code,
        durationMs: Date.now() - result.startedAt,
        mode,
        stdout: result.out,
        stderr: result.err,
        ...(result.failure ? { error: result.failure.message, errorCode: result.failure.errorCode } : {}),
      };
      process.stdout.write(`${JSON.stringify(doc)}\n`);
    }
  }
  rl.close();
  try { socket.end(); } catch { /* ignore */ }
  return exitCode;
}

// ---- token management (G2) -------------------------------------------------
// Tokens are managed through the app's gateway API. A local admin reaches it
// through the bridge socket; the gateway still enforces the admin header, which
// this CLI sets only for an explicit local admin call.

let gatewaySeq = 0;
async function gatewayRequest(socket, method, apiPath, body) {
  return await new Promise((resolve, reject) => {
    const id = ++gatewaySeq;
    const timer = setTimeout(() => reject(new Error("gateway request timed out")), 10000);
    createJsonLineReader(
      socket,
      (msg) => {
        if (msg.type === "gatewayResult" && msg.id === id) {
          clearTimeout(timer);
          resolve({ status: msg.status, body: msg.body || {} });
        } else if (msg.type === "fatal") {
          clearTimeout(timer);
          reject(new Error(msg.message || "gateway request failed"));
        }
      },
      () => {},
    );
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    writeJsonLine(socket, { type: "gateway", id, method, path: apiPath, body });
  });
}

function runMcp(args) {
  if (args.includes("--json")) {
    process.stderr.write("--json does not apply to the mcp command; it speaks JSON-RPC on stdio\n");
    return 2;
  }
  const script = path.join(root, "fnab-mcp.mjs");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: "inherit" });
    child.on("exit", (code, signal) => resolve(code === null ? (signal ? 1 : 0) : code));
    child.on("error", (error) => {
      process.stderr.write(`failed to start MCP server: ${error.message}\n`);
      resolve(1);
    });
  });
}

async function runToken(args) {
  const [action, ...rest] = args;
  const usage = "usage: fn-agent-browser token list | create <name> | revoke <id>\n";
  if (action === "--remote" || action === "--token" || rest.some((a) => a === "--remote" || a === "--token")) {
    process.stderr.write("token management runs on this NAS only; --remote/--token are not accepted here\n");
    return 2;
  }
  if (!action) {
    process.stderr.write(usage);
    return 2;
  }
  const socket = await ensureBridge().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    return null;
  });
  if (!socket) return 1;
  try {
    if (action === "list") {
      const res = await gatewayRequest(socket, "GET", "/api/state");
      if (res.status !== 200) {
        process.stderr.write(`gateway error ${res.status}: ${JSON.stringify(res.body)}\n`);
        return 1;
      }
      const tokens = res.body.tokens || [];
      for (const token of tokens) {
        process.stdout.write(`${token.id}\t${token.name}\tcreated ${token.createdAt}\tlast used ${token.lastUsedAt || "never"}\n`);
      }
      if (tokens.length === 0) process.stdout.write("no tokens\n");
      return 0;
    }
    if (action === "create") {
      const name = rest.join(" ").trim() || "remote agent";
      const res = await gatewayRequest(socket, "POST", "/api/tokens", { name });
      if (res.status !== 200 || !res.body.token) {
        process.stderr.write(`gateway error ${res.status}: ${JSON.stringify(res.body)}\n`);
        return 1;
      }
      process.stdout.write(`${res.body.token}\n`);
      process.stderr.write(`token "${res.body.name}" created; it is shown only once\n`);
      return 0;
    }
    if (action === "revoke") {
      const id = rest[0];
      if (!id) {
        process.stderr.write(usage);
        return 2;
      }
      const res = await gatewayRequest(socket, "DELETE", `/api/tokens/${encodeURIComponent(id)}`);
      if (res.status !== 200) {
        process.stderr.write(`gateway error ${res.status}: ${JSON.stringify(res.body)}\n`);
        return 1;
      }
      process.stdout.write(`revoked ${id}\n`);
      return 0;
    }
    process.stderr.write(usage);
    return 2;
  } finally {
    socket.destroy();
  }
}

async function runSkill(args) {
  const sdk = args.includes("--sdk");
  const rest = args.filter((a) => a !== "--sdk");
  const parsed = parseSdkPathArgs(rest);
  if (parsed.error) {
    process.stderr.write(USAGE);
    return 2;
  }
  parsed.sdkPath = parsed.sdkPath || defaultSdkPath;
  const sdkDir = path.dirname(parsed.sdkPath);
  const sdkGuideDir = path.join(sdkDir, "ego-browser");
  const sdkGuide = path.join(sdkGuideDir, "SKILL.md");
  const localGuide = path.join(root, "skill/SKILL.md");
  if (parsed.sdkPath !== defaultSdkPath) {
    process.stdout.write(`[ego-browser:skill] source=sdk-path dir=${sdkGuideDir}\n`);
  }
  if (!sdk) {
    try {
      process.stdout.write(await readFile(localGuide, "utf8"));
      process.stdout.write(`\n[fn-agent-browser:skill] full SDK reference: fn-agent-browser skill --sdk\n`);
      return 0;
    } catch {
      // fall through to the SDK guide
    }
  }
  try {
    process.stdout.write(await readFile(sdkGuide, "utf8"));
    return 0;
  } catch {
    process.stderr.write(`usage guide not found: ${sdkGuide}\n`);
    return 1;
  }
}

function jsonCliError(message, code) {
  const doc = {
    ok: false,
    code,
    durationMs: 0,
    mode: process.env.FNAB_REMOTE ? "remote" : "local",
    stdout: "",
    stderr: `${message}\n`,
    error: message,
    errorCode: "CLI_USAGE",
  };
  process.stdout.write(`${JSON.stringify(doc)}\n`);
  return code;
}

export async function main(argv) {
  // `fn-agent-browser --json nodejs …` is accepted as a shorthand for the
  // documented `nodejs --json`; other unknown commands still emit a JSON
  // document when --json was requested, so stdout is never empty for callers.
  if (argv[0] === "--json") {
    if (argv[1] === "nodejs") return runNodejs(["--json", ...argv.slice(2)]);
    if (argv[1] && ["token", "skill", "--version", "-v", "help", "--help", "-h"].includes(argv[1])) {
      return jsonCliError(`--json only applies to the nodejs command; run "fn-agent-browser ${argv.slice(1).join(" ")}" without --json`, 2);
    }
    return jsonCliError(argv[1] === undefined ? "Unknown command: --json" : `Unknown command: ${argv[1]}`, 2);
  }
  const [cmd, ...rest] = argv;
  const wantsJson = rest.includes("--json");
  if (cmd === "--version" || cmd === "-v" || cmd === "help" || cmd === "-h" || cmd === "--help" || !cmd) {
    if (wantsJson) {
      // Same rule as `--json --version`: --json belongs to the nodejs command.
      return jsonCliError(`--json only applies to the nodejs command; run "fn-agent-browser ${cmd === "-v" ? "--version" : cmd || "help"}" without --json`, 2);
    }
    if (cmd === "--version" || cmd === "-v") {
      process.stdout.write(`${await readVersion()}\n`);
      return 0;
    }
    process.stdout.write(USAGE);
    return 0;
  }
  if (cmd === "skill" || cmd === "token") {
    if (rest.includes("--json")) {
      return jsonCliError(`--json only applies to the nodejs command; run "fn-agent-browser ${cmd} ..." without --json`, 2);
    }
  }
  if (cmd === "skill") return runSkill(rest);
  if (cmd === "token") return runToken(rest);
  if (cmd === "mcp") return runMcp(rest);
  if (cmd === "nodejs") return runNodejs(rest);
  if (rest.includes("--json")) return jsonCliError(`Unknown command: ${cmd}`, 2);
  process.stderr.write(`Unknown command: ${cmd}\n${USAGE}`);
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
