import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { resolveCliExecutable, runCliAgent } from "../dist/index.js";
import { makeFakeCli, makeTempDir } from "./helpers.mjs";

const run = (agent, promptText, workspacePath) =>
  runCliAgent({ agent, delta: { promptText }, workspacePath, callbacks: { onChunk() {} } });

test("agy receives prompts longer than the Windows command-line limit", async (t) => {
  const dir = makeTempDir(t);
  // Node stands in for agy: with no prompt argument, it executes what it reads from stdin.
  const prompt = `console.log("got stdin");//${"x".repeat(60_000)}`;
  const result = await run({ cliPreset: "agy", cliCommand: process.execPath }, prompt, dir);
  assert.equal(result.text, "got stdin");
});

test("a CLI in a path with spaces resolves and runs with its arguments intact", async (t) => {
  const dir = makeTempDir(t);
  const cliCommand = makeFakeCli(
    path.join(dir, "dir with space"),
    "echoargs",
    "console.log(JSON.stringify(process.argv.slice(2)));"
  );
  const cliArgs = ["--dir", "a b", "x&y"];
  assert.equal(await resolveCliExecutable(cliCommand), cliCommand);
  const result = await run({ cliPreset: "custom", cliCommand, cliArgs }, "hi", dir);
  assert.deepEqual(JSON.parse(result.text), cliArgs);
});
