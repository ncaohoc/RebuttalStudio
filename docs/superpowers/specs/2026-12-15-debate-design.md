# Debate mode

**Why:** calling several agents used to give parallel answers that ignored each other. A debate makes
them check each other's reasoning, so the user gets one conclusion that has survived criticism.

## Behaviour

- **Starts by itself** when a shared message goes to two or more agents. The **Debate** button turns it
  off (remembered). These keep the old parallel behaviour, because the user is splitting work or asked
  for separate answers: file scopes (`@claude [src/api/**]`), Worktrees switched on, Private messages.
- **Opening:** all agents state their position at the same time, without seeing each other's.
- **Rebuttals:** one agent at a time, having read everything so far. 1 round by default, up to 3.
- **Conclusion:** the project's Manager, or else the first agent called, writes agreement, remaining
  disagreement and a recommendation.
- **Read-only**, even in Auto-approve. CLIs whose read-only mode cannot be enforced are only asked.
- Stop ends the whole debate. An agent that fails leaves it; with fewer than two left it ends early.

Cost: `agents x (1 + rounds) + 1` runs.

## Approaches considered

1. **Orchestrator runs the phases (chosen).** Predictable order and cost, works for every driver.
2. **The Manager moderates through delegation.** Needs a Manager, and its model decides who speaks.
3. **Agents call each other with @mentions.** Most natural, but no bound on turns or cost.

## Non-goals

Voting, scoring, letting the user interrupt a turn, and applying the conclusion automatically.
