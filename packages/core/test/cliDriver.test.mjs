import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { compileForApiAgent, resolveCliExecutable, runCliAgent } from "../dist/index.js";
import { makeFakeCli, makeTempDir } from "./helpers.mjs";

const ECHO_ARGS = "console.log(JSON.stringify(process.argv.slice(2)));";

const run = (agent, promptText, workspacePath, extra = {}) =>
  runCliAgent({ agent, delta: { promptText }, workspacePath, callbacks: { onChunk() {} }, ...extra });

test("agy receives prompts longer than the Windows command-line limit", async (t) => {
  const dir = makeTempDir(t);
  const cliCommand = makeFakeCli(
    dir,
    "stdinlength",
    'let n = 0; for await (const c of process.stdin) n += c.length; console.log("got " + n);'
  );
  const result = await run({ cliPreset: "agy", cliCommand }, "x".repeat(60_000), dir);
  assert.ok(Number(result.text.replace("got ", "")) >= 60_000, result.text);
});

test("a CLI in a path with spaces resolves and runs with its arguments intact", async (t) => {
  const dir = makeTempDir(t);
  const cliCommand = makeFakeCli(path.join(dir, "dir with space"), "echoargs", ECHO_ARGS);
  const cliArgs = ["--dir", "a b", "x&y"];
  assert.equal(await resolveCliExecutable(cliCommand), cliCommand);
  const result = await run({ cliPreset: "custom", cliCommand, cliArgs }, "hi", dir);
  assert.deepEqual(JSON.parse(result.text), cliArgs);
});

test("read-only and editing runs map to each CLI's own permission flags", async (t) => {
  const dir = makeTempDir(t);
  const cliCommand = makeFakeCli(dir, "echoargs", ECHO_ARGS);
  const expected = {
    claude: ["--permission-mode manual --disallowedTools=Write,Edit,NotebookEdit", "--permission-mode acceptEdits"],
    agy: ["--mode plan", "--mode accept-edits"],
    codex: ["--sandbox read-only", "--sandbox workspace-write"],
  };
  for (const [cliPreset, [readOnly, editing]] of Object.entries(expected)) {
    const args = async (ro) =>
      JSON.parse((await run({ cliPreset, cliCommand }, "hi", dir, { readOnly: ro })).text).join(" ");
    assert.ok((await args(true)).includes(readOnly), `${cliPreset} read-only`);
    assert.ok((await args(false)).includes(editing), `${cliPreset} editing`);
  }
});

test("an agent's own arguments cannot lift a read-only run", async (t) => {
  const dir = makeTempDir(t);
  const cliCommand = makeFakeCli(dir, "echoargs", ECHO_ARGS);
  const cliArgs = ["--dangerously-skip-permissions", "--permission-mode", "bypassPermissions", "--add-dir", "x"];
  const result = await run({ cliPreset: "claude", cliCommand, cliArgs }, "hi", dir, { readOnly: true });
  const args = JSON.parse(result.text);
  assert.equal(args.includes("--dangerously-skip-permissions"), false);
  assert.equal(args.includes("bypassPermissions"), false);
  assert.ok(args.join(" ").includes("--add-dir x"));
});

const CLAUDE_STREAM = [
  { type: "stream_event", event: { type: "content_block_start", content_block: { type: "thinking" } } },
  { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "C:\\w\\note.txt" } }] } },
  { type: "user", message: {} },
  { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } } },
  { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "lo" } } },
  { type: "assistant", message: { content: [{ type: "text", text: "Hello" }] } },
  { type: "result", result: "Hello" },
];
const AGY_STREAM = [
  { event: "init", init: {} },
  { event: "step_update", step_update: { state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path: "C:\\w\\note.txt" } } } },
  { event: "step_update", step_update: { state: "DONE", step_type: "tool", tool_name: "read_file" } },
  { event: "step_update", step_update: { state: "ACTIVE", step_type: "agent_response", text_delta: "Hel" } },
  { event: "step_update", step_update: { state: "DONE", step_type: "agent_response", text_delta: "lo", usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 5 } } },
  { event: "result", result: { status: "SUCCESS", response: "Hello" } },
];
const CODEX_STREAM = [
  { type: "item.completed", item: { type: "reasoning", text: "hmm" } },
  { type: "item.started", item: { type: "command_execution", command: "cat note.txt" } },
  { type: "item.completed", item: { type: "command_execution", command: "cat note.txt" } },
  { type: "item.completed", item: { type: "agent_message", text: "Hello" } },
];

for (const [cliPreset, stream, activity] of [
  ["claude", CLAUDE_STREAM, "Reading note.txt"],
  ["agy", AGY_STREAM, "Reading note.txt"],
  ["codex", CODEX_STREAM, "Running cat note.txt"],
]) {
  test(`${cliPreset} reports thinking, working and replying as it goes`, async (t) => {
    const dir = makeTempDir(t);
    const script = `for (const e of ${JSON.stringify(stream)}) console.log(JSON.stringify(e));`;
    const chunks = [];
    const result = await run({ cliPreset, cliCommand: makeFakeCli(dir, "fake", script) }, "hi", dir, {
      callbacks: { onChunk: (text, kind) => chunks.push({ text, kind }) },
    });
    assert.equal(result.text, "Hello");
    assert.equal(chunks.filter((c) => c.kind === "text").map((c) => c.text).join(""), "Hello");
    assert.deepEqual(chunks.filter((c) => c.kind === "tool").map((c) => c.text), [activity]);
    const order = chunks.map((c) => c.kind).filter((k, i, all) => k !== all[i - 1]);
    assert.equal(order.join(" ").endsWith("tool thinking text"), true, order.join(" "));
  });
}

test("agy reports real token usage and surfaces failed runs", async (t) => {
  const dir = makeTempDir(t);
  const cli = (name, events) =>
    makeFakeCli(dir, name, `for (const e of ${JSON.stringify(events)}) console.log(JSON.stringify(e));`);
  const ok = await run({ cliPreset: "agy", cliCommand: cli("ok", AGY_STREAM) }, "hi", dir);
  assert.deepEqual([ok.usage.inputTokens, ok.usage.outputTokens, ok.usage.cacheReadTokens], [10, 2, 5]);
  const failed = [{ event: "result", result: { status: "ERROR", error: "quota exhausted" } }];
  await assert.rejects(run({ cliPreset: "agy", cliCommand: cli("bad", failed) }, "hi", dir), /quota exhausted/);
});

test("Gemini API has no file tools, so it keeps receiving earlier attachments in full", async (t) => {
  const { writeFileSync } = await import("node:fs");
  const dir = makeTempDir(t);
  const file = path.join(dir, "notes.txt");
  writeFileSync(file, "ATTACHED-CONTENT");
  const compile = (provider) =>
    JSON.stringify(
      compileForApiAgent({
        agent: { id: "a", name: "A", handle: "a", provider },
        events: [
          {
            seqId: 1,
            actorId: "user",
            type: "user_message",
            content: "hi",
            visibility: "shared",
            metadata: { attachments: [{ path: file, name: "notes.txt", kind: "file" }] },
          },
        ],
        workspacePath: dir,
        skills: [],
      }).messages
    );
  assert.match(compile("gemini"), /ATTACHED-CONTENT/);
  assert.doesNotMatch(compile("anthropic"), /ATTACHED-CONTENT/);
});

test("agy is told which commands it may run, and a refused one is reported instead of an empty reply", async (t) => {
  const dir = makeTempDir(t);
  const echo = makeFakeCli(dir, "echostdin", 'let s = ""; for await (const c of process.stdin) s += c; console.log(s);');
  const readOnly = await run({ cliPreset: "agy", cliCommand: echo }, "hi", dir, { readOnly: true });
  assert.match(readOnly.text, /^hi\s[\s\S]*not in a plan or another file/);
  const editing = await run({ cliPreset: "agy", cliCommand: echo }, "hi", dir);
  assert.match(editing.text, /plus those allowed above/);

  const done = 'console.log(JSON.stringify({ result: { status: "SUCCESS", response: "" } }));';
  const denied = makeFakeCli(dir, "denied", `console.error('a tool required the "command" permission, so it was auto-denied'); ${done}`);
  await assert.rejects(run({ cliPreset: "agy", cliCommand: denied }, "hi", dir), /no permission for/);
  const silent = makeFakeCli(dir, "silent", done);
  await assert.rejects(run({ cliPreset: "agy", cliCommand: silent }, "hi", dir), /without an answer/);
});

test("Gemini CLI trusts the opened folder, and its errors carry no colour codes", async (t) => {
  const dir = makeTempDir(t);
  const ok = makeFakeCli(dir, "trust", "console.log(process.env.GEMINI_CLI_TRUST_WORKSPACE);");
  assert.equal((await run({ cliPreset: "gemini", cliCommand: ok }, "hi", dir)).text, "true");
  const bad = makeFakeCli(dir, "red", 'console.error("\\x1b[31mno key\\x1b[0m"); process.exit(55);');
  await assert.rejects(run({ cliPreset: "gemini", cliCommand: bad }, "hi", dir), /code 55: no key$/);
});
