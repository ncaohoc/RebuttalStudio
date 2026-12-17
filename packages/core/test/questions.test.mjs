import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { extractQuestions } from "../dist/index.js";
import { makeFakeCli, setup, waitFor } from "./helpers.mjs";

const ask = (body) => "```rebuttal-ask\n" + (typeof body === "string" ? body : JSON.stringify(body)) + "\n```";
const pull = { question: "Pull now?", options: [{ label: "Yes", description: "Keeps edits" }, { label: "No" }] };

test("questions are taken out of the reply; unreadable blocks stay visible", () => {
  assert.deepEqual(extractQuestions(`Checked.\n\n${ask([pull])}`), {
    text: "Checked.",
    questions: [{ ...pull, options: [pull.options[0], { label: "No", description: undefined }], multiSelect: false }],
  });
  for (const bad of [ask("not json"), ask([]), ask([{ options: ["a"] }]), "no block"]) {
    assert.deepEqual(extractQuestions(bad), { text: bad, questions: [] });
  }
});

test("loosely written questions are normalized", () => {
  const { questions } = extractQuestions(ask({ question: "Which?", options: ["a", "a", " ", null, "b"], multiSelect: true }));
  assert.deepEqual(questions[0].options.map((o) => o.label), ["a", "b"]);
  assert.equal(questions[0].multiSelect, true);
  assert.equal(extractQuestions(ask(Array(9).fill(pull))).questions.length, 4);
});

async function setupAskers(t) {
  const ctx = setup(t);
  const { dir, orchestrator, session } = ctx;
  const reply = JSON.stringify(ask([pull]));
  const cliCommand = makeFakeCli(path.join(dir, "bin"), "asker", `
import fs from "node:fs";
let prompt = "";
for await (const c of process.stdin.setEncoding("utf8")) prompt += c;
fs.appendFileSync(new URL("./log.ndjson", import.meta.url), JSON.stringify({ name: process.argv[2], prompt }) + "\\n");
console.log(prompt.endsWith("**Pull now?**\\nYes") ? "pulled" : ${reply});`);
  for (const name of ["one", "two"]) {
    const base = { id: name, name, handle: name, color: "#fff", enabled: true, driver: "cli" };
    await orchestrator.upsertAgent({ ...base, cliPreset: "custom", cliCommand, cliArgs: [name] });
  }
  const replies = () => orchestrator.listEvents(session.id).filter((e) => e.type === "agent_message");
  const calls = () =>
    fs.readFileSync(path.join(dir, "bin", "log.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { ...ctx, replies, calls };
}

test("an answer reaches only the agent that asked", async (t) => {
  const { orchestrator, session, replies, calls } = await setupAskers(t);
  await orchestrator.sendMessage({ sessionId: session.id, content: "@two go" });
  const [asked] = await waitFor(() => replies().length === 1 && replies(), "question");
  assert.equal(asked.metadata.questions[0].question, "Pull now?");
  assert.equal(asked.content, "Pull now?");
  assert.match(calls()[0].prompt, /ASKING THE USER/);

  const { userEvent } = await orchestrator.sendMessage({
    sessionId: session.id,
    content: "**Pull now?**\nYes",
    targetAgentIds: [asked.actorId],
    answersSeqId: asked.seqId,
  });
  assert.equal(userEvent.metadata.answersSeqId, asked.seqId);
  await waitFor(() => replies().length === 2, "final reply");
  assert.equal(replies()[1].content, "pulled");
  assert.deepEqual(calls().map((c) => c.name), ["two", "two"]);
});

test("an answer to an agent that is gone is refused and leaves the question open", async (t) => {
  const { orchestrator, session } = await setupAskers(t);
  const before = orchestrator.listEvents(session.id).length;
  await assert.rejects(
    orchestrator.sendMessage({ sessionId: session.id, content: "Yes", targetAgentIds: ["gone"], answersSeqId: 1 }),
    /no longer available/
  );
  assert.equal(orchestrator.listEvents(session.id).length, before);
});

test("agents do not ask the user during a debate", async (t) => {
  const { orchestrator, session, calls, replies } = await setupAskers(t);
  await orchestrator.sendMessage({ sessionId: session.id, content: "@one @two go", debateRounds: 1 });
  await waitFor(() => replies().some((r) => r.metadata.debate?.phase === "conclusion"), "conclusion");
  assert.ok(calls().every((c) => !c.prompt.includes("ASKING THE USER")));
  assert.ok(replies().every((r) => !r.metadata.questions));
});
