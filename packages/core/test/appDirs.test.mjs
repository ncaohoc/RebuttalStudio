import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { EventStore, SharedMcpHost, discoverSkills, migrateStudioDataDir, studioDataDir } from "../dist/index.js";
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

test("conversations from before the rename move to the new data folder, and chats keep their history", (t) => {
  const home = useTempHome(t);
  const oldDir = path.join(home, ".hivemind-studio");
  fs.mkdirSync(oldDir);
  assert.equal(studioDataDir(), oldDir);
  const before = new EventStore(path.join(oldDir, "hivemind.db"));
  const project = before.createOrGetProject("", "__chat_chit__");
  const session = before.createSession("chat", project.path, project.id);
  before.appendEvent({
    sessionId: session.id, actorId: "user", actorName: "You", type: "user_message", content: "hello", visibility: "shared",
  });
  before.updateAgentCursor(session.id, "claude", 1, "cli-session");
  before.close();

  migrateStudioDataDir();
  const newDir = path.join(home, ".rebuttal-studio");
  assert.equal(studioDataDir(), newDir);
  assert.equal(fs.existsSync(oldDir), false);
  const after = new EventStore(path.join(newDir, "hivemind.db"));
  assert.equal(after.createOrGetProject("", "__chat_chit__").id, project.id);
  assert.equal(after.getSession(session.id).workspacePath, path.join(newDir, "chat-chit"));
  assert.equal(after.listEvents(session.id)[0].content, "hello");
  assert.ok(!after.getAgentCursor(session.id, "claude").cliSessionId);
  after.close();
});

test("an existing new data folder is never replaced by the old one", (t) => {
  const home = useTempHome(t);
  for (const d of [".hivemind-studio", ".rebuttal-studio"]) fs.mkdirSync(path.join(home, d));
  migrateStudioDataDir();
  assert.equal(studioDataDir(), path.join(home, ".rebuttal-studio"));
  assert.ok(fs.existsSync(path.join(home, ".hivemind-studio")));
});

test("skills and MCP servers in old project folders still load; the new folder wins", (t) => {
  useTempHome(t);
  const ws = makeTempDir(t);
  const write = (folder, skill, command) => {
    const dir = path.join(ws, folder, "skills", skill);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${skill}\ndescription: d\n---\n`);
    fs.writeFileSync(path.join(ws, folder, "mcp.json"), JSON.stringify({ mcpServers: { db: { command } } }));
  };
  write(".hivemind", "old-skill", "old");
  assert.equal(new SharedMcpHost().loadConfigs(ws)[0].command, "old");
  write(".rebuttal", "new-skill", "new");
  assert.deepEqual(discoverSkills(ws).map((s) => s.name).sort(), ["new-skill", "old-skill"]);
  assert.equal(new SharedMcpHost().loadConfigs(ws)[0].command, "new");
});
