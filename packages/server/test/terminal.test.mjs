import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import WebSocket from "ws";
import { startStudioServer } from "../dist/index.js";

const PORT = 45318;
const ORIGIN = `http://127.0.0.1:${PORT}`;
let dir;
let server;
let session;

before(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rebuttal-terminal-test-")));
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) process.env[key] = dir;
  fs.mkdirSync(path.join(dir, "ws"));
  server = await startStudioServer({ port: PORT, dbPath: path.join(dir, "test.db") });
  session = server.orchestrator.createSession("t", path.join(dir, "ws"));
});

after(async () => {
  await server?.app.close();
  server?.orchestrator.store.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  // node-pty leaves a worker's message port open after its shell has exited
  setTimeout(() => process.exit(), 500).unref();
});

/** Resolves to the HTTP status that refused the connection, or 101 when it opened. */
function connectStatus(urlPath, origin) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}${urlPath}`, origin ? { origin } : {});
    ws.on("open", () => (ws.close(), resolve(101)));
    ws.on("unexpected-response", (_req, res) => (res.destroy(), resolve(res.statusCode)));
    ws.on("error", reject);
  });
}

function openTerminal() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/terminal?sessionId=${session.id}`, { origin: ORIGIN });
  const term = { ws, output: "" };
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw);
    if (msg.type === "output") term.output += msg.data;
  });
  term.send = (msg) => ws.send(JSON.stringify(msg));
  term.until = async (re) => {
    const deadline = Date.now() + 20_000;
    while (!re.test(term.output)) {
      if (Date.now() > deadline) throw new Error(`No ${re} in: ${term.output}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  return new Promise((resolve) => ws.on("open", () => resolve(term)));
}

test("websites cannot read live events or reach the terminal", async () => {
  const terminal = `/ws/terminal?sessionId=${session.id}`;
  assert.equal(await connectStatus("/ws", "https://evil.com"), 403);
  assert.equal(await connectStatus("/ws", ORIGIN), 101);
  for (const origin of ["https://evil.com", "http://localhost:9999", undefined]) {
    assert.equal(await connectStatus(terminal, origin), 403, String(origin));
  }
});

test("the terminal runs in the workspace and survives closing the panel", async () => {
  const first = await openTerminal();
  first.send({ type: "input", data: "echo out-$(40+2); echo marker > made.txt\r" });
  await first.until(process.platform === "win32" ? /out-42/ : /out-/);
  for (let i = 0; i < 100 && !fs.existsSync(path.join(dir, "ws", "made.txt")); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(fs.existsSync(path.join(dir, "ws", "made.txt")));
  first.ws.close();

  const second = await openTerminal();
  await second.until(/out-/); // earlier output is replayed
  second.send({ type: "restart" });
  second.output = "";
  second.send({ type: "input", data: "echo again\r" });
  await second.until(/again/);
  assert.doesNotMatch(second.output, /out-/);
  second.ws.close();
});
