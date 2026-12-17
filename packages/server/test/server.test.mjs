import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { makeFakeCli } from "../../core/test/helpers.mjs";
import { api } from "../../web/src/api.ts";
import { startStudioServer } from "../dist/index.js";

const PORT = 45317;
let dir;
let server;
let session;
let startupMs;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rebuttal-server-test-"));
  // Isolate from the developer's real config and installed CLIs.
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATH"]) process.env[key] = dir;
  fs.mkdirSync(path.join(dir, "ws", "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "ws-secret"));
  fs.writeFileSync(path.join(dir, "ws", "src", "a.txt"), "hello");
  fs.writeFileSync(path.join(dir, "ws-secret", "s.txt"), "TOPSECRET");
  // Installed agy whose quota lookup is slow (found via %LOCALAPPDATA%/agy/bin)
  makeFakeCli(path.join(dir, "agy", "bin"), "agy", "await new Promise((r) => setTimeout(r, 4000));");
  const startedAt = Date.now();
  server = await startStudioServer({ port: PORT, dbPath: path.join(dir, "test.db") });
  startupMs = Date.now() - startedAt;
  session = server.orchestrator.createSession("t", path.join(dir, "ws"));
});

after(async () => {
  await server?.app.close();
  server?.orchestrator.store.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function get(urlPath, host) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port: PORT, path: urlPath, agent: false, headers: { host } }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      })
      .on("error", reject);
  });
}

const local = `127.0.0.1:${PORT}`;
const fsUrl = (kind, query) => `/api/sessions/${session.id}/fs/${kind}?${new URLSearchParams(query)}`;

test("file explorer refuses sibling directories sharing the workspace prefix", async () => {
  assert.equal((await get(fsUrl("read", { path: "../ws-secret/s.txt" }), local)).status, 404);
  assert.equal((await get(fsUrl("list", { dir: "../ws-secret" }), local)).status, 400);
});

test("file explorer serves files inside the workspace", async () => {
  const read = await get(fsUrl("read", { path: "src/a.txt" }), local);
  assert.equal(JSON.parse(read.body).content, "hello");
  assert.equal((await get(fsUrl("list", {}), local)).status, 200);
});

test("requests with a foreign Host header are rejected (DNS rebinding)", async () => {
  for (const host of [`evil.com:${PORT}`, `127.0.0.1.evil.com:${PORT}`, `localhost.evil.com`]) {
    assert.equal((await get("/api/sessions", host)).status, 403, host);
  }
});

test("loopback Host headers are accepted", async () => {
  for (const host of [local, `localhost:${PORT}`, "localhost:5173", `[::1]:${PORT}`]) {
    assert.equal((await get("/api/sessions", host)).status, 200, host);
  }
});

test("startup and usage requests do not wait for the agy quota lookup", async () => {
  const agy = server.orchestrator.listAvailability().find((a) => a.agentId === "agy-cli");
  assert.equal(agy.available, true);
  assert.ok(startupMs < 3000, `startup took ${startupMs}ms`);
  const startedAt = Date.now();
  assert.equal((await get("/api/usage", local)).status, 200);
  assert.ok(Date.now() - startedAt < 1000);
});

test("the web client can delete projects, agents and MCP servers", async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => realFetch(`http://${local}${url}`, init);
  t.after(() => (globalThis.fetch = realFetch));
  const { project } = await api.openProject(path.join(dir, "ws-secret"));
  assert.equal((await api.deleteProject(project.id)).ok, true);
  assert.equal((await api.deleteAgent("qwen-cli")).ok, true);
  assert.deepEqual(await api.removeMcp("missing"), { servers: [] });
});

test("images can be previewed, other binaries and outside paths cannot", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  fs.writeFileSync(path.join(dir, "ws", "c.png"), png);
  fs.writeFileSync(path.join(dir, "ws-secret", "c.png"), png);
  const ok = await fetch(`http://${local}${fsUrl("raw", { path: path.join(dir, "ws", "c.png") })}`);
  assert.equal(ok.headers.get("content-type"), "image/png");
  assert.match(ok.headers.get("content-security-policy"), /sandbox/);
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), png);
  assert.equal((await get(fsUrl("raw", { path: "../ws-secret/c.png" }), local)).status, 404);
  assert.equal((await get(fsUrl("raw", { path: "src/a.txt" }), local)).status, 415);
});

test("a file from a removed worktree is previewed from the workspace", async () => {
  const gone = path.join(dir, "ws", ".rebuttal", "worktrees", "claude-1", "src", "a.txt");
  assert.equal(JSON.parse((await get(fsUrl("read", { path: gone }), local)).body).content, "hello");
});

test("the web client edits the lineup of a project and of a room; bad input is refused", async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => realFetch(`http://${local}${url}`, init);
  t.after(() => (globalThis.fetch = realFetch));
  const { projectId } = session;
  const saved = await api.saveLineup("sessions", session.id, [
    { agentId: "claude-cli", handle: "opus" },
    { agentId: "claude-cli", handle: "opus" },
  ]);
  assert.deepEqual(saved.members.map((m) => m.handle), ["opus", "opus-2"]);
  assert.deepEqual(await api.getLineup("sessions", session.id), saved);
  assert.equal((await api.getLineup("projects", projectId)).custom, false);
  await assert.rejects(api.saveLineup("projects", projectId, [{ agentId: "nope" }]), /400.*Unknown agent/);
  assert.ok((await api.listModels("claude-cli")).models.some((m) => m.id === "opus"));
});

test("Git status and permission are served, and unknown values are refused", async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => realFetch(`http://${local}${url}`, init);
  t.after(() => (globalThis.fetch = realFetch));
  assert.equal((await api.getGitStatus(session.id)).status, null); // the workspace is not a repository
  assert.equal((await api.getApprovals()).gitPermission, "view");
  await api.setGitPermission("sync");
  assert.equal((await api.getApprovals()).gitPermission, "sync");
  await assert.rejects(api.setGitPermission("everything"), /400/);
  assert.equal((await api.syncGit(session.id, "pull")).ok, false);
  assert.ok((await api.listPullRequests(session.id)).error);
});

test("a folder that does not exist is not added as a project", async () => {
  const open = (p) =>
    fetch(`http://${local}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: p }),
    });
  const count = server.orchestrator.listProjects().length;
  for (const p of [path.join(dir, "missing"), path.join(dir, "ws", "src", "a.txt")]) {
    const res = await open(p);
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /Folder not found/);
  }
  assert.equal(server.orchestrator.listProjects().length, count);
});
