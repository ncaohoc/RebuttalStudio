import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createWorktree, mergeWorktree } from "../dist/index.js";
import { git, initRepo, makeFakeCli, setup, waitFor } from "./helpers.mjs";

// Logs its prompt and directory, then runs the script in act.mjs (if any) in its working directory.
const ACTING_CLI = `
import fs from "node:fs";
let prompt = "";
for await (const c of process.stdin.setEncoding("utf8")) prompt += c;
const name = process.argv[2];
fs.appendFileSync(new URL("./log.ndjson", import.meta.url), JSON.stringify({ name, prompt, cwd: process.cwd() }) + "\\n");
const act = new URL("./act.mjs", import.meta.url);
if (fs.existsSync(act)) await (await import(act.href)).default(name);
console.log("done");
`;

async function setupClis(t, { act, names = ["one"], policy = "auto", preset = "custom" } = {}) {
  const ctx = setup(t);
  const { dir, orchestrator, session } = ctx;
  const bin = path.join(dir, "bin");
  const cliCommand = makeFakeCli(bin, "acting", ACTING_CLI);
  if (act) fs.writeFileSync(path.join(bin, "act.mjs"), `import fs from "node:fs"; export default async (name) => { ${act} }`);
  for (const name of names) {
    const base = { id: name, name, handle: name, color: "#fff", enabled: true, driver: "cli" };
    await orchestrator.upsertAgent({ ...base, cliPreset: preset, cliCommand, cliArgs: [name] });
  }
  orchestrator.setApprovalPolicy(policy);
  const events = () => orchestrator.listEvents(session.id);
  const replies = () => events().filter((e) => e.type === "agent_message");
  const send = async (content) => {
    const expected = replies().length + names.length;
    await orchestrator.sendMessage({ sessionId: session.id, content });
    await waitFor(() => replies().length >= expected, "replies");
  };
  const warnings = () => events().filter((e) => e.type === "system_note" && e.content.includes("⚠"));
  const calls = () =>
    fs.readFileSync(path.join(bin, "log.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { ...ctx, send, warnings, calls, replies, events };
}

const repoFiles = { "src/a.txt": "a", "other/b.txt": "b", "dirty.txt": "x", "mine.txt": "m" };

test("a CLI agent editing outside its scope is reported with exactly those files", async (t) => {
  const act = `fs.writeFileSync("src/a.txt", "new"); fs.writeFileSync("other/b.txt", "new"); fs.writeFileSync("dirty.txt", "agent edit");`;
  const { workspace, send, warnings, replies } = await setupClis(t, { act });
  initRepo(workspace, repoFiles);
  fs.writeFileSync(path.join(workspace, "dirty.txt"), "user edit");
  fs.writeFileSync(path.join(workspace, "mine.txt"), "user edit, untouched by the agent");
  await send("@one [src/**] go");
  assert.equal(warnings().length, 1);
  assert.match(warnings()[0].content, /other\/b\.txt/);
  assert.match(warnings()[0].content, /dirty\.txt/);
  assert.doesNotMatch(warnings()[0].content, /src\/a\.txt|mine\.txt/);
  assert.deepEqual(replies()[0].metadata.filesChanged.sort(), ["dirty.txt", "other/b.txt", "src/a.txt"]);
});

test("edits inside the scope, including a plain folder scope, raise no warning", async (t) => {
  const { workspace, send, warnings } = await setupClis(t, { act: `fs.writeFileSync("src/a.txt", "new")` });
  initRepo(workspace, repoFiles);
  await send("@one [src] go");
  assert.deepEqual(warnings(), []);
});

test("with Ask first on, CLI agents are told to stay read-only and violations are reported", async (t) => {
  const { workspace, send, warnings, calls } = await setupClis(t, {
    policy: "ask",
    act: `fs.writeFileSync("src/a.txt", "new")`,
  });
  initRepo(workspace, repoFiles);
  await send("@one go");
  assert.match(calls()[0].prompt, /READ-ONLY/);
  assert.match(warnings()[0].content, /src\/a\.txt/);
});

test("parallel CLI agents that may edit get separate worktrees holding the uncommitted work", async (t) => {
  const act = `fs.writeFileSync("src/a.txt", "by " + name)`;
  const { workspace, send, calls, replies } = await setupClis(t, { act, names: ["one", "two"] });
  initRepo(workspace, repoFiles);
  fs.writeFileSync(path.join(workspace, "mine.txt"), "uncommitted");
  fs.writeFileSync(path.join(workspace, "new.txt"), "untracked");
  const before = git(workspace, "status", "--porcelain", "--", "mine.txt", "new.txt");
  await send("@one [src/**] @two go");

  const dirs = calls().map((c) => c.cwd);
  assert.equal(new Set(dirs).size, 2);
  for (const { cwd, name } of calls()) {
    assert.notEqual(fs.realpathSync(cwd), fs.realpathSync(workspace));
    assert.equal(fs.readFileSync(path.join(cwd, "mine.txt"), "utf8"), "uncommitted");
    assert.equal(fs.readFileSync(path.join(cwd, "new.txt"), "utf8"), "untracked");
    assert.equal(fs.readFileSync(path.join(cwd, "src/a.txt"), "utf8"), `by ${name}`);
  }
  assert.equal(fs.readFileSync(path.join(workspace, "src/a.txt"), "utf8"), "a");
  assert.equal(git(workspace, "status", "--porcelain", "--", "mine.txt", "new.txt"), before);
  assert.match(calls().find((c) => c.name === "one").prompt, /src\/\*\*/);
  for (const r of replies()) assert.deepEqual(r.metadata.filesChanged, ["src/a.txt"]);
});

test("read-only parallel agents and folders without Git share the workspace", async (t) => {
  const readOnly = await setupClis(t, { names: ["one", "two"], policy: "ask", preset: "claude" });
  initRepo(readOnly.workspace, repoFiles);
  await readOnly.send("@one @two go");
  const noGit = await setupClis(t, { names: ["one", "two"] });
  await noGit.send("@one @two go");
  for (const ctx of [readOnly, noGit]) {
    for (const c of ctx.calls()) assert.equal(fs.realpathSync(c.cwd), fs.realpathSync(ctx.workspace));
  }
  assert.match(noGit.warnings()[0].content, /overwrite/);
});

test("merging a worktree brings only the agent's edits and keeps uncommitted work", async (t) => {
  const { workspace } = setup(t);
  initRepo(workspace, repoFiles);
  fs.writeFileSync(path.join(workspace, "mine.txt"), "uncommitted");
  const wt = await createWorktree(workspace, "one");
  fs.writeFileSync(path.join(wt.path, "src/a.txt"), "agent");
  await mergeWorktree(workspace, wt.path, wt.branch);
  assert.equal(fs.readFileSync(path.join(workspace, "src/a.txt"), "utf8"), "agent");
  assert.equal(fs.readFileSync(path.join(workspace, "mine.txt"), "utf8"), "uncommitted");
  assert.match(git(workspace, "status", "--porcelain"), / M mine\.txt/);
});

test("merging edits on top of uncommitted work asks to commit first, then succeeds", async (t) => {
  const { workspace } = setup(t);
  initRepo(workspace, repoFiles);
  fs.writeFileSync(path.join(workspace, "mine.txt"), "uncommitted\n");
  const wt = await createWorktree(workspace, "one");
  fs.writeFileSync(path.join(wt.path, "mine.txt"), "uncommitted\nplus agent\n");
  await assert.rejects(mergeWorktree(workspace, wt.path, wt.branch), /[Cc]ommit your changes/);
  assert.equal(fs.readFileSync(path.join(workspace, "mine.txt"), "utf8"), "uncommitted\n");
  git(workspace, "commit", "-qam", "mine");
  await mergeWorktree(workspace, wt.path, wt.branch);
  assert.equal(fs.readFileSync(path.join(workspace, "mine.txt"), "utf8"), "uncommitted\nplus agent\n");
});

test("files an agent creates or links to are attached to its reply for preview", async (t) => {
  const act = `fs.writeFileSync("chart.png", "img"); fs.writeFileSync("note.md", "hi"); fs.writeFileSync("../outside.png", "no");`;
  const { workspace, dir, send, replies } = await setupClis(t, { act });
  initRepo(workspace, repoFiles);
  await send("@one go");
  const files = replies()[0].metadata.outputFiles;
  assert.deepEqual(files.map((f) => [f.name, f.isImage]).sort(), [["chart.png", true], ["note.md", false]]);

  const { collectOutputFiles } = await import("../dist/index.js");
  const link = `file:///${path.join(workspace, "src", "a.txt").replace(/\\/g, "/").replace(/^\//, "")}`;
  const text = `See [a](${link}#L3), ![c](chart.png), \`chart.png\`, [web](https://x.y/z.png), [no](../outside.png) and [gone](gone.txt)`;
  const found = collectOutputFiles({ text, cwd: workspace, workspacePath: workspace });
  assert.deepEqual(found.map((f) => f.name), ["a.txt", "chart.png"]);
  assert.ok(fs.existsSync(path.join(dir, "outside.png")));
});

test("the prompt states the Git permission, and pulled files raise no read-only warning", async (t) => {
  const { workspace, orchestrator, send, warnings, calls } = await setupClis(t, {
    policy: "ask",
    preset: "claude",
    act: `fs.appendFileSync("src/a.txt", "new"); (await import("node:child_process")).execSync("git -c user.name=t -c user.email=t@t commit -qam x");`,
  });
  initRepo(workspace, repoFiles);
  orchestrator.setGitPermission("sync");
  await send("@one go");
  assert.match(calls()[0].prompt, /\[GIT\]: The user allows you to fetch, pull/);
  assert.deepEqual(warnings(), []);
  orchestrator.setGitPermission("view");
  await send("@one go");
  assert.match(calls()[1].prompt, /"Git" button/);
});
