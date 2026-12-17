import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { estimateTokens, roomContextTokens } from "@rebuttal/shared";
import { parseClaudeUsage } from "../dist/index.js";
import { apiAgent, makeFakeCli, setup, startFakeOpenAi, waitFor } from "./helpers.mjs";

const textOf = (body) => body.messages.map((m) => m.content).join("\n");
const isSummary = (body) => textOf(body).includes("[CONTEXT SUMMARY]");

async function setupRoom(t, reply = () => undefined) {
  const ctx = setup(t);
  const { requests, baseUrl } = await startFakeOpenAi(
    t,
    (body) => reply(body) ?? { content: isSummary(body) ? "THE-SUMMARY" : "long answer ".repeat(40) }
  );
  await ctx.orchestrator.upsertAgent(apiAgent(baseUrl, { id: "a", name: "a", handle: "a", model: "a" }));
  const events = () => ctx.orchestrator.listEvents(ctx.session.id);
  const answers = () => events().filter((e) => e.type === "agent_message");
  const summaries = () => events().filter((e) => e.type === "checkpoint_summary");
  const send = (content, contextLimit) =>
    ctx.orchestrator.sendMessage({ sessionId: ctx.session.id, content, contextLimit });
  return { ...ctx, requests, baseUrl, events, answers, summaries, send };
}

test("a room that reaches the limit is summarized, and agents continue from the summary", async (t) => {
  const { send, requests, events, answers, summaries } = await setupRoom(t);
  await send("FIRST question", 100);
  await waitFor(() => summaries().length, "summary");
  assert.equal(summaries()[0].content, "THE-SUMMARY");
  assert.match(textOf(requests.find(isSummary)), /FIRST question[\s\S]*long answer/);
  assert.ok(roomContextTokens(events()) < 100);

  await send("SECOND question", 0);
  await waitFor(() => answers().length === 2, "second answer");
  const last = textOf(requests.at(-1));
  assert.match(last, /THE-SUMMARY[\s\S]*SECOND question/);
  assert.doesNotMatch(last, /FIRST question|long answer/);
});

test("below the limit, or with the limit off, nothing is summarized", async (t) => {
  const { send, answers, summaries } = await setupRoom(t);
  await send("one", 100_000);
  await waitFor(() => answers().length === 1, "answer");
  await send("two", 0);
  await waitFor(() => answers().length === 2, "answer");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(summaries().length, 0);
});

test("a message sent while the summary is written waits for it", async (t) => {
  const { send, orchestrator, session, requests, answers, events } = await setupRoom(t);
  await send("FIRST question", 0);
  await waitFor(() => answers().length === 1, "answer");
  await new Promise((r) => setTimeout(r, 20));
  const summary = orchestrator.compactSession(session.id);
  await send("SECOND question", 0);
  const { seqId } = await summary;
  assert.ok(events().find((e) => e.content === "SECOND question").seqId > seqId);
  await waitFor(() => answers().length === 2, "second answer");
  assert.match(textOf(requests.at(-1)), /THE-SUMMARY/);
});

test("when no agent can write the summary, the earlier one and the latest messages are kept", async (t) => {
  let broken = false;
  const { send, orchestrator, session, answers, summaries } = await setupRoom(t, (body) =>
    broken && isSummary(body) ? { content: "" } : undefined
  );
  await send("FIRST question", 100);
  await waitFor(() => summaries().length === 1, "summary");
  await send("SECOND question", 0);
  await waitFor(() => answers().length === 2, "answer");
  await new Promise((r) => setTimeout(r, 20));
  broken = true;
  await orchestrator.compactSession(session.id);
  assert.match(summaries()[1].content, /THE-SUMMARY[\s\S]*SECOND question/);
  await assert.rejects(orchestrator.compactSession(session.id), /nothing new/i);
});

test("private messages are left out of the summary, but their agent still reads them", async (t) => {
  const { send, orchestrator, session, requests, answers } = await setupRoom(t);
  await orchestrator.sendMessage({ sessionId: session.id, content: "@a SECRET", visibility: "private" });
  await waitFor(() => answers().length === 1, "answer");
  await send("public", 0);
  await waitFor(() => answers().length === 2, "answer");
  await new Promise((r) => setTimeout(r, 20));
  await orchestrator.compactSession(session.id);
  assert.doesNotMatch(textOf(requests.find(isSummary)), /SECRET/);
  await send("next", 0);
  await waitFor(() => answers().length === 3, "answer");
  assert.match(textOf(requests.at(-1)), /SECRET[\s\S]*THE-SUMMARY[\s\S]*next/);
});

test("Claude Code starts a new conversation from the summary instead of resuming the full one", async (t) => {
  const ctx = setup(t);
  const bin = path.join(ctx.dir, "bin");
  const cliCommand = makeFakeCli(
    bin,
    "claude",
    `import fs from "node:fs";
let p = ""; for await (const c of process.stdin.setEncoding("utf8")) p += c;
fs.appendFileSync(new URL("./log.ndjson", import.meta.url), JSON.stringify({ p, args: process.argv.slice(2) }) + "\\n");
console.log(JSON.stringify({ type: "result", session_id: "s1", result: p.includes("[CONTEXT SUMMARY]") ? "THE-SUMMARY" : "answer" }));`
  );
  await ctx.orchestrator.upsertAgent({
    id: "c", name: "c", handle: "c", color: "#fff", enabled: true, driver: "cli", cliPreset: "claude", cliCommand,
  });
  const runs = () =>
    fs.readFileSync(path.join(bin, "log.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const answered = (n) =>
    waitFor(
      () => ctx.orchestrator.listEvents(ctx.session.id).filter((e) => e.type === "agent_message").length === n,
      `answer ${n}`
    );
  await ctx.orchestrator.sendMessage({ sessionId: ctx.session.id, content: "one" });
  await answered(1);
  await ctx.orchestrator.sendMessage({ sessionId: ctx.session.id, content: "two" });
  await answered(2);
  assert.ok(runs()[1].args.includes("--resume"));
  await new Promise((r) => setTimeout(r, 50));
  await ctx.orchestrator.compactSession(ctx.session.id);
  await ctx.orchestrator.sendMessage({ sessionId: ctx.session.id, content: "three" });
  await answered(3);
  const last = runs().at(-1);
  assert.ok(!last.args.includes("--resume"));
  assert.match(last.p, /THE-SUMMARY/);
});

test("text with accents counts more tokens than plain English", () => {
  assert.equal(estimateTokens("a".repeat(400)), 100);
  assert.equal(estimateTokens("ế".repeat(10)), 10);
});

test("Claude Code's /usage text gives the percentages and reset times", () => {
  const now = new Date(2026, 11, 31, 20, 0);
  const windows = parseClaudeUsage(
    [
      "Current session: 16% used · resets Jan 1, 12:10am (Asia/Ho_Chi_Minh)",
      "Current week (all models): 36% used · resets Jan 5, 1pm (Asia/Ho_Chi_Minh)",
      "Current week (Opus): 4% used",
      "  86%  Review sessions active over many hours",
    ].join("\n"),
    now
  );
  assert.deepEqual(windows, [
    { kind: "five_hour", label: undefined, windowMinutes: 300, usedPercent: 16, resetsAt: new Date(2027, 0, 1, 0, 10).toISOString() },
    { kind: "weekly", label: undefined, windowMinutes: 10080, usedPercent: 36, resetsAt: new Date(2027, 0, 5, 13).toISOString() },
    { kind: "weekly", label: "Weekly · Opus", windowMinutes: 10080, usedPercent: 4, resetsAt: undefined },
  ]);
  assert.equal(parseClaudeUsage("resets 1am\nCurrent session: 1% used · resets 1am", now)[0].resetsAt, new Date(2027, 0, 1, 1).toISOString());
  assert.deepEqual(parseClaudeUsage("You are using an API key"), []);
});

test("a run that reports only the reset time keeps the known percentage", (t) => {
  const { orchestrator } = setup(t);
  const { usageTracker, store } = orchestrator;
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
  usageTracker.saveProviderQuota("claude-cli", [{ kind: "five_hour", usedPercent: 16, resetsAt }]);
  usageTracker.saveProviderQuota("claude-cli", [{ kind: "five_hour", resetsAt }]);
  assert.equal(store.getQuotaSnapshot("claude-cli").windows[0].usedPercent, 16);
});

test("the highest limit follows the member that can read the least", async (t) => {
  const { orchestrator, session } = setup(t);
  const cli = (id, cliPreset, script, model) => ({
    id, name: id, handle: id, color: "#fff", enabled: true, driver: "cli", cliPreset, model,
    cliCommand: makeFakeCli(path.join(session.workspacePath, "..", "bin"), id, script),
  });
  const claudeReply = JSON.stringify({
    type: "result", session_id: "s", result: "ok",
    modelUsage: {
      small: { contextWindow: 200_000, cacheReadInputTokens: 5 },
      main: { contextWindow: 1_000_000, cacheReadInputTokens: 900 },
    },
  });
  assert.equal(orchestrator.getRoomContext(session.id), undefined);
  await orchestrator.upsertAgent(cli("c", "claude", `console.log(${JSON.stringify(claudeReply)})`));
  // Not reported yet: the standard size of Claude models
  assert.deepEqual(orchestrator.getRoomContext(session.id), { handle: "c", window: 200_000, maxLimit: 160_000 });

  await orchestrator.sendMessage({ sessionId: session.id, content: "hi" });
  await waitFor(() => orchestrator.getRoomContext(session.id).window === 1_000_000, "reported size");
  assert.equal(orchestrator.getRoomContext(session.id).maxLimit, 800_000);

  await orchestrator.upsertAgent(cli("g", "agy", ""));
  assert.deepEqual(orchestrator.getRoomContext(session.id), { handle: "g", window: 256_000, maxLimit: 200_000 });
});
