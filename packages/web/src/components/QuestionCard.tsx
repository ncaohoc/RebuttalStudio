import React, { useId, useState } from "react";
import { Check, MessageCircleQuestion, Send } from "lucide-react";
import type { AgentQuestion } from "@hivemind/shared";

interface Props {
  agentName: string;
  questions: AgentQuestion[];
  answered: boolean;
  onAnswer: (content: string) => Promise<void>;
}

interface Draft {
  picked: string[];
  other: string;
}

function answerOf({ picked, other }: Draft): string {
  return [...picked, other.trim()].filter(Boolean).join(", ");
}

/** Questions an agent ended its reply with; the answers go back to that agent as the user's next message. */
export const QuestionCard: React.FC<Props> = ({ agentName, questions, answered, onAnswer }) => {
  const formId = useId();
  const [drafts, setDrafts] = useState<Draft[]>(() => questions.map(() => ({ picked: [], other: "" })));
  const [sending, setSending] = useState(false);

  const update = (index: number, change: (draft: Draft) => Draft) =>
    setDrafts((prev) => prev.map((d, i) => (i === index ? change(d) : d)));
  const complete = drafts.every((d) => answerOf(d));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!complete || sending) return;
    setSending(true);
    try {
      // The question is repeated so agents that did not see the form can follow the answer
      await onAnswer(questions.map((q, i) => `**${q.question}**\n${answerOf(drafts[i])}`).join("\n\n"));
    } finally {
      setSending(false);
    }
  };

  if (answered) {
    return (
      <div className="question-card answered">
        {questions.map((q) => (
          <div key={q.question} className="question-title">
            <Check size={13} /> {q.question}
          </div>
        ))}
      </div>
    );
  }

  return (
    <form className="question-card" onSubmit={(e) => void submit(e)}>
      {questions.map((q, i) => (
        <fieldset key={q.question} disabled={sending}>
          <legend className="question-title">
            <MessageCircleQuestion size={14} /> {q.question}
          </legend>
          {q.multiSelect && <span className="muted">Choose one or more</span>}
          {q.options.map((o) => {
            const checked = drafts[i].picked.includes(o.label);
            return (
              <label key={o.label} className={`question-option ${checked ? "checked" : ""}`}>
                <input
                  type={q.multiSelect ? "checkbox" : "radio"}
                  name={`${formId}-${i}`}
                  checked={checked}
                  onChange={() =>
                    update(i, (d) =>
                      q.multiSelect
                        ? { ...d, picked: checked ? d.picked.filter((l) => l !== o.label) : [...d.picked, o.label] }
                        : { picked: [o.label], other: "" }
                    )
                  }
                />
                <span>
                  <strong>{o.label}</strong>
                  {o.description && <span className="muted">{o.description}</span>}
                </span>
              </label>
            );
          })}
          <input
            className="input"
            aria-label={`Your own answer to: ${q.question}`}
            placeholder={q.options.length > 0 ? "Or type your own answer" : "Type your answer"}
            value={drafts[i].other}
            onChange={(e) => {
              const other = e.target.value;
              update(i, (d) => ({ picked: q.multiSelect || !other ? d.picked : [], other }));
            }}
          />
        </fieldset>
      ))}
      <button type="submit" className="btn btn-sm btn-primary" disabled={!complete || sending}>
        <Send size={12} /> {sending ? "Sending…" : `Answer ${agentName}`}
      </button>
    </form>
  );
};
