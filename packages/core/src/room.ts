import crypto from "node:crypto";
import type { AgentConfig, EffortLevel, RoomMember } from "@hivemind/shared";

export const EFFORT_LEVELS: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
// Members that share a base agent get their own color, so their messages can be told apart
const EXTRA_COLORS = ["#38bdf8", "#10b981", "#a855f7", "#f43f5e", "#eab308", "#14b8a6", "#6366f1", "#fb923c"];

const AVATAR_COUNT = 16; // pictures in packages/web/public/avatars.webp

/** Gives members without an avatar one that nobody else in the room has, while there are any left. */
export function withAvatars(members: RoomMember[]): RoomMember[] {
  const valid = (n: unknown) => Number.isInteger(n) && (n as number) >= 0 && (n as number) < AVATAR_COUNT;
  const used = new Set(members.map((m) => m.avatar).filter(valid));
  return members.map((m, i) => {
    if (valid(m.avatar)) return m;
    let avatar = 0;
    while (used.has(avatar)) avatar++;
    used.add(avatar);
    return { ...m, avatar: avatar < AVATAR_COUNT ? avatar : i % AVATAR_COUNT };
  });
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** Validates a lineup sent by a client and fills in ids, unique handles and colors. Throws on unknown agents. */
export function normalizeMembers(input: unknown, agents: AgentConfig[]): RoomMember[] {
  if (!Array.isArray(input)) throw new Error("The member list is missing.");
  const ids = new Set<string>();
  const handles = new Set<string>(["all"]); // @all calls everyone
  const colors = new Set<string>();
  let hasLead = false;
  const members = (input as Array<Partial<RoomMember>>).map((m): RoomMember => {
    const agent = agents.find((a) => a.id === m?.agentId);
    if (!agent) throw new Error(`Unknown agent: ${m?.agentId}`);

    const id = text(m.id) && !ids.has(text(m.id)) ? text(m.id) : crypto.randomUUID();
    ids.add(id);

    // Only characters that the @mention parser understands
    const wanted = text(m.handle).replace(/^@/, "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || agent.handle.toLowerCase();
    let handle = wanted;
    for (let n = 2; handles.has(handle); n++) handle = `${wanted}-${n}`;
    handles.add(handle);

    const color = [text(m.color), agent.color, ...EXTRA_COLORS].find((c) => c && !colors.has(c)) ?? agent.color;
    colors.add(color);

    const isLead = Boolean(m.isLead) && !hasLead;
    hasLead ||= isLead;
    const scopes = Array.isArray(m.scopes) ? m.scopes.map(text).filter(Boolean) : [];
    return {
      id,
      agentId: agent.id,
      name: text(m.name) || agent.name,
      handle,
      color,
      avatar: m.avatar,
      model: text(m.model) || undefined,
      effort: EFFORT_LEVELS.find((e) => e === m.effort),
      role: text(m.role) || undefined,
      scopes: scopes.length > 0 ? scopes : undefined,
      isLead,
    };
  });
  return withAvatars(members);
}

/** The member as a runnable agent: its own identity and settings on top of the installed agent. */
export function toMemberConfig(base: AgentConfig, member: RoomMember): AgentConfig {
  return {
    ...base,
    id: member.id,
    baseAgentId: base.id,
    name: member.name,
    handle: member.handle,
    color: member.color,
    model: member.model || base.model,
    // A level meant for the agent's default model may not exist on the member's model
    effort: member.effort ?? (member.model ? undefined : base.effort),
    roleFlag: member.role,
    scopes: member.scopes,
    isManager: member.isLead,
  };
}

/** Tells a member who does what, so members do not spend tokens on each other's work. */
export function buildTeamNote(agent: AgentConfig, members: AgentConfig[], sharedRequest: boolean): string | undefined {
  const others = members.filter((m) => m.id !== agent.id);
  if (others.length === 0 || ![agent, ...others].some((m) => m.roleFlag?.trim())) return undefined;
  return [
    `[OTHER MEMBERS OF THIS ROOM]:`,
    ...others.map((m) => `- @${m.handle}: ${m.roleFlag?.trim() || "no fixed role"}`),
    sharedRequest
      ? `The current request also went to other members. Do only the part that fits your role, leave the rest to the member whose role covers it, and do not repeat their work.`
      : `The current task is yours alone. Do not redo work that belongs to another member; mention it if it is needed.`,
  ].join("\n");
}
