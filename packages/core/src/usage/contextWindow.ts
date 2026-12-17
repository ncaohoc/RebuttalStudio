import type { AgentConfig } from "@rebuttal/shared";

/** Antigravity compacts a conversation itself at about 256k tokens, also on models that can read 1M. */
const AGY_LIMIT = 256_000;
const CLAUDE_STANDARD = 200_000;
const UNKNOWN = 128_000;

/** Names the model an agent runs on, to remember what its CLI reported about it. */
export const contextWindowKey = (agent: AgentConfig) =>
  [agent.cliPreset ?? agent.provider ?? agent.driver, agent.model || "default"].join(":");

/** Tokens an agent can read at once. `reported` is what its own CLI said; otherwise a cautious value. */
export function contextWindowOf(agent: AgentConfig, reported?: number): number {
  if (reported) return reported;
  const isClaude = agent.cliPreset === "claude" || agent.provider === "anthropic" || /claude/i.test(agent.model ?? "");
  if (isClaude) return CLAUDE_STANDARD;
  if (agent.cliPreset === "agy") return AGY_LIMIT;
  if (agent.cliPreset === "gemini" || agent.provider === "gemini") return 1_000_000;
  return UNKNOWN;
}

/**
 * Highest size a room's conversation may reach: 80% of what its smallest agent can read. The rest is for
 * the agent's own instructions and files, and for the turn that goes over the limit.
 */
export const maxContextLimit = (smallestWindow: number) => Math.floor((smallestWindow * 0.8) / 10_000) * 10_000;
