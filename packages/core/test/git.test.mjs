import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  EventStore,
  createWorktree,
  getGitStatus,
  gitCommandPatterns,
  lookCommandPatterns,
  listChangedSince,
  listPullRequests,
  parsePullRequests,
  runCliAgent,
  syncWithRemote,
  takeWorkspaceSnapshot,
} from "../dist/index.js";
import { git, initRepo, makeFakeCli, makeTempDir } from "./helpers.mjs";

/** A repository whose upstream has one commit it has not pulled yet. */
function makeClones(t) {
  const dir = makeTempDir(t);
  const [remote, mine, other] = ["remote.git", "mine", "other"].map((n) => path.join(dir, n));
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  fs.mkdirSync(mine);
  initRepo(mine, { "a.txt": "a", "b.txt": "b" });
  git(mine, "branch", "-M", "main");
  git(mine, "remote", "add", "origin", remote);
  git(mine, "push", "-qu", "origin", "main");
  git(dir, "clone", "-q", remote, other);
  fs.writeFileSync(path.join(other, "new.txt"), "new");
  git(other, "add", "-A");
  git(other, "commit", "-qm", "new");
  git(other, "push", "-q");
  return { dir, mine, other };
}

const cliArgs = async (t, agent, extra) => {
  const dir = makeTempDir(t);
  const cliCommand = makeFakeCli(dir, "echoargs", "console.log(JSON.stringify(process.argv.slice(2)));");
  const run = { agent: { cliCommand, ...agent }, delta: { promptText: "hi" }, workspacePath: dir };
  const { text } = await runCliAgent({ ...run, callbacks: { onChunk() {} }, ...extra });
  return JSON.parse(text);
};

test("status shows the distance to the upstream and uncommitted files; fetch and pull update it", async (t) => {
  const { mine } = makeClones(t);
  fs.writeFileSync(path.join(mine, "a.txt"), "edited");
  fs.writeFileSync(path.join(mine, "draft.txt"), "draft");
  assert.equal((await getGitStatus(mine)).behind, 0);
  assert.equal((await syncWithRemote(mine, "fetch")).ok, true);
  const { lastFetchAt, ...status } = await getGitStatus(mine);
  assert.ok(Date.parse(lastFetchAt));
  assert.deepEqual(status, {
    branch: "main", upstream: "origin/main", ahead: 0, behind: 1, changed: 1, untracked: 1, conflicted: 0,
  });
  assert.equal((await syncWithRemote(mine, "pull")).ok, true);
  assert.equal((await getGitStatus(mine)).behind, 0);
  assert.equal(fs.readFileSync(path.join(mine, "a.txt"), "utf8"), "edited");
});

test("pull refuses diverged branches and leaves them untouched", async (t) => {
  const { mine } = makeClones(t);
  fs.writeFileSync(path.join(mine, "a.txt"), "mine");
  git(mine, "commit", "-qam", "mine");
  const head = git(mine, "rev-parse", "HEAD");
  const result = await syncWithRemote(mine, "pull");
  assert.equal(result.ok, false);
  assert.ok(result.output);
  assert.equal(git(mine, "rev-parse", "HEAD"), head);
});

test("a folder outside Git has no status", async (t) => {
  const dir = makeTempDir(t);
  assert.equal(await getGitStatus(dir), null);
  assert.ok((await listPullRequests(dir)).error);
});

test("files that arrive through Git are told apart from direct edits", async (t) => {
  const { mine } = makeClones(t);
  fs.writeFileSync(path.join(mine, "a.txt"), "user edit");
  const before = await takeWorkspaceSnapshot(mine);
  git(mine, "commit", "-qam", "mine");
  git(mine, "pull", "-q", "--no-rebase");
  fs.writeFileSync(path.join(mine, "b.txt"), "agent edit");
  assert.deepEqual(await listChangedSince(mine, before), ["a.txt", "b.txt", "new.txt"]);
  assert.deepEqual(await listChangedSince(mine, before, true), ["b.txt"]);
});

test("pull requests show whether they are merged, closed or waiting", () => {
  const pr = (over) => ({ number: 1, title: "t", url: "u", state: "OPEN", isDraft: false, headRefName: "b", ...over });
  const parse = (over) => parsePullRequests(JSON.stringify([pr(over)]))[0];
  assert.equal(parse({ state: "MERGED" }).status, "merged");
  assert.equal(parse({ state: "CLOSED", isDraft: true }).status, "closed");
  assert.equal(parse({ isDraft: true }).status, "draft");
  assert.equal(parse({ reviewDecision: "REVIEW_REQUIRED" }).status, "review_required");
  assert.equal(parse({ reviewDecision: "CHANGES_REQUESTED" }).status, "changes_requested");
  assert.equal(parse({ reviewDecision: "APPROVED" }).status, "approved");
  assert.equal(parse({ reviewDecision: "" }).status, "open");

  const done = { status: "COMPLETED", conclusion: "SUCCESS" };
  const checks = (...statusCheckRollup) => parse({ statusCheckRollup }).checks;
  assert.equal(checks(), undefined);
  assert.equal(checks(done, { state: "SUCCESS" }), "passed");
  assert.equal(checks(done, { status: "IN_PROGRESS", conclusion: "" }), "pending");
  assert.equal(checks({ status: "QUEUED" }, { status: "COMPLETED", conclusion: "FAILURE" }), "failed");
});

test("each Git permission level allows only its own commands", async (t) => {
  const args = async (gitPermission, readOnly = true) =>
    (await cliArgs(t, { cliPreset: "claude" }, { gitPermission, readOnly })).join("\n");
  assert.doesNotMatch(await args("view"), /--allowedTools/);
  const sync = await args("sync");
  assert.match(sync, /Bash\(git pull:\*\)/);
  assert.match(sync, /--disallowedTools=Write,Edit,NotebookEdit/); // still no file edits
  assert.doesNotMatch(sync, /\(git push:\*\)|gh pr create/);
  assert.match(await args("full", false), /Bash\(git push:\*\).*gh pr create/);
});

test("Antigravity may always look around, but gets Git rules in editing runs only; other CLIs get none", async (t) => {
  const full = { gitPermission: "full" };
  const editing = await cliArgs(t, { cliPreset: "agy" }, full);
  assert.match(JSON.parse(editing[editing.indexOf("--settings") + 1]).permissions.allow.join(), /git push/);
  const reading = await cliArgs(t, { cliPreset: "agy" }, { ...full, readOnly: true });
  const rules = JSON.parse(reading[reading.indexOf("--settings") + 1]).permissions.allow.join();
  assert.match(rules, /Get-ChildItem/);
  assert.doesNotMatch(rules, /git (push|pull|commit|add|fetch)|gh pr/);
  const own = ["--settings", "mine.json"];
  assert.equal((await cliArgs(t, { cliPreset: "agy", cliArgs: own }, full)).filter((a) => a === "--settings").length, 1);
  assert.deepEqual(await cliArgs(t, { cliPreset: "codex" }, full), await cliArgs(t, { cliPreset: "codex" }, {}));
});

test("command patterns refuse forcing, deleting and chaining other commands", () => {
  const { allow, deny } = gitCommandPatterns("full");
  const runs = (cmd) => allow.some((p) => new RegExp(p).test(cmd)) && !deny.some((p) => new RegExp(p).test(cmd));
  for (const cmd of [
    "git pull --ff-only origin main",
    'git commit -m "fix: a; b (c)"',
    "git push -u origin HEAD:my-feature",
    "git push",
    'gh pr create --title "A b" --body "c"',
  ]) assert.equal(runs(cmd), true, cmd);
  for (const cmd of [
    "git push --force",
    "git push origin HEAD -f",
    "git push --forc",
    'git push origin "+HEAD:main"',
    "git push origin :main",
    "git push origin --delete main",
    "git pull; rm -rf .",
    "git pull && echo hi",
    'git commit -m "$(rm x)"',
    'git commit -m "a\\" "; rm x; "',
    "git commit -m (Remove-Item x)",
    "git pull\nrm x",
    "git fetch --upload-pack=evil",
    "git reset --hard",
    "git -c core.pager=evil pull",
    "gh pr merge 1",
  ]) assert.equal(runs(cmd), false, cmd);
  assert.equal(gitCommandPatterns("sync").allow.some((p) => new RegExp(p).test("git push")), false);
});

test("commands that only look cannot write, chain or reach another computer", () => {
  const { allow, deny } = lookCommandPatterns();
  const runs = (cmd) => allow.some((p) => new RegExp(p).test(cmd)) && !deny.some((p) => new RegExp(p).test(cmd));
  for (const cmd of ["Get-ChildItem -Force", 'Get-ChildItem -Path "C:\\a b" -Recurse', "ls", "git log -1", "git diff HEAD"]) {
    assert.equal(runs(cmd), true, cmd);
  }
  for (const cmd of [
    "Get-ChildItem | Remove-Item",
    "Get-ChildItem > out.txt",
    "ls; rm x",
    "Get-ChildItem $(rm x)",
    "ls \\\\evil\\share",
    'dir "//evil/share"',
    "git diff --output=x",
    "git log --ext-diff",
    "git commit -m x",
    "Remove-Item x",
  ]) assert.equal(runs(cmd), false, cmd);
});

test("the chat log and agent worktrees stay out of Git; skills can still be committed", async (t) => {
  const dir = makeTempDir(t);
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  initRepo(repo, { "a.txt": "a" });
  const store = new EventStore(path.join(dir, "t.db"));
  const session = store.createSession("s", repo);
  store.appendEvent({
    sessionId: session.id, actorId: "user", actorName: "You", type: "user_message", content: "secret", visibility: "shared",
  });
  store.close();
  await createWorktree(repo, "claude");
  assert.match(fs.readFileSync(path.join(repo, ".rebuttal", "thread.md"), "utf8"), /secret/);
  assert.equal((await getGitStatus(repo)).untracked, 0);
  git(repo, "add", "-A");
  assert.equal(git(repo, "diff", "--cached", "--name-only").toString().trim(), "");

  const skill = path.join(repo, ".rebuttal", "skills", "x");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "x");
  assert.equal((await getGitStatus(repo)).untracked, 1);
});
