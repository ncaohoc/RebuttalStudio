import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SkillSummary } from "@hivemind/shared";
import { LEGACY_WORKSPACE_DIR, WORKSPACE_DIR } from "../workspace/appDirs.js";

function parseFrontmatter(content: string): { name?: string; description?: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const block = match[1];
  const name = block.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
  const description = block
    .match(/^description:\s*(.+)$/m)?.[1]
    ?.trim()
    .replace(/^["']|["']$/g, "");
  return { name, description };
}

function scanDirectory(rootDir: string, source: string, out: SkillSummary[]): void {
  if (!fs.existsSync(rootDir)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillMd = path.join(rootDir, entry.name, "SKILL.md");
    if (!fs.existsSync(skillMd)) continue;
    try {
      const text = fs.readFileSync(skillMd, "utf8");
      const fm = parseFrontmatter(text);
      out.push({
        name: fm.name || entry.name,
        description: fm.description || "Custom skill",
        path: skillMd,
        source,
      });
    } catch {
      // ignore unreadable skill
    }
  }
}

export function discoverSkills(workspacePath?: string, extraDirs: string[] = []): SkillSummary[] {
  const home = os.homedir();
  const candidates: Array<{ dir: string; source: string }> = [
    { dir: path.join(home, WORKSPACE_DIR, "skills"), source: "rebuttal-global" },
    { dir: path.join(home, LEGACY_WORKSPACE_DIR, "skills"), source: "rebuttal-global" },
    { dir: path.join(home, ".claude", "skills"), source: "claude-global" },
    { dir: path.join(home, ".gemini", "config", "skills"), source: "gemini-global" },
  ];

  if (workspacePath) {
    candidates.unshift(
      { dir: path.join(workspacePath, WORKSPACE_DIR, "skills"), source: "workspace" },
      { dir: path.join(workspacePath, LEGACY_WORKSPACE_DIR, "skills"), source: "workspace" },
      { dir: path.join(workspacePath, ".claude", "skills"), source: "workspace-claude" }
    );
  }

  for (const dir of extraDirs) {
    candidates.push({ dir, source: "custom" });
  }

  const found: SkillSummary[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    const bucket: SkillSummary[] = [];
    scanDirectory(c.dir, c.source, bucket);
    for (const s of bucket) {
      if (!seen.has(s.name)) {
        seen.add(s.name);
        found.push(s);
      }
    }
  }
  return found;
}
