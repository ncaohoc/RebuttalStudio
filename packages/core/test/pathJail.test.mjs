import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { LockManager, executeWorkspaceTool, isPathInside } from "../dist/index.js";
import { makeTempDir } from "./helpers.mjs";

function setup(t) {
  const dir = makeTempDir(t);
  const workspacePath = path.join(dir, "ws");
  fs.mkdirSync(workspacePath);
  fs.mkdirSync(path.join(dir, "ws-secret"));
  fs.writeFileSync(path.join(dir, "ws-secret", "s.txt"), "TOPSECRET");
  fs.writeFileSync(path.join(workspacePath, "..ok.txt"), "fine");
  const tool = async (toolName, args) =>
    (
      await executeWorkspaceTool({
        toolName,
        args,
        workspacePath,
        agentId: "a",
        agentName: "A",
        lockManager: new LockManager(),
      })
    ).output;
  return { tool, dir, workspacePath };
}

test("read_file cannot reach a sibling directory sharing the workspace prefix", async (t) => {
  const { tool } = setup(t);
  assert.match(await tool("read_file", { path: "../ws-secret/s.txt" }), /escapes workspace/);
});

test("list_files cannot reach a sibling directory sharing the workspace prefix", async (t) => {
  const { tool } = setup(t);
  assert.match(await tool("list_files", { dir: "../ws-secret" }), /escapes workspace/);
});

test("files inside the workspace stay readable, even when named with leading dots", async (t) => {
  const { tool } = setup(t);
  assert.equal(await tool("read_file", { path: "..ok.txt" }), "fine");
  assert.match(await tool("list_files", {}), /\.\.ok\.txt/);
});

test("writes to another drive are rejected", { skip: process.platform !== "win32" }, () => {
  const check = new LockManager().checkWriteAllowed({
    workspacePath: "C:\\ws",
    targetAbsPath: "D:\\outside.txt",
    agentId: "a",
  });
  assert.equal(check.ok, false);
});

test("links pointing outside the workspace cannot be read or written through", async (t) => {
  const { tool, dir, workspacePath } = setup(t);
  fs.symlinkSync(path.join(dir, "ws-secret"), path.join(workspacePath, "link"), "junction");
  assert.match(await tool("read_file", { path: "link/s.txt" }), /escapes workspace/);
  assert.match(await tool("write_file", { path: "link/new.txt", content: "x" }), /escapes workspace/);
  assert.equal(fs.existsSync(path.join(dir, "ws-secret", "new.txt")), false);
});

test("new files in new folders can be written, and a linked workspace root still works", async (t) => {
  const { tool, dir, workspacePath } = setup(t);
  assert.match(await tool("write_file", { path: "a/b/c.txt", content: "x" }), /Wrote/);
  fs.symlinkSync(workspacePath, path.join(dir, "ws-link"), "junction");
  assert.equal(isPathInside(path.join(dir, "ws-link"), path.join(dir, "ws-link", "a", "b", "c.txt")), true);
});

test("a path that cannot be inspected counts as outside instead of throwing", (t) => {
  const { workspacePath } = setup(t);
  const denied = () => {
    throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
  };
  const target = path.join(workspacePath, "locked", "file.txt");
  const realpathSync = fs.realpathSync;
  t.mock.method(fs, "realpathSync", (p) => (p === target ? denied() : realpathSync(p)));
  t.mock.method(fs, "lstatSync", denied);
  assert.equal(isPathInside(workspacePath, target), false);
});
