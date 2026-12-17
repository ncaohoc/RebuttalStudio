import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { apiAgent, makeFakeCli, setup, startFakeOpenAi, waitFor } from "./helpers.mjs";

const textOf = (body) => body.messages.map((m) => m.content).join("\n");
const phaseOf = (text) => /\[DEBATE: (\w+)/.exec(text)?.[1];

/** Agents "a", "b"... whose replies are "<id>-<PHASE>-<n>", n counting that agent's turns. */
async function setupDebate(t, { ids = ["a", "b"], reply } = {}) {
  const ctx = setup(t);
  const { orchestrator, session } = ctx;
  const turns = {};
  const { requests, baseUrl } = await startFakeOpenAi(t, (body) => {
    const custom = reply?.(body, ctx);
    if (custom) return custom;
    turns[body.model] = (turns[body.model] ?? 0) + 1;
    return { content: `${body.model}-${phaseOf(textOf(body))}-${turns[body.model]}` };
  });
  for (const id of ids) {
    await orchestrator.upsertAgent(apiAgent(baseUrl, { id, name: id, handle: id, model: id }));
  }
  const replies = () => orchestrator.listEvents(session.id).filter((e) => e.type === "agent_message");
  const send = (content, options) =>
    orchestrator.sendMessage({ sessionId: session.id, content, debateRounds: 1, ...options });
  const concluded = () =>
    waitFor(() => replies().find((e) => e.metadata?.debate?.phase === "conclusion"), "conclusion");
  return { ...ctx, requests, baseUrl, replies, send, concluded };
}

test("agents open independently, rebut in turn having read everything, then one concludes", async (t) => {
  const { send, concluded, replies, requests } = await setupDebate(t);
  await send("@a @b tabs or spaces?", { debateRounds: 2 });
  await concluded();

  const steps = replies().map((e) => [e.actorId, e.metadata.debate.phase, e.metadata.debate.round]);
  assert.deepEqual(steps.slice(0, 2).sort(), [["a", "opening", undefined], ["b", "opening", undefined]]);
  assert.deepEqual(steps.slice(2), [
    ["a", "rebuttal", 1],
    ["b", "rebuttal", 1],
    ["a", "rebuttal", 2],
    ["b", "rebuttal", 2],
    ["a", "conclusion", undefined],
  ]);

  for (const r of requests.slice(0, 2)) assert.doesNotMatch(textOf(r), /-OPENING-/);
  // Every later turn sees all earlier messages, including the one sent just before it
  const contents = replies().map((e) => e.content);
  requests.slice(2).forEach((r, i) => {
    for (const c of contents.slice(0, i + 2)) assert.ok(textOf(r).includes(c), `turn ${i + 3} misses ${c}`);
  });
});

test("a CLI agent also sees the message sent just before its turn", async (t) => {
  const ctx = await setupDebate(t, { ids: ["a"] });
  const bin = path.join(ctx.dir, "bin");
  const cliCommand = makeFakeCli(
    bin,
    "cli",
    `import fs from "node:fs";
let p = ""; for await (const c of process.stdin.setEncoding("utf8")) p += c;
fs.appendFileSync(new URL("./log.ndjson", import.meta.url), JSON.stringify(p) + "\\n");
console.log("cli-reply");`
  );
  await ctx.orchestrator.upsertAgent({
    id: "c", name: "c", handle: "c", color: "#fff", enabled: true, driver: "cli", cliPreset: "custom", cliCommand,
  });
  await ctx.send("@a @c go");
  await ctx.concluded();
  const prompts = fs.readFileSync(path.join(bin, "log.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /a-OPENING-1/);
  assert.match(prompts[1], /a-REBUTTAL-2/);
});

test("the Manager concludes even when it was not called", async (t) => {
  const { send, concluded, orchestrator, session } = await setupDebate(t, { ids: ["a", "b", "m"] });
  const { members } = orchestrator.getSessionLineup(session.id);
  orchestrator.setSessionLineup(session.id, members.map((m) => ({ ...m, isLead: m.id === "m" })));
  await send("@a @b go");
  assert.equal((await concluded()).actorId, "m");
});

test("a debate cannot change files, even in Auto-approve", async (t) => {
  const { send, concluded, orchestrator, workspace, requests } = await setupDebate(t, {
    reply: (body) =>
      body.messages.some((m) => m.role === "tool")
        ? undefined
        : {
            content: null,
            tool_calls: [{ id: "1", function: { name: "write_file", arguments: '{"path":"x.txt","content":"x"}' } }],
          },
  });
  orchestrator.setApprovalPolicy("auto");
  await send("@a @b go");
  await concluded();
  assert.equal(fs.existsSync(path.join(workspace, "x.txt")), false);
  assert.deepEqual(requests[0].tools.map((x) => x.function.name).sort(), ["list_files", "read_file"]);
});

test("split work, private messages, single agents and Debate off do not start a debate", async (t) => {
  const { send, replies } = await setupDebate(t);
  const cases = [
    ["@a [src/**] one @b [docs/**] two", {}, 2],
    ["@a @b go", { visibility: "private" }, 2],
    ["@a @b go", { debateRounds: 0 }, 2],
    ["@a @b go", { debateRounds: undefined }, 2],
    ["@a go", {}, 1],
  ];
  let expected = 0;
  for (const [content, options, count] of cases) {
    await send(content, options);
    expected += count;
    await waitFor(() => replies().length >= expected, `replies to ${content}`);
  }
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(replies().length, expected);
  assert.ok(replies().every((e) => !e.metadata?.debate));
});

test("Stop ends the whole debate", async (t) => {
  const { send, replies, requests, orchestrator } = await setupDebate(t, {
    reply: (body, ctx) => {
      if (phaseOf(textOf(body)) === "REBUTTAL") ctx.orchestrator.stopAllRuns();
    },
  });
  await send("@a @b go", { debateRounds: 3 });
  await waitFor(() => requests.length === 3, "first rebuttal");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(requests.length, 3);
  assert.equal(replies().length, 2);
  assert.equal(orchestrator.stopAllRuns(), 0);
});

test("an agent that fails leaves the debate and the others go on", async (t) => {
  const { send, concluded, replies, orchestrator } = await setupDebate(t, { ids: ["a", "b", "c"] });
  const broken = orchestrator.store.listAgents().find((x) => x.id === "a");
  await orchestrator.upsertAgent({ ...broken, baseUrl: "http://127.0.0.1:1" });
  await send("@a @b @c go");
  assert.equal((await concluded()).actorId, "b");
  assert.deepEqual(replies().slice(2).map((e) => e.actorId), ["b", "c", "b"]);
});

test("with only one agent left there is nothing to debate or conclude", async (t) => {
  const { send, replies, orchestrator, session } = await setupDebate(t);
  const broken = orchestrator.store.listAgents().find((x) => x.id === "b");
  await orchestrator.upsertAgent({ ...broken, baseUrl: "http://127.0.0.1:1" });
  await send("@a @b go");
  await waitFor(() => orchestrator.listEvents(session.id).some((e) => /ended early/.test(e.content)), "note");
  assert.equal(replies().length, 1);
  const notes = orchestrator.listEvents(session.id).map((e) => e.content);
  assert.ok(notes.some((n) => n.startsWith("⚠ @b left the debate: ")), notes.join("\n"));
  assert.ok(notes.some((n) => /only @a could answer/.test(n)));
});

/** Adds CLI agent "c", which fails with `error` on the given runs (1 = its first). */
async function addFlakyCli(ctx, failingRuns, error) {
  const bin = path.join(ctx.dir, "bin");
  const cliCommand = makeFakeCli(
    bin,
    "flaky",
    `import fs from "node:fs";
for await (const _ of process.stdin);
const log = new URL("./runs", import.meta.url);
fs.appendFileSync(log, "x");
const run = fs.readFileSync(log, "utf8").length;
if (${JSON.stringify(failingRuns)}.includes(run)) { console.error(${JSON.stringify(error)}); process.exit(1); }
console.log("cli-reply-" + run);`
  );
  await ctx.orchestrator.upsertAgent({
    id: "c", name: "c", handle: "c", color: "#fff", enabled: true, driver: "cli", cliPreset: "custom", cliCommand,
  });
  return () => fs.readFileSync(path.join(bin, "runs"), "utf8").length;
}

test("a turn that fails once is tried again and the debate goes on", async (t) => {
  const ctx = await setupDebate(t, { ids: ["a"] });
  const runs = await addFlakyCli(ctx, [2], "failed to start conversation: backend returned an empty conversation id");
  await ctx.send("@a @c go");
  await ctx.concluded();
  assert.deepEqual(ctx.replies().map((e) => e.content).slice(2), ["a-REBUTTAL-2", "cli-reply-3", "a-CONCLUSION-3"]);
  assert.equal(runs(), 3);
  assert.ok(!ctx.orchestrator.listEvents(ctx.session.id).some((e) => /left the debate/.test(e.content)));
});

test("a refused login is not tried again, and the room shows the reason in one line", async (t) => {
  const ctx = await setupDebate(t);
  const runs = await addFlakyCli(
    ctx,
    [1, 2],
    'Error generating content. _ApiError: {"error":{"code":401,"message":"API key not valid. Please pass a valid API key."}}\n    at throwErrorIfNotOK (x.js:1:2)'
  );
  await ctx.send("@a @b @c go");
  await ctx.concluded();
  assert.equal(runs(), 1);
  const note = ctx.orchestrator.listEvents(ctx.session.id).find((e) => /left the debate/.test(e.content));
  assert.equal(note.content, "⚠ @c left the debate: API key not valid. Please pass a valid API key.");
});

test("the quota lookup waits until the debate is over", async (t) => {
  let during = 0;
  const ctx = await setupDebate(t, {
    reply: (_body, { orchestrator }) => {
      void orchestrator.refreshLiveQuotas(true);
      during += lookups;
    },
  });
  let lookups = 0;
  ctx.orchestrator.lookUpQuotas = async () => Boolean(++lookups);
  await ctx.send("@a @b go");
  await ctx.concluded();
  await waitFor(() => lookups, "quota lookup");
  assert.equal(during, 0);
  assert.equal(lookups, 1);
});
