import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { EventStore, SharedMcpHost, discoverSkills, studioDbPath } from "../dist/index.js";
import { makeTempDir } from "./helpers.mjs";

/** Points os.homedir() at an empty folder, so the real one is never touched. */
function useTempHome(t) {
  const home = makeTempDir(t);
  for (const key of ["HOME", "USERPROFILE"]) {
    const before = process.env[key];
    process.env[key] = home;
    t.after(() => (before === undefined ? delete process.env[key] : (process.env[key] = before)));
  }
  return home;
}

test("conversations saved by 0.4.0 are kept under the new file name, including unwritten log entries", (t) => {
  const dir = path.join(useTempHome(t), ".rebuttal-studio");
  fs.mkdirSync(dir);
  const old = path.join(dir, "hivemind.db");
  const before = new EventStore(old);
  const session = before.createSession("chat", dir);
  before.appendEvent({
    sessionId: session.id, actorId: "user", actorName: "You", type: "user_message", content: "hello", visibility: "shared",
  });
  // Copy while open, as after a crash: the message may be only in the write-ahead log
  const saved = ["", "-wal", "-shm"].filter((e) => fs.existsSync(old + e)).map((e) => [e, fs.readFileSync(old + e)]);
  before.close();
  for (const [ext, data] of saved) fs.writeFileSync(old + ext, data);

  const current = path.join(dir, "rebuttal.db");
  assert.equal(studioDbPath(), current);
  assert.equal(fs.existsSync(old), false);
  const after = new EventStore(current);
  assert.equal(after.listEvents(session.id)[0].content, "hello");
  after.close();
});

test("an existing database is never replaced by the old one", (t) => {
  const dir = path.join(useTempHome(t), ".rebuttal-studio");
  fs.mkdirSync(dir);
  for (const f of ["hivemind.db", "rebuttal.db"]) fs.writeFileSync(path.join(dir, f), f);
  assert.equal(studioDbPath(), path.join(dir, "rebuttal.db"));
  assert.equal(fs.readFileSync(path.join(dir, "rebuttal.db"), "utf8"), "rebuttal.db");
});

test("skills and MCP servers load from the project folder", (t) => {
  useTempHome(t);
  const ws = makeTempDir(t);
  const dir = path.join(ws, ".rebuttal", "skills", "mine");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: mine\ndescription: d\n---\n");
  fs.writeFileSync(path.join(ws, ".rebuttal", "mcp.json"), JSON.stringify({ mcpServers: { db: { command: "x" } } }));
  assert.deepEqual(discoverSkills(ws).map((s) => s.name), ["mine"]);
  assert.equal(new SharedMcpHost().loadConfigs(ws)[0].command, "x");
});
