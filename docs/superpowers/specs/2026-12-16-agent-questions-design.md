# Questions from agents

**Why:** agents could only ask in plain text, and the user had to type `@name` and an answer for the right agent.

**Approaches:** (1) a question form at the end of a reply: chosen; (2) a Reply button on every message: no options to pick. For the form, agents write a `hivemind-ask` JSON block, like the existing `hivemind-delegate`, because it works with every driver. Keeping the run open through an MCP question tool would not.

**Decided**
- 1-4 questions with options, single or multiple choice, always with a free-text answer.
- The answer is a normal user message that repeats the question, sent only to the agent that asked, with the same visibility.
- A block that cannot be read stays visible as text. An answer to an unavailable agent is refused and the form stays open.
- No questions in debates or delegated tasks.
