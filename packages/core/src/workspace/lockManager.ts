import crypto from "node:crypto";
import path from "node:path";
import type { FileLockInfo } from "@hivemind/shared";
import { isPathInside } from "./pathGuard.js";

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function globToRegex(glob: string): RegExp {
  const normalized = normalizeRelPath(glob);
  const escaped = normalized
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

/** A scope is a glob, or a plain file or folder path that includes everything below it. */
export function isInScope(relPath: string, scopes: string[]): boolean {
  return scopes.some((s) => {
    const scope = s.replace(/[/\\]+$/, "");
    return globToRegex(scope).test(relPath) || (!scope.includes("*") && globToRegex(`${scope}/**`).test(relPath));
  });
}

function patternsOverlap(a: string, b: string): boolean {
  const na = normalizeRelPath(a);
  const nb = normalizeRelPath(b);
  if (na === nb) return true;
  if (na === "**" || nb === "**" || na === "*" || nb === "*") return true;
  if (globToRegex(na).test(nb) || globToRegex(nb).test(na)) return true;
  // Prefix check for directory globs like src/api/** vs src/api/auth/**
  const baseA = na.replace(/\/\*\*$/, "").replace(/\/\*$/, "");
  const baseB = nb.replace(/\/\*\*$/, "").replace(/\/\*$/, "");
  return baseA === baseB || baseA.startsWith(`${baseB}/`) || baseB.startsWith(`${baseA}/`);
}

export class LockManager {
  private locks = new Map<string, FileLockInfo>();
  private onChange?: (locks: FileLockInfo[]) => void;

  constructor(onChange?: (locks: FileLockInfo[]) => void) {
    this.onChange = onChange;
  }

  listLocks(): FileLockInfo[] {
    return Array.from(this.locks.values());
  }

  /**
   * Tier 1 & Tier 2 Lock acquisition:
   * - Multiple readers on the same file/scope are ALWAYS allowed (Read-Parallel).
   * - Multiple writers on NON-overlapping files/scopes are ALWAYS allowed (Parallel on same workspace!).
   * - Conflicting writer vs writer (or writer vs reader) on overlapping path is rejected with clear owner info.
   */
  acquire(params: {
    agentId: string;
    agentName: string;
    pattern: string;
    mode: "read" | "write";
  }): { ok: true; lockId: string } | { ok: false; conflictWith: FileLockInfo } {
    const pattern = normalizeRelPath(params.pattern);
    for (const existing of this.locks.values()) {
      if (existing.agentId === params.agentId) continue;
      const conflictMode = params.mode === "write" || existing.mode === "write";
      if (conflictMode && patternsOverlap(existing.pattern, pattern)) {
        return { ok: false, conflictWith: existing };
      }
    }

    const id = crypto.randomUUID();
    const lock: FileLockInfo = {
      id,
      agentId: params.agentId,
      agentName: params.agentName,
      pattern,
      mode: params.mode,
      acquiredAt: new Date().toISOString(),
    };
    this.locks.set(id, lock);
    this.emit();
    return { ok: true, lockId: id };
  }

  release(lockId: string): void {
    if (this.locks.delete(lockId)) {
      this.emit();
    }
  }

  releaseAllForAgent(agentId: string): void {
    let changed = false;
    for (const [id, lock] of this.locks.entries()) {
      if (lock.agentId === agentId) {
        this.locks.delete(id);
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  /**
   * Validate that a target file path is within the agent's assigned parallel scopes (if any)
   * and does not conflict with another agent's write lock.
   */
  checkWriteAllowed(params: {
    workspacePath: string;
    targetAbsPath: string;
    agentId: string;
    assignedScopes?: string[];
  }): { ok: true; relPath: string } | { ok: false; reason: string } {
    const relPath = normalizeRelPath(path.relative(params.workspacePath, params.targetAbsPath));
    if (!isPathInside(params.workspacePath, params.targetAbsPath)) {
      return { ok: false, reason: `Path escapes workspace: ${relPath}` };
    }

    if (params.assignedScopes && params.assignedScopes.length > 0) {
      if (!isInScope(relPath, params.assignedScopes)) {
        return {
          ok: false,
          reason: `File "${relPath}" is outside assigned parallel scope(s): ${params.assignedScopes.join(", ")}`,
        };
      }
    }

    for (const existing of this.locks.values()) {
      if (existing.agentId === params.agentId) continue;
      if (existing.mode === "write" && patternsOverlap(existing.pattern, relPath)) {
        return {
          ok: false,
          reason: `File "${relPath}" is currently locked by ${existing.agentName} (${existing.pattern})`,
        };
      }
    }

    return { ok: true, relPath };
  }

  private emit(): void {
    this.onChange?.(this.listLocks());
  }
}
