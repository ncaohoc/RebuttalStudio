import type { AgentConfig, DebateTurn } from "@rebuttal/shared";

export const MAX_DEBATE_ROUNDS = 3;

const COMMON_RULES = [
  `- This is a discussion: you can read the project, but do not edit files or run commands that change anything.`,
  `- Judge arguments by evidence (code, files, facts), not by who made them. Never agree just to be polite.`,
  `- Be concise and write in the language of the user's question.`,
];

/** One readable line from an agent's error, which can be a whole stack trace around a JSON reply. */
export function summarizeFailure(error = ""): string {
  const fromJson = /"message"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(error)?.[1].replace(/\\(.)/g, "$1");
  const line = fromJson ?? error.replace(/^CLI ".*?" exited with code \S+:\s*/, "").split("\n").find((l) => l.trim());
  const text = line?.trim() || "unknown error";
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/** Whether running the same turn again may work: not after a refused login or a run that used up its time. */
export const isWorthRetrying = (error: string) =>
  !/\b40[13]\b|api key|unauthori[sz]ed|not (?:logged|signed) in|timed out/i.test(error);

const listHandles = (agents: AgentConfig[]) => agents.map((a) => `@${a.handle}`).join(", ");

/** The prompt for one turn. Earlier messages of the debate reach the agent through the shared context. */
export function buildDebatePrompt(params: {
  turn: DebateTurn;
  rounds: number;
  agent: AgentConfig;
  participants: AgentConfig[];
  question: string;
}): string {
  const { turn, rounds, agent, participants, question } = params;
  const others = listHandles(participants.filter((p) => p.id !== agent.id));
  const instructions =
    turn.phase === "opening"
      ? [
          `[DEBATE: OPENING]`,
          `You are debating the user's request with ${others}. Everyone opens independently, so you cannot see their answers yet.`,
          `- State your position, your strongest reasons, and the weakest point of your own position.`,
        ]
      : turn.phase === "rebuttal"
      ? [
          `[DEBATE: REBUTTAL ${turn.round}/${rounds}]`,
          `It is your turn to answer ${others}. Their messages are in the conversation above.`,
          `- Quote or name the specific claims you dispute, say whose they are, and explain what is wrong or missing.`,
          `- Answer the criticism aimed at you. If someone convinced you, say plainly what you changed your mind about.`,
          `- Do not repeat what has already been said. If nothing is left to dispute, say so in one sentence.`,
        ]
      : [
          `[DEBATE: CONCLUSION]`,
          `The debate between ${listHandles(participants)} is over. Write the conclusion for the user, weighing the arguments above fairly, your own included.`,
          `- Start with a clear recommendation. Then list what was agreed, and what is still disputed and what would settle it.`,
          `- Do not introduce new arguments and do not delegate work.`,
        ];
  return [`The user's request:\n${question}`, [...instructions, ...COMMON_RULES].join("\n")].join("\n\n");
}
