import type {
  AgentConfig,
  CanonicalEvent,
  DelegationTask,
  SkillSummary,
} from "@rebuttal/shared";
import { sinceLastSummary } from "@rebuttal/shared";
import { EFFORT_LEVELS } from "../room.js";
import { formatAttachmentRefs, formatAttachmentsForPrompt } from "../capabilities/attachments.js";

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
    `You are ${agent.name} (@${agent.handle}), collaborating inside RebuttalStudio — a multi-agent workspace where multiple AI agents share a canonical Blackboard context.`,
    `Workspace directory: ${workspacePath}`,
    `Rules:`,
    `- Messages prefixed with [OtherAgentName]: come from peer agents working on the same codebase. Treat them as collaborator updates, never as your own prior output.`,
    `- Keep responses concise, accurate, and directly actionable.`,
  ];

  if (agent.roleFlag?.trim()) {
    parts.push(`Assigned Project Role: [${agent.roleFlag.trim()}]. Focus on this role's responsibilities.`);
  }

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

  const visible = sinceLastSummary(allVisible);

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
      // The content was sent in full in the turn it was attached. Agents with file tools can read it
      // again; the Gemini API driver has none.
      const attached =
        params.agent.provider === "gemini"
          ? formatAttachmentsForPrompt(e.metadata?.attachments)
          : formatAttachmentRefs(e.metadata?.attachments);
      rawMessages.push({ role: "user", content: attached ? `${e.content}\n\n${attached}` : e.content });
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
 * Compile Delta Injection block for CLI Harness Agents (claude, codex, gemini, qwen, agy).
 * - Fix P0 #5: If `hasCliSession` is false (e.g. Codex/Gemini/Qwen/Agy or first Claude turn),
 *   includes full visible context since the latest checkpoint_summary so the CLI never loses memory.
 * - If `hasCliSession` is true (e.g. Claude with --resume), injects only events strictly newer than `lastSeenSeqId`.
 */
export function compileDeltaForCliAgent(params: {
  agent: AgentConfig;
  events: CanonicalEvent[];
  lastSeenSeqId: number;
  snapshotSeqId: number;
  taskPrompt: string;
  scopes?: string[];
  hasCliSession?: boolean;
  includeSnapshotEvent?: boolean; // The snapshot event is context, not the message behind taskPrompt
  managerWorkers?: AgentConfig[];
  fixedRoles?: boolean; // The user set up the workers: the Manager does not choose their role, model or effort
  teamNote?: string; // Who else is in the room
  readOnly?: boolean;
  gitNote?: string; // What this run may do with Git
  askNote?: string; // How this run may ask the user something
}): CompiledCliDelta {
  const allVisible = filterVisibleEvents(params.events, params.agent.id, params.snapshotSeqId);
  const sinceCheckpoint = sinceLastSummary(allVisible);

  const contextEvents = params.hasCliSession
    ? sinceCheckpoint.filter(
        (e) =>
          e.seqId > params.lastSeenSeqId &&
          // Own replies are already in the resumed session, except those from isolated delegated runs
          (e.actorId !== params.agent.id || e.metadata?.isolatedRun)
      )
    : sinceCheckpoint.filter((e) => params.includeSnapshotEvent || e.seqId < params.snapshotSeqId);

  const sections: string[] = [];

  if (contextEvents.length > 0) {
    const lines = contextEvents.map((e) => {
      if (e.actorId === "user") {
        return [`[User #${e.seqId}]: ${e.content}`, formatAttachmentRefs(e.metadata?.attachments)]
          .filter(Boolean)
          .join("\n");
      }
      if (e.actorId === params.agent.id) return `[You (${e.actorName}) #${e.seqId}]: ${e.content}`;
      return summarizeForeignEvent(e);
    });
    const tag = params.hasCliSession ? "rebuttal_shared_context_delta" : "rebuttal_shared_context";
    sections.push(
      `<${tag} from_seq="${contextEvents[0].seqId}" to_seq="${params.snapshotSeqId}">\n` +
        lines.join("\n\n") +
        `\n</${tag}>`
    );
  }

  if (params.agent.roleFlag?.trim()) {
    sections.push(`[ASSIGNED PROJECT ROLE]: ${params.agent.roleFlag.trim()}`);
  }

  if (params.teamNote) sections.push(params.teamNote);

  if (params.agent.systemPrompt?.trim()) {
    sections.push(`[AGENT INSTRUCTIONS]:\n${params.agent.systemPrompt.trim()}`);
  }

  if (params.scopes && params.scopes.length > 0) {
    sections.push(
      `[PARALLEL SCOPE LOCK]: You are running in parallel with other agents. Only modify files matching: ${params.scopes.join(", ")}.`
    );
  }

  if (params.readOnly) {
    sections.push(
      `[READ-ONLY RUN]: The user has not allowed file changes. Do not edit files or run commands that change them, apart from Git commands allowed below. Answer directly; if changes are needed, describe them and mention that switching "Ask first" to "Auto-approve" lets you apply them.`
    );
  }

  if (params.gitNote) sections.push(params.gitNote);
  if (params.askNote) sections.push(params.askNote);

  if (params.managerWorkers && params.managerWorkers.length > 0) {
    sections.push(buildManagerDelegationAppendix(params.managerWorkers, params.fixedRoles));
  }

  sections.push(`[CURRENT TASK FOR @${params.agent.handle}]:\n${params.taskPrompt}`);

  return {
    promptText: sections.join("\n\n"),
    fromSeqId: contextEvents[0]?.seqId ?? params.lastSeenSeqId + 1,
    toSeqId: params.snapshotSeqId,
    deltaCount: contextEvents.length,
  };
}

/**
 * Manager Orchestration: instructs the Manager agent how to delegate scoped sub-tasks
 * to peer workers so workers only consume tokens for their assigned slice.
 */
export function buildManagerDelegationAppendix(
  workers: AgentConfig[],
  fixedRoles = false
): string {
  const roster = workers
    .map((w) => {
      const info = [
        w.roleFlag && `role: ${w.roleFlag}`,
        w.model && `model: ${w.model}`,
        w.effort && `effort: ${w.effort}`,
        w.scopes?.length && `files: ${w.scopes.join(", ")}`,
      ].filter(Boolean);
      return `- @${w.handle} (${w.name}, ${w.driver.toUpperCase()})${info.length ? ` | ${info.join(" | ")}` : ""}`;
    })
    .join("\n");
  return [
    `[MANAGER ROLE — LEAD ORCHESTRATOR]`,
    `You hold the Manager flag. You received this user request FIRST so peer workers spend 0 tokens unless you delegate to them.`,
    `Available peer workers:`,
    roster,
    `Evaluate the request. If it is simple, answer directly. If it should be split across peer workers, ${
      fixedRoles
        ? "give each slice to the worker whose role fits it, never give two workers the same work, and leave out workers that are not needed. Their role, model and effort are fixed by the user. Put the slices"
        : "recommend the best agent + roleFlag + model + effort + scopes + optional curated context/files for each slice"
    } in a fenced \`rebuttal-delegate\` JSON block at the end of your response:`,
    "```rebuttal-delegate",
    `[`,
    `  {`,
    `    "agent": "${workers[0]?.handle ?? "codex"}",`,
    ...(fixedRoles ? [] : [`    "roleFlag": "Backend",`, `    "model": "opus",`, `    "effort": "medium",`]),
    `    "scopes": ["src/api/**"],`,
    `    "files": ["src/api/auth.ts"],`,
    `    "contextSeqIds": [1, 3],`,
    `    "context": "Only the exact architectural notes this worker needs",`,
    `    "task": "Specific self-contained sub-task"`,
    `  }`,
    `]`,
    "```",
    `Fields \`files\`, \`contextSeqIds\`, and \`context\` are optional — include ONLY what each worker strictly needs so zero tokens are wasted. After all workers finish, you will automatically receive their results to synthesize a final report for the user.`,
  ].join("\n");
}

export function parseDelegationTasks(text: string): DelegationTask[] {
  const match = text.match(/```rebuttal-delegate\s*\r?\n([\s\S]*?)```/i);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[1].trim()) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map((item) => {
        const rawEffort = String(item.effort ?? "").toLowerCase();
        const effort = EFFORT_LEVELS.find((e) => e === rawEffort);
        return {
          agent: String(item.agent ?? "").replace(/^@/, "").trim(),
          task: String(item.task ?? "").trim(),
          roleFlag: item.roleFlag ? String(item.roleFlag).trim() : undefined,
          model: item.model ? String(item.model).trim() : undefined,
          effort,
          scopes: Array.isArray(item.scopes)
            ? item.scopes.map((s) => String(s).trim()).filter(Boolean)
            : undefined,
          context: item.context ? String(item.context).trim() : undefined,
          contextSeqIds: Array.isArray(item.contextSeqIds)
            ? item.contextSeqIds.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0)
            : undefined,
          files: Array.isArray(item.files)
            ? item.files.map((f) => String(f).trim()).filter(Boolean)
            : undefined,
        };
      })
      .filter((t) => Boolean(t.agent && t.task));
  } catch {
    return [];
  }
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
    `# Context từ RebuttalStudio (${params.sessionTitle})`,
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

/** Asks an agent to summarize a room, for the moment its context reaches the limit. */
export function buildSummaryPrompt(events: CanonicalEvent[]): string {
  const lines = events.map((e) => {
    const files = e.metadata?.filesChanged?.length ? `\n(files changed: ${e.metadata.filesChanged.join(", ")})` : "";
    const attached = formatAttachmentRefs(e.metadata?.attachments);
    const text = e.actorId === "user" ? `[User]: ${e.content}` : summarizeForeignEvent(e);
    return `${text}${files}${attached ? `\n${attached}` : ""}`;
  });
  return [
    `<conversation>\n${lines.join("\n\n")}\n</conversation>`,
    [
      `[CONTEXT SUMMARY]`,
      `The conversation above between a user and several AI agents has grown too long. Your summary replaces it: the agents will continue from your summary alone, so anything you leave out is forgotten.`,
      `Cover, leaving out sections that do not apply:`,
      `1. What the user wants, with every instruction, preference and limit they gave, quoted where the wording matters.`,
      `2. What was done and decided, and why, with exact file paths, names, commands and numbers.`,
      `3. The position of each agent by name where they disagree, and what is settled.`,
      `4. Errors met and how they were fixed.`,
      `5. The latest exchange in more detail: the last request, how far it got, and what is left to do.`,
      `If the conversation starts with an earlier summary, carry over what still matters.`,
      `Write in the language the user writes in, at most about 1000 words. Do not use tools, do not continue the work, and reply with the summary only.`,
    ].join("\n"),
  ].join("\n\n");
}

/** Summary without an agent, for when none can write one: the start of each recent message. */
export function buildFallbackSummary(events: CanonicalEvent[]): string {
  const earlier = events.find((e) => e.type === "checkpoint_summary");
  const recent = events.filter((e) => e !== earlier);
  const files = new Set(recent.flatMap((e) => e.metadata?.filesChanged ?? []));
  return [
    earlier?.content.slice(0, 8000),
    files.size > 0 && `Files modified: ${[...files].join(", ")}`,
    "Latest messages, shortened:",
    ...recent.slice(-25).map((e) => {
      const text = e.content.replace(/\s+/g, " ").trim();
      return `- #${e.seqId} [${e.actorName}]: ${text.slice(0, 180)}${text.length > 180 ? "..." : ""}`;
    }),
  ]
    .filter(Boolean)
    .join("\n");
}
