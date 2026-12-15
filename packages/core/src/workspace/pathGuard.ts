import fs from "node:fs";
import path from "node:path";

/**
 * Resolve symlinks/junctions, including for paths that do not exist yet (via the nearest existing
 * parent). Returns null when the destination cannot be verified: a dangling link, or a path we are
 * not allowed to inspect.
 */
function realPath(p: string): string | null {
  let current = path.resolve(p);
  const missing: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing);
    } catch {
      try {
        if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
      } catch {
        return null; // throwIfNoEntry only covers missing paths, not EPERM/EACCES.
      }
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...missing);
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** True when `target` is `root` itself or really lies inside it, after following links. */
export function isPathInside(root: string, target: string): boolean {
  const realRoot = realPath(root);
  const realTarget = realPath(target);
  if (realRoot === null || realTarget === null) return false;
  const rel = path.relative(realRoot, realTarget);
  // On Windows, path.relative returns an absolute path when the drives differ.
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
