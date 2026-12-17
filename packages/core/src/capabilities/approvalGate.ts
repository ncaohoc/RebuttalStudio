import crypto from "node:crypto";
import type { ApprovalPolicy, ApprovalRequest } from "@rebuttal/shared";

interface PendingApproval {
  request: ApprovalRequest;
  resolve: (approved: boolean) => void;
}

export class ApprovalGate {
  private policy: ApprovalPolicy = "ask";
  private pending = new Map<string, PendingApproval>();
  private onRequested?: (req: ApprovalRequest) => void;
  private onResolved?: (req: ApprovalRequest) => void;

  constructor(callbacks?: {
    onRequested?: (req: ApprovalRequest) => void;
    onResolved?: (req: ApprovalRequest) => void;
  }) {
    this.onRequested = callbacks?.onRequested;
    this.onResolved = callbacks?.onResolved;
  }

  getPolicy(): ApprovalPolicy {
    return this.policy;
  }

  setPolicy(policy: ApprovalPolicy): void {
    this.policy = policy;
    if (policy === "auto") {
      // Auto-approve any currently pending requests
      for (const id of Array.from(this.pending.keys())) {
        this.resolve(id, true);
      }
    }
  }

  listPending(): ApprovalRequest[] {
    return Array.from(this.pending.values()).map((p) => p.request);
  }

  requiresApproval(toolName: string): boolean {
    if (this.policy === "auto") return false;
    return toolName === "write_file" || toolName === "run_command" || toolName.startsWith("mcp__");
  }

  requestApproval(params: {
    sessionId: string;
    agentId: string;
    agentName: string;
    toolName: string;
    args: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<boolean> {
    if (params.signal?.aborted) return Promise.resolve(false);
    if (!this.requiresApproval(params.toolName)) {
      return Promise.resolve(true);
    }

    const req: ApprovalRequest = {
      id: crypto.randomUUID(),
      sessionId: params.sessionId,
      agentId: params.agentId,
      agentName: params.agentName,
      toolName: params.toolName,
      args: params.args,
      createdAt: new Date().toISOString(),
      status: "pending",
    };

    return new Promise<boolean>((resolve) => {
      // Stopping the run rejects the request, so it can neither hang nor be approved afterwards
      const onAbort = () => this.resolve(req.id, false);
      params.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(req.id, {
        request: req,
        resolve: (approved) => {
          params.signal?.removeEventListener("abort", onAbort);
          resolve(approved);
        },
      });
      this.onRequested?.(req);
    });
  }

  resolve(id: string, approved: boolean): ApprovalRequest | null {
    const entry = this.pending.get(id);
    if (!entry) return null;
    this.pending.delete(id);
    entry.request.status = approved ? "approved" : "rejected";
    this.onResolved?.(entry.request);
    entry.resolve(approved);
    return entry.request;
  }
}
