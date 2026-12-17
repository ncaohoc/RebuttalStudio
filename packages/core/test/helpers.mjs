import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { StudioOrchestrator } from "../dist/index.js";

export function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rebuttal-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

export async function waitFor(check, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Local OpenAI-compatible endpoint; `reply(body)` returns the assistant message. */
export async function startFakeOpenAi(t, reply) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = JSON.parse(raw);
      requests.push(body);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", ...reply(body) } }] }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

export function apiAgent(baseUrl, overrides = {}) {
  return {
    id: "fake-api",
    name: "Fake API",
    handle: "fake",
    color: "#fff",
    enabled: true,
    driver: "api",
    provider: "openai-compatible",
    baseUrl,
    apiKey: "test",
    model: "fake",
    ...overrides,
  };
}

/** Creates an executable wrapper (.cmd on Windows, sh elsewhere) around a Node script. */
export function makeFakeCli(dir, name, script) {
  fs.mkdirSync(dir, { recursive: true });
  const js = path.join(dir, `${name}.mjs`);
  // Each Claude Code run is followed by a quota lookup, which tests that record their runs should not see
  fs.writeFileSync(js, `if (process.argv.includes("/usage")) process.exit(0);\n${script}`);
  if (process.platform === "win32") {
    const cmd = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(cmd, `@"${process.execPath}" "%~dp0${name}.mjs" %*\r\n`);
    return cmd;
  }
  const sh = path.join(dir, name);
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  return sh;
}

/** Runs git with a fixed identity, independent of the developer's configuration. */
export function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function initRepo(dir, files = { "readme.txt": "base" }) {
  git(dir, "init", "-q");
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"], ["core.autocrlf", "false"]]) git(dir, "config", k, v);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
}

export function setup(t) {
  let orchestrator;
  t.after(() => orchestrator.store.close()); // must run before the temp dir is removed
  const dir = makeTempDir(t);
  const workspace = path.join(dir, "ws");
  fs.mkdirSync(workspace);
  orchestrator = new StudioOrchestrator(path.join(dir, "test.db"));
  const session = orchestrator.createSession("test", workspace);
  return { dir, workspace, orchestrator, session };
}
