import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setup } from "./helpers.mjs";

test("the default project gets its own folder", (t) => {
  const { orchestrator, dir } = setup(t);
  orchestrator.defaultProjectDir = path.join(dir, "Documents", "RebuttalStudio");
  const project = orchestrator.openDefaultProject();
  assert.equal(project.path, orchestrator.defaultProjectDir);
  assert.equal(project.name, "Default Project");
  assert.ok(fs.statSync(project.path).isDirectory());
  assert.equal(orchestrator.openDefaultProject().id, project.id);
});

test("a project in the app's own folder moves out with its rooms and messages", (t) => {
  const { orchestrator, dir, workspace, session } = setup(t);
  orchestrator.defaultProjectDir = path.join(dir, "new");
  orchestrator.store.appendEvent({
    sessionId: session.id, actorId: "user", actorName: "You", type: "user_message", content: "hello", visibility: "shared",
  });
  orchestrator.store.updateAgentCursor(session.id, "a", 1, "cli-conversation");

  orchestrator.moveProjectOutOf(path.join(dir, "elsewhere"));
  assert.equal(orchestrator.getSession(session.id).workspacePath, workspace);

  orchestrator.moveProjectOutOf(workspace);
  const moved = orchestrator.getSession(session.id);
  assert.equal(moved.workspacePath, orchestrator.defaultProjectDir);
  assert.equal(moved.projectId, session.projectId);
  assert.equal(orchestrator.listEvents(session.id)[0].content, "hello");
  assert.equal(orchestrator.store.getAgentCursor(session.id, "a").cliSessionId ?? null, null);
});

test("rooms join the default project when it already exists", (t) => {
  const { orchestrator, dir, workspace, session } = setup(t);
  orchestrator.defaultProjectDir = path.join(dir, "new");
  const existing = orchestrator.openDefaultProject();
  orchestrator.moveProjectOutOf(workspace);
  assert.equal(orchestrator.getSession(session.id).projectId, existing.id);
  assert.deepEqual(orchestrator.listProjects().map((p) => p.id), [existing.id]);
});
