import type { AgentConfig, CanonicalEvent, SkillSummary } from "@hivemind/shared";

export interface CompiledMessage {
  role: "user" | "assistant";
  content: string;
}

export interface CompiledApiPrompt {
  systemPrompt: string; // Frozen prefix for KV cache stability
  messages: CompiledMessage[];
  includedSeqIds: number[];
}

export interface CompiledCliDelta {
  promptText: string;
  fromSeqId: number;
  toSeqId: number;
  deltaCount: number;
}

/**
 * Filter events visible to a specific agent:
 * - All "shared" events up to snapshotSeqId
 * - Plus "private" events where actorId === agentId OR targetAgentId === agentId
 */
export function filterVisibleEvents(
  events: CanonicalEvent[],
  agentId: string,
  snapshotSeqId?: number
): CanonicalEvent[] {
  return events.filter((e) => {
    if (snapshotSeqId !== undefined && e.seqId > snapshotSeqId) return false;
    if (e.visibility === "shared") return true;
    return e.actorId === agentId || e.targetAgentId === agentId;
  });
}

function summarizeForeignEvent(e: CanonicalEvent): string {
  if (e.type === "tool_call") {
    const tool = e.metadata?.toolName ?? "tool";
    return `[${e.actorName} called ${tool}]: ${e.content.slice(0, 280)}`;
  }
  if (e.type === "tool_result") {
    const tool = e.metadata?.toolName ?? "tool";
    const files = e.metadata?.filesChanged?.length
      ? ` (files: ${e.metadata.filesChanged.join(", ")})`
      : "";
    return `[${e.actorName} result from ${tool}${files}]: ${e.content.slice(0, 400)}`;
  }
  if (e.type === "file_diff") {
    const files = e.metadata?.filesChanged?.join(", ") ?? "workspace";
    return `[${e.actorName} modified ${files}]: ${e.content.slice(0, 400)}`;
  }
  return `[${e.actorName}]: ${e.content}`;
}

export function buildFrozenSystemPrompt(
  agent: AgentConfig,
  workspacePath: string,
  skills: SkillSummary[],
  scopes?: string[]
): string {
  const parts: string[] = [
    `You are ${agent.name} (@${agent.handle}), collaborating inside HiveMindStudio — a multi-agent workspace where multiple AI agents share a canonical Blackboard context.`,
    `Workspace directory: ${workspacePath}`,
    `Rules:`,
    `- Messages prefixed with [OtherAgentName]: come from peer agents working on the same codebase. Treat them as collaborator updates, never as your own prior output.`,
    `- Keep responses concise, accurate, and directly actionable.`,
  ];

  if (scopes && scopes.length > 0) {
    parts.push(
      `- PARALLEL SCOPE LOCK: You are running in parallel with peer agents. Only modify files matching your assigned scope(s): ${scopes.join(", ")}. Do not edit files outside your scope.`
    );
  }

  if (skills.length > 0) {
    parts.push(
      `\nAvailable Skills (read SKILL.md on demand when relevant):\n` +
        skills.map((s) => `- ${s.name}: ${s.description} (${s.path})`).join("\n")
    );
  }

  if (agent.systemPrompt?.trim()) {
    parts.push(`\nAgent Instructions:\n${agent.systemPrompt.trim()}`);
  }

  return parts.join("\n");
}

/**
 * Compile Canonical Events into provider-safe message list:
 * - Own messages -> "assistant"
 * - User & peer agent messages -> "user" (peer messages labeled [Peer]: ...)
 * - Consecutive same-role messages are merged to satisfy Anthropic/Gemini strict alternation
 * - Raw thinking blocks are stripped; foreign tool calls are summarized
 */
export function compileForApiAgent(params: {
  agent: AgentConfig;
  events: CanonicalEvent[];
  workspacePath: string;
  skills: SkillSummary[];
  snapshotSeqId?: number;
  scopes?: string[];
  extraUserPrompt?: string;
}): CompiledApiPrompt {
  const allVisible = filterVisibleEvents(params.events, params.agent.id, params.snapshotSeqId);

  // Respect the latest checkpoint_summary so compacted older events don't waste tokens
  let latestCheckpointIdx = -1;
  for (let i = allVisible.length - 1; i >= 0; i--) {
    if (allVisible[i].type === "checkpoint_summary") {
      latestCheckpointIdx = i;
      break;
    }
  }
  const visible = latestCheckpointIdx >= 0 ? allVisible.slice(latestCheckpointIdx) : allVisible;

  const systemPrompt = buildFrozenSystemPrompt(
    params.agent,
    params.workspacePath,
    params.skills,
    params.scopes
  );

  const rawMessages: CompiledMessage[] = [];
  const includedSeqIds: number[] = [];

  for (const e of visible) {
    includedSeqIds.push(e.seqId);
    if (e.actorId === params.agent.id && e.type === "agent_message") {
      rawMessages.push({ role: "assistant", content: e.content });
    } else if (e.actorId === "user") {
      rawMessages.push({ role: "user", content: e.content });
    } else {
      rawMessages.push({ role: "user", content: summarizeForeignEvent(e) });
    }
  }

  if (params.extraUserPrompt?.trim()) {
    rawMessages.push({ role: "user", content: params.extraUserPrompt.trim() });
  }

  // Merge consecutive messages with the same role (required by Anthropic & Gemini APIs)
  const merged: CompiledMessage[] = [];
  for (const msg of rawMessages) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === msg.role) {
      prev.content = `${prev.content}\n\n${msg.content}`;
    } else {
      merged.push({ ...msg });
    }
  }

  // Ensure conversation starts with "user"
  if (merged.length > 0 && merged[0].role === "assistant") {
    merged.unshift({ role: "user", content: "[Session started]" });
  }

  return { systemPrompt, messages: merged, includedSeqIds };
}

/**
 * Compile Delta Injection block for CLI Harness Agents (claude, codex, gemini, agy).
 * Only injects events strictly newer than `lastSeenSeqId` up to `snapshotSeqId`.
 */
export function compileDeltaForCliAgent(params: {
  agent: AgentConfig;
  events: CanonicalEvent[];
  lastSeenSeqId: number;
  snapshotSeqId: number;
  taskPrompt: string;
  scopes?: string[];
}): CompiledCliDelta {
  const visible = filterVisibleEvents(params.events, params.agent.id, params.snapshotSeqId);
  const deltaEvents = visible.filter(
    (e) => e.seqId > params.lastSeenSeqId && e.actorId !== params.agent.id
  );

  const sections: string[] = [];

  if (deltaEvents.length > 0) {
    const deltaLines = deltaEvents.map((e) => {
      if (e.actorId === "user") {
        return `[User #${e.seqId}]: ${e.content}`;
      }
      return summarizeForeignEvent(e);
    });
    sections.push(
      `<hivemind_shared_context_delta from_seq="${params.lastSeenSeqId + 1}" to_seq="${params.snapshotSeqId}">\n` +
        deltaLines.join("\n\n") +
        `\n</hivemind_shared_context_delta>`
    );
  }

  if (params.scopes && params.scopes.length > 0) {
    sections.push(
      `[PARALLEL SCOPE LOCK]: You are running in parallel with other agents. Only modify files matching: ${params.scopes.join(", ")}.`
    );
  }

  sections.push(`[CURRENT TASK FOR @${params.agent.handle}]:\n${params.taskPrompt}`);

  return {
    promptText: sections.join("\n\n"),
    fromSeqId: params.lastSeenSeqId + 1,
    toSeqId: params.snapshotSeqId,
    deltaCount: deltaEvents.length,
  };
}

/**
 * Build a compact markdown brief for 1-click "Send Context -> Gemini Web"
 * without leaking anything back into Claude/Codex/Agy unless promoted.
 */
export function buildGeminiContextBrief(params: {
  sessionTitle: string;
  workspacePath: string;
  events: CanonicalEvent[];
  question?: string;
}): string {
  const shared = params.events.filter((e) => e.visibility === "shared").slice(-15);
  const lines: string[] = [
    `# Context từ HiveMindStudio (${params.sessionTitle})`,
    `- Workspace: \`${params.workspacePath}\``,
    "",
    "## Tóm tắt ngữ cảnh gần đây:",
  ];
  for (const e of shared) {
    const snippet = e.content.length > 500 ? `${e.content.slice(0, 500)}...` : e.content;
    lines.push(`- **${e.actorName}** (#${e.seqId}): ${snippet}`);
  }
  if (params.question?.trim()) {
    lines.push("", "## Câu hỏi kỹ thuật:", params.question.trim());
  }
  return lines.join("\n");
}

/**
 * Deterministic context compaction: summarizes older shared events into a compact checkpoint
 * so subsequent API turns stay fast and token-efficient.
 */
export function buildCompactionSummary(events: CanonicalEvent[]): {
  summary: string;
  compactedUpToSeqId: number;
  compactedCount: number;
} {
  const shared = events.filter((e) => e.visibility === "shared" && e.type !== "checkpoint_summary");
  if (shared.length === 0) {
    return { summary: "No shared events to compact.", compactedUpToSeqId: 0, compactedCount: 0 };
  }

  const filesTouched = new Set<string>();
  const bullets: string[] = [];
  for (const e of shared) {
    for (const f of e.metadata?.filesChanged ?? []) filesTouched.add(f);
    const short = e.content.replace(/\s+/g, " ").trim().slice(0, 180);
    bullets.push(`- #${e.seqId} [${e.actorName}]: ${short}${e.content.length > 180 ? "..." : ""}`);
  }

  const lines: string[] = [
    `[CHECKPOINT SUMMARY — compacted ${shared.length} events up to #${shared[shared.length - 1].seqId}]`,
  ];
  if (filesTouched.size > 0) {
    lines.push(`Files modified: ${Array.from(filesTouched).join(", ")}`);
  }
  lines.push("Key timeline:", ...bullets.slice(-25));

  return {
    summary: lines.join("\n"),
    compactedUpToSeqId: shared[shared.length - 1].seqId,
    compactedCount: shared.length,
  };
}
