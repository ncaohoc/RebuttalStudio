import type { AgentConfig, EffortLevel, ModelOption, RoomMember } from "@hivemind/shared";
import { AVATAR_NAMES } from "./components/Avatar";

const VENDOR_WORDS = new Set(["claude", "gemini", "models", "latest", "preview", "pro"]);

/** Effort levels an agent accepts; empty when it has no such setting. */
export function effortsOf(agent?: AgentConfig, model?: ModelOption): EffortLevel[] {
  if (!agent || agent.driver !== "cli") return [];
  if (model?.efforts) return model.efforts;
  if (agent.cliPreset === "claude" || agent.cliPreset === "agy") return ["low", "medium", "high", "xhigh", "max"];
  return agent.cliPreset === "codex" ? ["low", "medium", "high"] : [];
}

const labelOf = (agent: AgentConfig, models: ModelOption[], model?: string) =>
  model ? (models.find((m) => m.id === model)?.label ?? model).replace(/\s*\(latest\)$/, "") : agent.name;

/** "claude-opus-5-5" -> "opus", "gemini-4-neon" -> "neon" */
const handleWord = (agent: AgentConfig, model?: string) =>
  model
    ?.toLowerCase()
    .split(/[^a-z0-9]+/)
    .find((w) => /^[a-z]{3,}$/.test(w) && !VENDOR_WORDS.has(w)) ?? agent.handle;

function suggestIdentity(agent: AgentConfig, models: ModelOption[], model: string | undefined, others: RoomMember[]) {
  const word = handleWord(agent, model);
  let n = 1;
  while (others.some((m) => m.handle === `${word}-${n}`)) n++;
  const label = labelOf(agent, models, model);
  return { name: n > 1 ? `${label} #${n}` : label, handle: `${word}-${n}` };
}

export function newMember(agent: AgentConfig, members: RoomMember[]): RoomMember {
  const freeAvatar = AVATAR_NAMES.findIndex((_, i) => !members.some((m) => m.avatar === i));
  return {
    id: crypto.randomUUID(),
    agentId: agent.id,
    color: "", // the server picks one that is free
    avatar: freeAvatar >= 0 ? freeAvatar : members.length % AVATAR_NAMES.length,
    ...suggestIdentity(agent, [], undefined, members),
    isLead: members.length === 0,
  };
}

/** Changes the model, and with it the name and handle unless the user typed their own. */
export function withModel(
  member: RoomMember,
  model: string | undefined,
  agent: AgentConfig,
  models: ModelOption[],
  others: RoomMember[]
): RoomMember {
  const next = suggestIdentity(agent, models, model, others);
  const ownName =
    member.name.replace(/ #\d+$/, "") !== labelOf(agent, models, member.model) && member.name !== agent.name;
  const ownHandle =
    member.handle.replace(/-\d+$/, "") !== handleWord(agent, member.model) && member.handle !== agent.handle;
  const efforts = effortsOf(agent, models.find((m) => m.id === model));
  return {
    ...member,
    model,
    effort: member.effort && efforts.includes(member.effort) ? member.effort : undefined,
    name: ownName ? member.name : next.name,
    handle: ownHandle ? member.handle : next.handle,
  };
}
