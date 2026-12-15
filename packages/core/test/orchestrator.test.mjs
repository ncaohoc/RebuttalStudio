import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { apiAgent, makeFakeCli, setup, startFakeOpenAi, waitFor } from "./helpers.mjs";

const writeFileCall = {
  content: null,
  tool_calls: [
    { id: "1", function: { name: "write_file", arguments: '{"path":"src/a.txt","content":"x"}' } },
  ],
};

test("Stop rejects a pending approval, releases locks and never runs the tool", async (t) => {
  const { workspace, orchestrator, session } = setup(t);
  const { baseUrl } = await startFakeOpenAi(t, () => writeFileCall);
  await orchestrator.upsertAgent(apiAgent(baseUrl));
  await orchestrator.sendMessage({ sessionId: session.id, content: "@fake [src/**] go" });
  const [approval] = await waitFor(
    () => orchestrator.listPendingApprovals().length && orchestrator.listPendingApprovals(),
    "approval request"
  );
  assert.equal(orchestrator.listLocks().length, 1);

  orchestrator.stopAllRuns();
  await new Promise((r) => setTimeout(r, 100));

  assert.deepEqual(orchestrator.listPendingApprovals(), []);
  assert.deepEqual(orchestrator.listLocks(), []);
  const state = orchestrator.getAgentStates(session.id).find((s) => s.agentId === "fake-api");
  assert.notEqual(state.status, "working");
  assert.equal(orchestrator.resolveApproval(approval.id, true), null);
  assert.equal(fs.existsSync(path.join(workspace, "src", "a.txt")), false);
});

test("an approved tool call still runs when the run is not stopped", async (t) => {
  const { workspace, orchestrator, session } = setup(t);
  const { baseUrl } = await startFakeOpenAi(t, (body) =>
    body.messages.some((m) => m.role === "tool") ? { content: "done" } : writeFileCall
  );
  await orchestrator.upsertAgent(apiAgent(baseUrl));
  await orchestrator.sendMessage({ sessionId: session.id, content: "@fake go" });
  const [approval] = await waitFor(
    () => orchestrator.listPendingApprovals().length && orchestrator.listPendingApprovals(),
    "approval request"
  );
  orchestrator.resolveApproval(approval.id, true);
  await waitFor(
    () => orchestrator.listEvents(session.id).some((e) => e.type === "agent_message"),
    "agent reply"
  );
  assert.equal(fs.readFileSync(path.join(workspace, "src", "a.txt"), "utf8"), "x");
});

test("attachments reach an API agent exactly once alongside the user's text", async (t) => {
  const { dir, orchestrator, session } = setup(t);
  const file = path.join(dir, "notes.txt");
  fs.writeFileSync(file, "ATTACHED-CONTENT");
  const { baseUrl, requests } = await startFakeOpenAi(t, () => ({ content: "ok" }));
  await orchestrator.upsertAgent(apiAgent(baseUrl));
  await orchestrator.sendMessage({
    sessionId: session.id,
    content: "@fake summarize-this",
    attachments: [{ path: file, name: "notes.txt", kind: "file" }],
  });
  await waitFor(() => requests.length, "API request");
  const userText = requests[0].messages
    .filter((m) => m.role === "user")
    .map((m) => m.content)
    .join("\n");
  assert.match(userText, /ATTACHED-CONTENT/);
  assert.equal(userText.split("summarize-this").length - 1, 1);
});

test("a CLI agent the user disabled stays disabled after a startup scan", async (t) => {
  const { orchestrator } = setup(t);
  const agent = {
    id: "node-cli",
    name: "Node",
    handle: "node",
    color: "#fff",
    enabled: true,
    driver: "cli",
    cliPreset: "custom",
    cliCommand: process.execPath,
  };
  const enabled = () => orchestrator.listAgents().find((a) => a.id === agent.id).enabled;
  await orchestrator.upsertAgent(agent);
  assert.equal(enabled(), true);

  await orchestrator.upsertAgent({ ...agent, enabled: false });
  await orchestrator.refreshAvailability(true);
  assert.equal(enabled(), false);

  await orchestrator.upsertAgent({ ...agent, enabled: true });
  await orchestrator.refreshAvailability(true);
  assert.equal(enabled(), true);
});

test("a CLI agent disabled only because it was missing is re-enabled once installed", async (t) => {
  const { dir, orchestrator } = setup(t);
  const bin = path.join(dir, "bin");
  const agent = {
    id: "late-cli",
    name: "Late",
    handle: "late",
    color: "#fff",
    enabled: true,
    driver: "cli",
    cliPreset: "custom",
    cliCommand: path.join(bin, process.platform === "win32" ? "late.cmd" : "late"),
  };
  const enabled = () => orchestrator.listAgents().find((a) => a.id === agent.id).enabled;
  await orchestrator.upsertAgent(agent);
  assert.equal(enabled(), false);
  makeFakeCli(bin, "late", "");
  await orchestrator.refreshAvailability(true);
  assert.equal(enabled(), true);
});

test("attachments are sent in full once, then stay readable on demand", async (t) => {
  const { dir, orchestrator, session } = setup(t);
  const file = path.join(dir, "notes.txt");
  const secret = path.join(dir, "secret.txt");
  fs.writeFileSync(file, "ATTACHED-CONTENT");
  fs.writeFileSync(secret, "TOPSECRET");
  const read = (id, p) => ({ id, function: { name: "read_file", arguments: JSON.stringify({ path: p }) } });
  const { baseUrl, requests } = await startFakeOpenAi(t, (body) =>
    body.messages.at(-1).role === "user" && JSON.stringify(body.messages.at(-1)).includes("second")
      ? { content: null, tool_calls: [read("1", file), read("2", secret)] }
      : { content: "ok" }
  );
  await orchestrator.upsertAgent(apiAgent(baseUrl));
  const send = async (content, expected, attachments) => {
    await orchestrator.sendMessage({ sessionId: session.id, content, attachments });
    await waitFor(() => requests.length === expected, "API request");
  };
  await send("@fake first", 1, [{ path: file, name: "notes.txt", kind: "file" }]);
  await waitFor(() => orchestrator.listEvents(session.id).some((e) => e.type === "agent_message"), "reply");
  await send("@fake second", 3);

  const later = JSON.stringify(requests[1].messages);
  assert.doesNotMatch(later, /ATTACHED-CONTENT/);
  assert.match(later, /notes\.txt/);
  const [attached, other] = requests[2].messages.filter((m) => m.role === "tool").map((m) => m.content);
  assert.equal(attached, "ATTACHED-CONTENT");
  assert.match(other, /escapes workspace/);
});

test("a Manager cannot hand workers files outside the workspace", async (t) => {
  const { dir, send, calls } = await setupDelegation(t, { files: ["../secret.txt", "ok.txt"] });
  fs.writeFileSync(path.join(dir, "secret.txt"), "TOPSECRET");
  fs.writeFileSync(path.join(dir, "ws", "ok.txt"), "ALLOWED-FILE");
  await send("please split this", 3);
  const { prompt } = calls().find((c) => c.prompt.includes("[Delegated by Manager"));
  assert.match(prompt, /ALLOWED-FILE/);
  assert.doesNotMatch(prompt, /TOPSECRET/);
});

test("deleting a project role lets the Manager choose again", async (t) => {
  const { orchestrator, session, send, role } = await setupDelegation(t, { roleFlag: "QA" });
  orchestrator.upsertProjectRole({ projectId: session.projectId, agentId: "worker", roleFlag: "Backend" });
  orchestrator.deleteProjectRole(session.projectId, "worker");
  assert.equal(role(), undefined);
  await send("please split this", 3);
  assert.equal(role().roleFlag, "QA");
  assert.equal(role().source, "manager");
});

// Claude-like CLI: logs argv + prompt; as Manager it replies with the contents of delegate.txt.
const FAKE_CLAUDE = `
import fs from "node:fs";
const here = (name) => new URL(name, import.meta.url);
let prompt = "";
for await (const c of process.stdin.setEncoding("utf8")) prompt += c;
const args = process.argv.slice(2);
fs.appendFileSync(here("./log.ndjson"), JSON.stringify({ prompt, args }) + "\\n");
let result = "done";
if (prompt.includes("[MANAGER ROLE")) result = fs.readFileSync(here("./delegate.txt"), "utf8");
else if (prompt.includes("[Delegated by Manager")) result = "DELEGATED-RESULT";
const at = args.indexOf("--resume");
const session_id = at >= 0 ? args[at + 1] : "sess-" + process.pid;
console.log(JSON.stringify({ type: "result", session_id, result }));
`;

async function setupDelegation(t, delegation = {}) {
  const ctx = setup(t);
  const { dir, orchestrator, session } = ctx;
  const bin = path.join(dir, "bin");
  const cliCommand = makeFakeCli(bin, "fakeclaude", FAKE_CLAUDE);
  const tasks = JSON.stringify([{ agent: "worker", task: "sub-task", ...delegation }]);
  fs.writeFileSync(path.join(bin, "delegate.txt"), "```hivemind-delegate\n" + tasks + "\n```");
  const base = { color: "#fff", enabled: true, driver: "cli", cliPreset: "claude", cliCommand };
  await orchestrator.upsertAgent({ ...base, id: "boss", name: "Boss", handle: "boss" });
  await orchestrator.upsertAgent({ ...base, id: "worker", name: "Worker", handle: "worker" });
  orchestrator.setProjectManager(session.projectId, "boss");

  let expected = 0;
  const replies = () => orchestrator.listEvents(session.id).filter((e) => e.type === "agent_message").length;
  const send = async (content, newReplies) => {
    expected += newReplies;
    await orchestrator.sendMessage({ sessionId: session.id, content });
    await waitFor(() => replies() === expected, `${newReplies} replies to "${content}"`);
  };
  const calls = () =>
    fs
      .readFileSync(path.join(bin, "log.ndjson"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  const role = () => orchestrator.listProjectRoles(session.projectId).find((r) => r.agentId === "worker");
  return { ...ctx, send, calls, role };
}

test("a delegated worker still receives earlier history on its next direct turn", async (t) => {
  const { send, calls } = await setupDelegation(t);
  await send("IMPORTANT-FACT", 3);
  await send("@worker follow-up", 1);
  assert.match(calls().at(-1).prompt, /IMPORTANT-FACT/);
});

test("delegated tasks run outside the worker's own conversation but are reported back to it", async (t) => {
  const { send, calls } = await setupDelegation(t);
  await send("@worker hello", 1);
  await send("please split this", 3);
  const delegated = calls().find((c) => c.prompt.includes("[Delegated by Manager"));
  assert.equal(delegated.args.includes("--resume"), false);

  await send("@worker follow-up", 1);
  const followUp = calls().at(-1);
  assert.equal(followUp.args.includes("--resume"), true);
  assert.match(followUp.prompt, /DELEGATED-RESULT/);
  assert.match(followUp.prompt, /please split this/);
});

test("the Manager's synthesis continues its own conversation", async (t) => {
  const { send, calls } = await setupDelegation(t);
  await send("please split this", 3);
  const synthesis = calls().find((c) => c.prompt.includes("[MANAGER SYNTHESIS"));
  assert.equal(synthesis.args.includes("--resume"), true);
});

test("Manager suggestions never overwrite a role the user configured", async (t) => {
  const { orchestrator, session, send, role } = await setupDelegation(t, { roleFlag: "QA", model: "haiku" });
  const own = { projectId: session.projectId, agentId: "worker", roleFlag: "Backend", model: "opus" };
  orchestrator.upsertProjectRole(own);
  await send("please split this", 3);
  assert.equal(role().roleFlag, "Backend");
  assert.equal(role().model, "opus");
});

test("Manager suggestions are remembered while the user has not configured a role", async (t) => {
  const { send, role } = await setupDelegation(t, { roleFlag: "QA", model: "haiku" });
  await send("please split this", 3);
  assert.equal(role().roleFlag, "QA");
  assert.equal(role().model, "haiku");
});

test("saving a role with an empty model clears the stored model", (t) => {
  const { orchestrator, session } = setup(t);
  const base = { projectId: session.projectId, agentId: "a", roleFlag: "Backend" };
  orchestrator.upsertProjectRole({ ...base, model: "opus", scopes: ["src/**"] });
  orchestrator.upsertProjectRole(base);
  const [saved] = orchestrator.listProjectRoles(session.projectId);
  assert.equal(saved.model, undefined);
  assert.equal(saved.scopes, undefined);
});

test("an agy reply is delivered without waiting for the quota lookup", async (t) => {
  const { dir, orchestrator, session } = setup(t);
  const buckets = [{ window: "weekly", remaining_fraction: 0.4 }];
  const usage = JSON.stringify({ command: { data: { groups: [{ name: "G", buckets }] } } });
  const script = `
    if (process.argv[2] === "usage") {
      await new Promise((r) => setTimeout(r, 3000));
      console.log(${JSON.stringify(usage)});
    } else console.log("hi");`;
  await orchestrator.upsertAgent({
    id: "agy-test",
    name: "Agy",
    handle: "agytest",
    color: "#fff",
    enabled: true,
    driver: "cli",
    cliPreset: "agy",
    cliCommand: makeFakeCli(path.join(dir, "bin"), "fakeagy", script),
  });
  const quotaUpdated = new Promise((resolve) =>
    orchestrator.on("ws", (m) => {
      const summary = m.type === "usage_updated" && m.summaries.find((s) => s.agentId === "agy-test");
      if (summary?.usedPercent === 60) resolve();
    })
  );
  await orchestrator.sendMessage({ sessionId: session.id, content: "@agytest go" });
  await waitFor(
    () => orchestrator.listEvents(session.id).some((e) => e.type === "agent_message"),
    "agy reply before the 3s quota lookup ends",
    2000
  );
  await quotaUpdated;
});
