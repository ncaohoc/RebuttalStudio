import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { normalizeMembers, parseAgyModels, runCliAgent } from "../dist/index.js";
import { makeFakeCli, makeTempDir, setup, waitFor } from "./helpers.mjs";

// Claude-like CLI: logs argv + prompt; as Manager it replies with the contents of delegate.txt.
const FAKE = `
import fs from "node:fs";
const here = (name) => new URL(name, import.meta.url);
let prompt = "";
for await (const c of process.stdin.setEncoding("utf8")) prompt += c;
const args = process.argv.slice(2);
fs.appendFileSync(here("./log.ndjson"), JSON.stringify({ prompt, args }) + "\\n");
const at = args.indexOf("--resume");
const session_id = at >= 0 ? args[at + 1] : "sess-" + process.pid;
const result = prompt.includes("[MANAGER ROLE") ? fs.readFileSync(here("./delegate.txt"), "utf8") : "done";
console.log(JSON.stringify({ type: "result", session_id, result, usage: { input_tokens: 10, output_tokens: 1 } }));
`;

async function setupRoom(t) {
  const ctx = setup(t);
  const { dir, orchestrator, session } = ctx;
  const bin = path.join(dir, "bin");
  const cliCommand = makeFakeCli(bin, "fakeclaude", FAKE);
  await orchestrator.upsertAgent({
    id: "fake", name: "Fake", handle: "fake", color: "#fff", enabled: true, driver: "cli", cliPreset: "claude", cliCommand,
  });
  const lead = { agentId: "fake", name: "Lead", handle: "lead", model: "opus", effort: "xhigh", role: "Lead", isLead: true };
  const api = { agentId: "fake", name: "Api", handle: "opus", model: "opus", effort: "low", role: "Backend API" };
  const review = { agentId: "fake", name: "Review", handle: "opus", model: "sonnet", role: "Security review" };
  let expected = 0;
  const replies = () => orchestrator.listEvents(session.id).filter((e) => e.type === "agent_message");
  const send = async (content, count) => {
    expected += count;
    await orchestrator.sendMessage({ sessionId: session.id, content });
    await waitFor(() => replies().length === expected, `${count} replies to "${content}"`);
  };
  const calls = () =>
    fs.readFileSync(path.join(bin, "log.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const delegate = (tasks) =>
    fs.writeFileSync(path.join(bin, "delegate.txt"), "```rebuttal-delegate\n" + JSON.stringify(tasks) + "\n```");
  return { ...ctx, lineup: [lead, api, review], send, calls, replies, delegate };
}

const option = (args, name) => args[args.indexOf(name) + 1];

test("the same agent can be in a room twice, with its own model, effort and conversation", async (t) => {
  const { orchestrator, session, lineup, send, calls, replies } = await setupRoom(t);
  const { members } = orchestrator.setSessionLineup(session.id, lineup);
  assert.deepEqual(members.map((m) => m.handle), ["lead", "opus", "opus-2"]);
  assert.equal(new Set(members.map((m) => m.color)).size, 3);

  await send("@opus hi", 1);
  await send("@opus-2 hi", 1);
  await send("@opus again", 1);
  const [first, second, third] = calls().map((c) => c.args);
  assert.deepEqual([option(first, "--model"), option(first, "--effort")], ["opus", "low"]);
  assert.equal(option(second, "--model"), "sonnet");
  assert.equal(second.includes("--resume"), false);
  assert.equal(third.includes("--resume"), true);
  assert.deepEqual(replies().map((e) => e.actorName), ["Api", "Review", "Api"]);
  assert.match(calls()[0].prompt, /@opus-2: Security review/);
  // Usage counts towards the plan of the agent they run on
  assert.equal(orchestrator.store.listUsageRows("fake").length, 3);
});

test("the lead splits work by role, and each member gets only its part", async (t) => {
  const { orchestrator, session, lineup, send, calls, delegate } = await setupRoom(t);
  orchestrator.setSessionLineup(session.id, lineup);
  await send("@opus OLD-HISTORY", 1);
  delegate([
    { agent: "opus", task: "build the endpoint", model: "haiku", roleFlag: "Something else" },
    { agent: "opus-2", task: "check the endpoint" },
  ]);
  await send("please do it", 4);
  const manager = calls().find((c) => c.prompt.includes("[MANAGER ROLE"));
  assert.match(manager.prompt, /@opus-2 .*role: Security review \| model: sonnet/);
  assert.doesNotMatch(manager.prompt, /"model": "opus"/);
  const work = calls().filter((c) => c.prompt.includes("[Delegated by Manager"));
  assert.equal(work.length, 2);
  for (const w of work) assert.doesNotMatch(w.prompt, /OLD-HISTORY/);
  const api = work.find((w) => w.prompt.includes("build the endpoint"));
  assert.equal(option(api.args, "--model"), "opus"); // the user's choice, not the lead's
  assert.match(api.prompt, /ASSIGNED PROJECT ROLE\]: Backend API/);
  assert.doesNotMatch(api.prompt, /check the endpoint/);
  assert.deepEqual(orchestrator.listProjectRoles(session.projectId), []);
});

test("rooms copy the project's lineup; later edits stay apart", async (t) => {
  const { orchestrator, session, lineup } = await setupRoom(t);
  const handles = (id) => orchestrator.getSessionLineup(id).members.map((m) => m.handle);
  assert.deepEqual(orchestrator.getProjectLineup(session.projectId).custom, false);
  assert.deepEqual(handles(session.id), ["fake"]);

  orchestrator.setProjectLineup(session.projectId, lineup);
  assert.deepEqual(handles(session.id), ["fake"]); // existing room unchanged
  const room = orchestrator.createSession("new", session.workspacePath, session.projectId);
  assert.deepEqual(handles(room.id), ["lead", "opus", "opus-2"]);

  orchestrator.setSessionLineup(room.id, lineup.slice(0, 1));
  assert.equal(orchestrator.getProjectLineup(session.projectId).members.length, 3);
  orchestrator.setProjectLineup(session.projectId, []);
  assert.deepEqual(handles(room.id), ["lead"]);
});

test("a message to a room without members runs nobody", async (t) => {
  const { orchestrator, session } = await setupRoom(t);
  orchestrator.setSessionLineup(session.id, []);
  const { dispatchedAgents } = await orchestrator.sendMessage({ sessionId: session.id, content: "hi" });
  assert.deepEqual(dispatchedAgents, []);
});

test("a lineup is cleaned up: one lead, valid handles, known agents", () => {
  const agents = [{ id: "a", name: "A", handle: "a", color: "#fff" }];
  const members = normalizeMembers(
    [
      { id: "x", agentId: "a", handle: "@All", isLead: true, effort: "huge" },
      { id: "x", agentId: "a", handle: "Opus 5.5", isLead: true, scopes: [" src/** ", ""] },
    ],
    agents
  );
  assert.deepEqual(members.map((m) => m.handle), ["all-2", "opus-5-5"]);
  assert.deepEqual(members.map((m) => m.isLead), [true, false]);
  assert.notEqual(members[0].id, members[1].id);
  assert.equal(members[0].effort, undefined);
  assert.deepEqual(members[1].scopes, ["src/**"]);
  assert.throws(() => normalizeMembers([{ agentId: "gone" }], agents), /Unknown agent/);
});

test("agy models are grouped by effort, and a name with a level is never sent with --effort", async (t) => {
  const listed = "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\r\ngemini-4-neon-low\tGemini 4 Neon (Low)\norchestrator\tOrchestrator (Argon)\n";
  assert.deepEqual(parseAgyModels(listed), [
    { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "high"] },
    { id: "orchestrator", label: "Orchestrator (Argon)", efforts: [] },
  ]);
  const dir = makeTempDir(t);
  const cliCommand = makeFakeCli(dir, "echoargs", "console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:JSON.stringify(process.argv.slice(2))}}));");
  const args = async (model) => {
    const agent = { cliCommand, cliPreset: "agy", model, effort: "xhigh" };
    const run = { agent, delta: { promptText: "hi" }, workspacePath: dir, callbacks: { onChunk() {} } };
    return JSON.parse((await runCliAgent(run)).text);
  };
  assert.equal(option(await args("gemini-4-neon"), "--effort"), "xhigh");
  assert.equal((await args("gemini-4-neon-low")).includes("--effort"), false);
});

test("every member gets its own avatar, and a chosen one is kept", () => {
  const agents = [{ id: "fake", name: "Fake", handle: "fake", color: "#fff" }];
  const add = (count, avatar) => Array.from({ length: count }, () => ({ agentId: "fake", avatar }));
  const chosen = normalizeMembers([...add(1), ...add(1, 0), ...add(1, 99)], agents);
  assert.deepEqual(chosen.map((m) => m.avatar), [1, 0, 2]);
  const many = normalizeMembers(add(18), agents).map((m) => m.avatar);
  assert.equal(new Set(many).size, 16);
  assert.ok(many.every((a) => a >= 0 && a < 16));
});
