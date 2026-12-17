import fs from "node:fs";
import path from "node:path";
import type { AttachmentInfo } from "@rebuttal/shared";

const IGNORE_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".venv", "__pycache__"]);
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|zip|tar|gz|7z|exe|dll|so|dylib|mp4|mp3|wav|woff2?|ttf|eot|db|sqlite)$/i;

function listFolderTree(dirPath: string, maxEntries = 60, maxDepth = 2): string[] {
  const out: string[] = [];
  const walk = (cur: string, relPrefix: string, depth: number) => {
    if (depth > maxDepth || out.length >= maxEntries) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= maxEntries) break;
      if (e.isDirectory() && IGNORE_DIRS.has(e.name)) continue;
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        out.push(`${rel}/`);
        walk(path.join(cur, e.name), rel, depth + 1);
      } else {
        out.push(rel);
      }
    }
  };
  walk(dirPath, "", 0);
  return out;
}

/** One line per attachment from an earlier turn: its content was already sent once. */
export function formatAttachmentRefs(attachments?: AttachmentInfo[]): string {
  return (attachments ?? [])
    .map((a) => `[Attached earlier, read on demand: ${path.resolve(a.path)} (${a.kind})]`)
    .join("\n");
}

export function formatAttachmentsForPrompt(attachments?: AttachmentInfo[]): string {
  if (!attachments || attachments.length === 0) return "";
  const blocks: string[] = ["<attached_files_and_folders>"];

  for (const att of attachments.slice(0, 12)) {
    const abs = path.resolve(att.path);
    if (!fs.existsSync(abs)) {
      blocks.push(`[Missing ${att.kind}]: ${abs}`);
      continue;
    }

    try {
      const stat = fs.statSync(abs);
      if (stat.isDirectory() || att.kind === "folder") {
        const tree = listFolderTree(abs);
        blocks.push(
          `[Attached Folder: ${abs}]\nFiles (${tree.length}${tree.length >= 60 ? "+" : ""}):\n` +
            tree.map((f) => `  - ${f}`).join("\n")
        );
      } else if (BINARY_EXT.test(abs) || stat.size > 256 * 1024) {
        blocks.push(`[Attached File: ${abs}] (${Math.round(stat.size / 1024)} KB — binary or large file, read on demand)`);
      } else {
        const text = fs.readFileSync(abs, "utf8");
        const clipped = text.length > 12_000 ? `${text.slice(0, 12_000)}\n... (truncated)` : text;
        blocks.push(`[Attached File: ${abs}]\n\`\`\`\n${clipped}\n\`\`\``);
      }
    } catch (err: unknown) {
      blocks.push(`[Attached ${att.kind}: ${abs}] (unreadable: ${err instanceof Error ? err.message : String(err)})`);
    }
  }

  blocks.push("</attached_files_and_folders>");
  return blocks.join("\n\n");
}
