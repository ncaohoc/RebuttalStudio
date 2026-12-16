import type { AgentQuestion } from "@hivemind/shared";

const MAX_QUESTIONS = 4;
const MAX_OPTIONS = 6;
const BLOCK_RE = /```hivemind-ask[^\S\n]*\r?\n([\s\S]*?)(?:```|$)/i;

/** Tells an agent how to ask the user something the studio shows as a form. */
export const ASK_USER_INSTRUCTIONS = [
  `[ASKING THE USER]: When you cannot continue without a decision or go-ahead that only the user can give, end your reply with a \`hivemind-ask\` block. The user sees it as a form, and their answer arrives as their next message. Question tools of your own do not reach the user here.`,
  "```hivemind-ask",
  `[{"question": "Which one?", "options": [{"label": "Short choice", "description": "What it means"}, {"label": "Another choice"}], "multiSelect": false}]`,
  "```",
  `Ask 1-${MAX_QUESTIONS} questions with 2-4 options each, in the user's language. The form always adds a free-text answer, so do not list "Other". Do not repeat the questions in your text. For anything with a sensible default, decide yourself and say so instead of asking.`,
].join("\n");

function parseQuestion(raw: unknown): AgentQuestion | null {
  const item = raw as { question?: unknown; options?: unknown; multiSelect?: unknown } | null;
  const question = typeof item?.question === "string" ? item.question.trim() : "";
  if (!question) return null;
  const options = (Array.isArray(item?.options) ? item.options : [])
    .map((o: unknown) => {
      const { label, description } = (typeof o === "string" ? { label: o } : o ?? {}) as Record<string, unknown>;
      return {
        label: typeof label === "string" ? label.trim() : "",
        description: typeof description === "string" ? description.trim() || undefined : undefined,
      };
    })
    .filter((o, i, all) => o.label && all.findIndex((x) => x.label === o.label) === i)
    .slice(0, MAX_OPTIONS);
  return { question, options, multiSelect: item?.multiSelect === true && options.length > 1 };
}

/** Separates the questions of a reply from its text. A block that cannot be read stays in the text. */
export function extractQuestions(text: string): { text: string; questions: AgentQuestion[] } {
  const match = text.match(BLOCK_RE);
  if (!match) return { text, questions: [] };
  try {
    const parsed = JSON.parse(match[1]) as unknown;
    const questions = (Array.isArray(parsed) ? parsed : [parsed])
      .map(parseQuestion)
      .filter((q): q is AgentQuestion => q !== null)
      .slice(0, MAX_QUESTIONS);
    if (questions.length === 0) return { text, questions: [] };
    return { text: text.replace(BLOCK_RE, "").trim(), questions };
  } catch {
    return { text, questions: [] };
  }
}
