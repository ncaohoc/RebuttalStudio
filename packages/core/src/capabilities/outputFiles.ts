import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AttachmentInfo } from "@rebuttal/shared";
import { isPathInside } from "../workspace/pathGuard.js";

const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
const MAX_FILES = 30;

/** Files the studio may show: the workspace, plus the folder where Antigravity saves generated artifacts. */
export function isPreviewable(workspacePath: string, target: string): boolean {
  const agyArtifacts = path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
  return isPathInside(workspacePath, target) || isPathInside(agyArtifacts, target);
}

/** Markdown links and images, plus image names in inline code. */
function extractFileRefs(text: string): string[] {
  const refs: string[] = [];
  for (const m of text.matchAll(/\]\(<?([^)>\n]+)>?\)|`([^`\n]+)`/g)) {
    if (m[1]) refs.push(m[1].trim());
    else if (IMAGE_RE.test(m[2])) refs.push(m[2].trim());
  }
  return refs;
}

function resolveRef(ref: string, cwd: string): string | null {
  const clean = ref.replace(/#L?\d+(-L?\d+)?$/i, "").replace(/(\.\w+):\d+(:\d+)?$/, "$1");
  try {
    if (/^file:/i.test(clean)) return fileURLToPath(clean);
    if (/^[a-z][a-z0-9+.-]+:/i.test(clean) || clean.startsWith("#")) return null;
    return path.resolve(cwd, decodeURI(clean));
  } catch {
    return null;
  }
}

/** Existing files an agent linked to or changed, for previewing next to its reply. */
export function collectOutputFiles(params: {
  text: string;
  filesChanged?: string[];
  cwd: string;
  workspacePath: string;
}): AttachmentInfo[] {
  const { text, filesChanged = [], cwd, workspacePath } = params;
  const candidates = [
    ...extractFileRefs(text).map((ref) => resolveRef(ref, cwd)),
    ...filesChanged.map((f) => path.resolve(cwd, f)),
  ];
  const files: AttachmentInfo[] = [];
  for (const abs of new Set(candidates)) {
    if (files.length >= MAX_FILES) break;
    if (!abs || !fs.statSync(abs, { throwIfNoEntry: false })?.isFile()) continue;
    if (!isPreviewable(workspacePath, abs)) continue;
    files.push({ path: abs, name: path.basename(abs), kind: "file", isImage: IMAGE_RE.test(abs) });
  }
  return files;
}
